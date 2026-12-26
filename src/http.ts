import * as http from "http";
import { Client, requests, responses, constants } from "dcmjs-dimse";
import { registerPendingMove } from "./lib/pendingMoves";
import { getRemoteStudy } from "./handlers/cget-scu";
import { Zip, ZipPassThrough } from "fflate";
import { createHmac, randomUUID } from "crypto";
import {
  downloadForZip,
  r2ObjectAgeMs,
  isPermanentR2Error,
  uploadStreamToR2,
  ZIP_R2_MAX_SOCKETS,
} from "./lib/r2";
import { supabase } from "./lib/supabase";

const { CFindRequest } = requests;
const { CFindResponse, CMoveResponse } = responses;
const { Status } = constants;

const DOWNLOAD_CONCURRENCY = 50; // workers per ZIP download
const DOWNLOAD_IDLE_TIMEOUT_MS = 10_000; // per attempt: R2 sent no bytes for this long
const DOWNLOAD_ATTEMPTS = 3;
// Every file is held in memory while it is zipped. The largest file /download
// can serve was 24.7 MB (recount 2026-11-04); a bigger one fails the ZIP
// visibly instead of being held.
const MAX_IN_MEMORY_FILE_BYTES = 32 * 1024 * 1024;
// fflate writes no ZIP64: past 4 GiB or 65535 entries the ZIP is silently
// corrupt, so such a study fails visibly instead.
const ZIP_MAX_BYTES = 4_000_000_000;
const ZIP_MAX_ENTRIES = 65_535;

// Global cap on R2 GETs across all ZIP downloads, equal to the ZIP client's
// socket pool, so a request never waits for a free socket (which would look
// like R2 being slow).
// ponytail: plain FIFO semaphore; no per-download fairness beyond arrival order
let freeSlots = ZIP_R2_MAX_SOCKETS;
const slotQueue: (() => void)[] = [];
const acquireSlot = async (): Promise<void> => {
  if (freeSlots > 0) {
    freeSlots--;
    return;
  }
  await new Promise<void>((resolve) => slotQueue.push(resolve));
};
const releaseSlot = (): void => {
  const next = slotQueue.shift();
  if (next) {
    next();
  } else {
    freeSlots++;
  }
};

// Waits before attempt 2 and 3: a short R2/DNS blip (~10s) is ridden out
// instead of aborting every download in progress.
const RETRY_DELAYS_MS = [2_000, 8_000];

// Memory bounds (files are held in memory):
// - per download, R2 bytes in flight ≈ PER_DOWNLOAD_INFLIGHT_BYTES: the number
//   of parallel fetches adapts to the average file size seen so far;
// - across downloads, no new fetch starts while ZIP data already produced but
//   not yet sent (response buffers) exceeds ZIP_QUEUED_BYTES_LIMIT.
const PER_DOWNLOAD_INFLIGHT_BYTES = 32 * 1024 * 1024;
// Keep fetching while a client has less than this queued, so fast clients
// never wait on R2 latency; at or above it, wait for that client to drain.
const PER_DOWNLOAD_QUEUE_BYTES = 16 * 1024 * 1024;
const ZIP_QUEUED_BYTES_LIMIT = 512 * 1024 * 1024;
const zipResponses = new Set<http.ServerResponse>();
let roomWaiters: (() => void)[] = [];
const notifyRoom = (): void => {
  const waiters = roomWaiters;
  roomWaiters = [];
  waiters.forEach((wake) => wake());
};
const queuedZipBytes = (): number => {
  let total = 0;
  for (const r of zipResponses) {
    total += r.writableLength;
  }
  return total;
};
const waitForGlobalRoom = async (isDone: () => boolean): Promise<void> => {
  while (!isDone() && queuedZipBytes() > ZIP_QUEUED_BYTES_LIMIT) {
    await new Promise<void>((resolve) => roomWaiters.push(resolve));
  }
};

// Used by server.ts when its shutdown deadline expires: reset the remaining
// ZIP connections so browsers see a failed download, not a truncated "success".
export const abortActiveDownloads = (): void => {
  for (const r of zipResponses) {
    if (r.socket) {
      r.socket.resetAndDestroy();
    } else {
      r.destroy();
    }
  }
};

// Runs one R2 fetch attempt per call of `attemptFn`, holding a global slot.
const withRetry = async <T>(cancel: AbortSignal, attemptFn: () => Promise<T>): Promise<T> => {
  for (let attempt = 1; ; attempt++) {
    await acquireSlot();
    try {
      cancel.throwIfAborted();
      return await attemptFn();
    } catch (err) {
      if (attempt >= DOWNLOAD_ATTEMPTS || cancel.aborted || isPermanentR2Error(err)) {
        throw err;
      }
    } finally {
      releaseSlot();
    }
    const delay = RETRY_DELAYS_MS[attempt - 1] * (0.75 + Math.random() * 0.5); // jitter
    await new Promise((resolve) => setTimeout(resolve, delay));
  }
};

const storageUrlToFolderAndKey = (storageUrl: string): { folder: string; key: string } => {
  const idx = storageUrl.indexOf("/");
  if (idx === -1) return { folder: storageUrl, key: "" };
  return { folder: storageUrl.slice(0, idx), key: storageUrl.slice(idx + 1) };
};

type CFindResponseType = InstanceType<typeof CFindResponse>;
type CMoveResponseType = InstanceType<typeof CMoveResponse>;

const HTTP_PORT = parseInt(process.env.HTTP_PORT ?? "3001", 10);
const SCP_AE_TITLE = process.env.SCP_AE_TITLE ?? "CADIA.PE";

// ─── C-FIND SCU ───────────────────────────────────────────────────────────────

const executeCFind = (
  host: string,
  port: number,
  calledAeTitle: string,
  filters: Record<string, string>,
): Promise<Record<string, unknown>[]> => {
  return new Promise((resolve, reject) => {
    const results: Record<string, unknown>[] = [];
    const client = new Client();

    const request = CFindRequest.createStudyFindRequest({
      PatientName: filters.patientName ?? "",
      PatientID: filters.patientId ?? "",
      StudyDate: filters.studyDate ?? "",
      StudyTime: "",
      Modality: filters.modality ?? "",
      StudyDescription: filters.studyDescription ?? "",
      StudyInstanceUID: filters.studyInstanceUID ?? "",
      NumberOfStudyRelatedInstances: "",
    });

    request.on("response", (response: CFindResponseType) => {
      const status = response.getStatus();
      console.log(`[C-FIND] Response status: 0x${status.toString(16).toUpperCase()}`);
      console.log(`[C-FIND] Has dataset: ${response.hasDataset()}`);

      if (status === Status.Pending && response.hasDataset()) {
        const ds = response.getDataset();
        if (ds) {
          const elements = ds.getElements();
          console.log(`[C-FIND] Elements:`, JSON.stringify(elements).slice(0, 200));
          results.push({
            StudyInstanceUID: elements.StudyInstanceUID ?? "",
            PatientName: extractPatientName(elements.PatientName),
            PatientID: elements.PatientID ?? "",
            PatientAge: elements.PatientAge ?? "",
            PatientSex: elements.PatientSex ?? "",
            StudyDate: elements.StudyDate ?? "",
            StudyDescription: elements.StudyDescription ?? "",
            Modality: elements.Modality ?? "",
            NumberOfStudyRelatedInstances: String(elements.NumberOfStudyRelatedInstances ?? ""),
          });
        }
      }

      if (status === Status.Success) {
        console.log(`[C-FIND] Done — ${results.length} result(s)`);
        resolve(results);
      }
    });

    client.on("networkError", (err: Error) => {
      reject(new Error(`C-FIND network error: ${err.message}`));
    });

    client.addRequest(request);
    client.send(host, port, SCP_AE_TITLE, calledAeTitle);

    setTimeout(() => {
      console.log(`[C-FIND] Timeout — ${results.length} result(s)`);
      resolve(results);
    }, 60_000);
  });
};

// ─── C-MOVE SCU ───────────────────────────────────────────────────────────────

const executeCMove = (
  host: string,
  port: number,
  calledAeTitle: string,
  studyInstanceUID: string,
): Promise<{ completed: number; failed: number }> => {
  return new Promise((resolve, reject) => {
    const client = new Client();

    const request = requests.CMoveRequest.createStudyMoveRequest(SCP_AE_TITLE, studyInstanceUID);

    let completed = 0;
    let failed = 0;

    request.on("response", (response: CMoveResponseType) => {
      completed = response.getCompleted() ?? completed;
      failed = response.getFailures() ?? failed;

      const status = response.getStatus();
      if (status === Status.Success) {
        resolve({ completed, failed });
      } else if (status !== Status.Pending) {
        reject(new Error(`C-MOVE failed with status: ${status}`));
      }
    });

    client.on("networkError", (err: Error) => {
      reject(new Error(`C-MOVE network error: ${err.message}`));
    });

    client.addRequest(request);
    client.send(host, port, SCP_AE_TITLE, calledAeTitle);

    setTimeout(() => resolve({ completed, failed }), 120_000);
  });
};

// ─── Helpers ──────────────────────────────────────────────────────────────────

const extractPatientName = (val: unknown): string => {
  if (!val) return "";
  if (typeof val === "string") return val.trim();
  if (typeof val === "object" && val !== null) {
    if ("Alphabetic" in val) return String((val as Record<string, unknown>).Alphabetic).trim();
    if (Array.isArray(val) && val[0]?.Alphabetic) return String(val[0].Alphabetic).trim();
  }
  return String(val).trim();
};

const parseBody = (req: http.IncomingMessage): Promise<Record<string, unknown>> => {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      try {
        const parsed = JSON.parse(body || "{}");
        if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
          reject(new Error("Invalid JSON: expected an object"));
        } else {
          resolve(parsed as Record<string, unknown>);
        }
      } catch {
        reject(new Error("Invalid JSON"));
      }
    });
  });
};

const zipFileName = (study: { patient_name?: string | null; study_date?: string | null }) => {
  const safePatientName = (study.patient_name ?? "study").replace(/[^a-zA-Z0-9_ -]/g, "_");
  const safeDate = (study.study_date ?? "").replace(/\D/g, "");
  return `${safePatientName}_${safeDate}.zip`;
};

const send = (res: http.ServerResponse, status: number, data: unknown): void => {
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Access-Control-Allow-Origin": "*",
  });
  res.end(JSON.stringify(data));
};

const getString = (val: unknown): string | undefined => (typeof val === "string" ? val : undefined);

const getNumber = (val: unknown): number | undefined =>
  typeof val === "number" ? val : typeof val === "string" ? parseInt(val, 10) : undefined;

let healthzFailures = 0;
let activeDownloads = 0;

// Read by server.ts's graceful shutdown so a deploy waits for in-flight
// ZIP downloads too, not just DICOM associations.
export const getActiveDownloadsCount = (): number => activeDownloads;

// ─── Prepared ZIPs in R2 ───────────────────────────────────────────────────────
// Browsers download big studies from R2 (storage.cadia.cc) instead of from this
// server: per TCP connection, Fly gru → Peru measured ~0.6 MB/s and
// storage.cadia.cc ~11 MB/s (2026-12-26, same 100 MB file).

const STORAGE_DOMAIN = process.env.STORAGE_DOMAIN?.replace(/\/$/, "") ?? "";
// ponytail: reuses a server-only secret; if it rotates, links change and ZIPs are rebuilt once
const ZIP_LINK_SECRET = process.env.CLOUDFLARE_R2_SECRET_ACCESS_KEY ?? "";

type BuildProgress = { bytes: number; images: number };

// One build per ZIP at a time on this machine; later requests follow it.
const zipBuilds = new Map<string, { progress: BuildProgress; done: Promise<void> }>();
// The internal /download a build reads from counts zipped images here, under a
// random token passed in its URL (lookup only: other callers can't add one).
const buildProgressByToken = new Map<string, BuildProgress>();

// R2 deletes downloads/ 2 days after creation (studies are reported, and
// downloaded, within 1-2 days): an older ZIP is rebuilt rather than handing out
// a link that could vanish mid-download.
const ZIP_REUSE_MAX_AGE_MS = 36 * 60 * 60 * 1000;
// No byte from /download for this long (stuck, or a part upload stuck while
// this socket is paused) → the build fails instead of waiting forever.
const ZIP_BUILD_STALL_MS = 120_000;

// The ZIP comes from this server's own /download, so all its retries, limits
// and abort-on-failure apply; a cut stream aborts the upload.
const buildZipInR2 = async (
  studyId: string,
  key: string,
  fileName: string,
  progress: BuildProgress,
): Promise<void> => {
  const age = await r2ObjectAgeMs(key);
  if (age !== undefined && age < ZIP_REUSE_MAX_AGE_MS) {
    return;
  }
  const token = randomUUID();
  buildProgressByToken.set(token, progress);
  try {
    await zipIntoR2(studyId, key, fileName, progress, token);
  } finally {
    buildProgressByToken.delete(token);
  }
};

const zipIntoR2 = async (
  studyId: string,
  key: string,
  fileName: string,
  progress: BuildProgress,
  token: string,
): Promise<void> => {
  const zip = await new Promise<http.IncomingMessage>((resolve, reject) => {
    const req = http
      .get(
        `http://127.0.0.1:${HTTP_PORT}/download?studyId=${encodeURIComponent(studyId)}&progress=${token}`,
        resolve,
      )
      .on("error", reject);
    req.setTimeout(ZIP_BUILD_STALL_MS, () =>
      req.destroy(new Error(`/download sent nothing for ${ZIP_BUILD_STALL_MS}ms`)),
    );
  });
  if (zip.statusCode !== 200) {
    zip.resume();
    throw new Error(`/download answered ${zip.statusCode}`);
  }
  const counted = async function* (): AsyncGenerator<Buffer> {
    for await (const chunk of zip) {
      progress.bytes += chunk.length;
      yield chunk as Buffer;
    }
    if (!zip.complete) {
      throw new Error("/download stream ended early");
    }
  };
  await uploadStreamToR2(key, counted(), "application/zip", `attachment; filename="${fileName}"`);
};

// ─── Request Handler ──────────────────────────────────────────────────────────

const handleRequest = async (
  req: http.IncomingMessage,
  res: http.ServerResponse,
): Promise<void> => {
  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Headers": "*",
    });
    res.end();
    return;
  }

  const url = req.url ?? "";

  // ── GET /download/prepare ────────────────────────────────────────────────────
  // Answers NDJSON: {"mb","images","total"} every second while the ZIP is built
  // into R2, then {"url":"..."} or {"error":"..."}. A client that leaves does not stop the
  // build, so its next try finds the ZIP ready.
  if (req.method === "GET" && url.startsWith("/download/prepare")) {
    const studyId = new URL(url, "http://localhost").searchParams.get("studyId");
    if (!studyId) {
      send(res, 400, { error: "studyId is required" });
      return;
    }

    const { data: study } = await supabase
      .from("dicom_study")
      .select("patient_name, study_date, instances")
      .eq("id", studyId)
      .maybeSingle();
    if (!study || !study.instances?.length) {
      send(res, 404, { error: "Este estudio no tiene imágenes disponibles para descargar" });
      return;
    }

    // Same study and image count → same ZIP, reused until R2 deletes it (lifecycle
    // rule on downloads/). HMAC, so the link can't be derived from the studyId.
    const hash = createHmac("sha256", ZIP_LINK_SECRET)
      .update(`${studyId}:${study.instances.length}`)
      .digest("hex")
      .slice(0, 32);
    const key = `downloads/${hash}.zip`;

    let build = zipBuilds.get(key);
    if (!build) {
      const progress = { bytes: 0, images: 0 };
      const done = buildZipInR2(studyId, key, zipFileName(study), progress);
      build = { progress, done };
      zipBuilds.set(key, build);
      done.then(
        () => zipBuilds.delete(key),
        (err: unknown) => {
          zipBuilds.delete(key);
          console.error(`[HTTP] /download/prepare ${studyId} failed:`, err instanceof Error ? err.message : err);
        },
      );
    }

    res.writeHead(200, {
      "Content-Type": "application/x-ndjson",
      "Access-Control-Allow-Origin": "*",
      "Cache-Control": "no-cache",
    });
    const line = (data: unknown): void => {
      if (!res.writableEnded && !res.destroyed) {
        res.write(`${JSON.stringify(data)}\n`);
      }
    };
    const current = build;
    const total = study.instances.length;
    const ticker = setInterval(() => {
      const { bytes, images } = current.progress;
      line({ mb: Math.round(bytes / 1e6), images, total });
    }, 1000);
    try {
      await current.done;
      line({ url: `${STORAGE_DOMAIN}/${key}` });
    } catch {
      line({ error: "No se pudo preparar la descarga" });
    } finally {
      clearInterval(ticker);
      res.end();
    }
    return;
  }

  // ── GET /download ────────────────────────────────────────────────────────────
  if (req.method === "GET" && url.startsWith("/download") && !url.startsWith("/download/validate")) {
    const urlObj = new URL(url, "http://localhost");
    const studyId = urlObj.searchParams.get("studyId");
    const buildProgress = buildProgressByToken.get(urlObj.searchParams.get("progress") ?? "");

    if (!studyId) {
      send(res, 400, { error: "studyId is required" });
      return;
    }

    let destroyed = false;
    let counted = false;
    const cancel = new AbortController(); // aborts in-flight R2 GETs when the client leaves
    let drainPromise: Promise<void> | null = null;
    let releaseDrain: (() => void) | null = null;

    // Registered before any await so a client that leaves during the DB lookup
    // is seen too. "close" fires on normal finish as well, so activeDownloads
    // drops only once the whole ZIP has left — not when the workers finish.
    // When the client is gone, stop the workers and release any drain wait:
    // "drain" never fires on a closed socket, so without this the download
    // hangs forever (blocks /healthz restart and deploys).
    res.on("close", () => {
      if (counted) {
        activeDownloads--;
      }
      zipResponses.delete(res);
      notifyRoom();
      if (!res.writableFinished) {
        destroyed = true;
        cancel.abort();
        releaseDrain?.();
      }
    });

    const { data: study } = await supabase
      .from("dicom_study")
      .select("study_instance_uid, patient_name, study_date, instances")
      .eq("id", studyId)
      .maybeSingle();

    if (destroyed) {
      // client left during the lookup
      return;
    }

    if (!study || !study.instances?.length) {
      send(res, 404, { error: "Study not found or has no instances" });
      return;
    }

    const studyInstanceUID = study.study_instance_uid ?? studyId;
    const instances = study.instances as { sop_instance_uid: string; storage_url: string }[];
    const fileName = zipFileName(study);

    console.log(`[HTTP] /download — ${instances.length} instances | study: ${studyInstanceUID}`);
    activeDownloads++;
    counted = true;

    res.writeHead(200, {
      "Content-Type": "application/zip",
      "Content-Disposition": `attachment; filename="${fileName}"`,
      "Access-Control-Allow-Origin": "*",
      "Cache-Control": "no-cache",
    });
    zipResponses.add(res);
    res.on("drain", notifyRoom);

    // Abort with a TCP reset, not a clean close, so no proxy or client can
    // mistake an aborted ZIP for a finished one.
    const abortResponse = (): void => {
      if (res.socket) {
        res.socket.resetAndDestroy();
      } else {
        res.destroy();
      }
    };

    const zipStream = new Zip((err, chunk, final) => {
      if (destroyed) {
        return;
      }
      if (err) {
        console.error("[HTTP] ZIP stream error:", err.message);
        destroyed = true;
        abortResponse();
        return;
      }
      const ok = res.write(chunk);
      if (!ok && !drainPromise) {
        drainPromise = new Promise<void>((resolve) => {
          releaseDrain = () => {
            res.off("drain", releaseDrain!);
            drainPromise = null;
            releaseDrain = null;
            resolve();
          };
          res.once("drain", releaseDrain);
        });
      }
      if (final) {
        if (drainPromise) {
          drainPromise.then(() => res.end());
        } else {
          res.end();
        }
      }
    });

    // Read through a function: drainPromise is assigned inside callbacks, so
    // TypeScript would otherwise narrow it to null at the call site.
    const waitForDrain = (): Promise<void> => drainPromise ?? Promise.resolve();

    let index = 0;
    let completed = 0;
    let failed = 0;
    let zipBytes = 0;
    let zipEntries = 0;

    // Never deliver an incomplete study: abort so the browser shows the
    // download as failed instead of saving a ZIP with missing images.
    const failDownload = (inst: (typeof instances)[number], err: unknown): void => {
      if (destroyed) {
        // client already gone, not an R2 failure
        return;
      }
      const errCause = (err as { cause?: unknown })?.cause;
      const cause = errCause instanceof Error ? ` (cause: ${errCause.message})` : "";
      const msg = err instanceof Error ? `${err.name}: ${err.message}${cause}` : String(err);
      const status = isPermanentR2Error(err) ? " (permanent R2 error, not retried)" : "";
      failed++;
      console.error(
        `[HTTP] Download failed for ${inst.sop_instance_uid} (${inst.storage_url})${status}: ${msg} — aborting ZIP`,
      );
      destroyed = true;
      abortResponse();
    };

    const entryName = (inst: (typeof instances)[number]) =>
      `${studyInstanceUID}/${inst.sop_instance_uid}.dcm`;
    // fflate writes 30 + 16 (data descriptor) + 46 bytes of headers plus the
    // name twice (local + central directory) per entry.
    const entryOverhead = (inst: (typeof instances)[number]) => 100 + 2 * entryName(inst).length;

    const fitsInZip = (size: number, inst: (typeof instances)[number]): boolean => {
      zipBytes += size + entryOverhead(inst);
      zipEntries++;
      if (zipBytes > ZIP_MAX_BYTES || zipEntries > ZIP_MAX_ENTRIES) {
        console.error(
          `[HTTP] /download study ${studyInstanceUID} exceeds ZIP limits (4 GB / 65535 files) — aborting ZIP`,
        );
        destroyed = true;
        abortResponse();
        return false;
      }
      return true;
    };

    // In-flight accounting (see PER_DOWNLOAD_INFLIGHT_BYTES).
    let inFlight = 0;
    let fetchedBytes = 0;
    let fetchedFiles = 0;
    let inFlightWaiters: (() => void)[] = [];
    const maxInFlight = (): number => {
      if (fetchedFiles === 0) {
        return 8; // no size seen yet: start modestly
      }
      const avg = fetchedBytes / fetchedFiles;
      return Math.max(
        4,
        Math.min(DOWNLOAD_CONCURRENCY, Math.floor(PER_DOWNLOAD_INFLIGHT_BYTES / avg)),
      );
    };
    const wakeInFlightWaiters = (): void => {
      const waiters = inFlightWaiters;
      inFlightWaiters = [];
      waiters.forEach((wake) => wake());
    };
    // Every wait below must end when the client leaves.
    cancel.signal.addEventListener("abort", () => {
      wakeInFlightWaiters();
      notifyRoom();
    });

    // Files in memory, in parallel.
    const worker = async () => {
      while (index < instances.length && !destroyed) {
        // Backpressure. All three conditions are re-checked after every wait:
        // a worker that waited for its in-flight turn must not start a fetch
        // if this client fell behind in the meantime.
        for (;;) {
          if (destroyed) {
            return;
          }
          if (res.writableLength >= PER_DOWNLOAD_QUEUE_BYTES && drainPromise) {
            await waitForDrain(); // this client is behind
          } else if (queuedZipBytes() > ZIP_QUEUED_BYTES_LIMIT) {
            await waitForGlobalRoom(() => destroyed); // all clients together are behind
          } else if (inFlight >= maxInFlight()) {
            await new Promise<void>((resolve) => inFlightWaiters.push(resolve));
          } else {
            break;
          }
        }
        if (index >= instances.length) {
          return; // re-check after await — another worker may have advanced index
        }

        const i = index++;
        const inst = instances[i];
        inFlight++;
        try {
          const { folder, key } = storageUrlToFolderAndKey(inst.storage_url);
          const result = await withRetry(cancel.signal, () =>
            downloadForZip(
              folder,
              key,
              cancel.signal,
              DOWNLOAD_IDLE_TIMEOUT_MS,
              MAX_IN_MEMORY_FILE_BYTES,
            ),
          );
          if (destroyed) {
            return;
          }
          if ("largeSize" in result) {
            failDownload(
              inst,
              new Error(`file is ${result.largeSize} bytes, over ${MAX_IN_MEMORY_FILE_BYTES}`),
            );
            return;
          }
          fetchedBytes += result.data.length;
          fetchedFiles++;
          if (!fitsInZip(result.data.length, inst)) {
            return;
          }
          const file = new ZipPassThrough(entryName(inst));
          zipStream.add(file);
          file.push(result.data, true);
          completed++;
          if (buildProgress) {
            buildProgress.images = completed;
          }
        } catch (err: unknown) {
          failDownload(inst, err);
          return;
        } finally {
          inFlight--;
          wakeInFlightWaiters();
        }
      }
    };

    await Promise.all(Array.from({ length: DOWNLOAD_CONCURRENCY }, worker));

    console.log(
      `[HTTP] /download ${destroyed ? "aborted" : "done"} — completed: ${completed}, failed: ${failed}`,
    );
    if (!destroyed) zipStream.end();
    return;
  }

  // ── GET /download/validate ───────────────────────────────────────────────────
  if (req.method === "GET" && url.startsWith("/download/validate")) {
    const urlObj = new URL(url, "http://localhost");
    const studyId = urlObj.searchParams.get("studyId");

    if (!studyId) {
      send(res, 400, { error: "studyId is required" });
      return;
    }

    const { data: study } = await supabase
      .from("dicom_study")
      .select("id, patient_name, study_date, instances")
      .eq("id", studyId)
      .maybeSingle();

    if (!study || !study.instances?.length) {
      send(res, 404, { error: "Este estudio no tiene imágenes disponibles para descargar" });
      return;
    }

    const instances = study.instances as { sop_instance_uid: string; storage_url: string }[];
    send(res, 200, {
      instanceCount: instances.length,
      patientName: study.patient_name,
      studyDate: study.study_date,
    });
    return;
  }

  // ── GET /health ──────────────────────────────────────────────────────────────
  if (req.method === "GET" && url === "/health") {
    send(res, 200, { status: "ok", port: HTTP_PORT });
    return;
  }

  // ── GET /healthz — deep health check (verifica conectividad a Supabase) ──────
  if (req.method === "GET" && url === "/healthz") {
    try {
      const { error } = await supabase.from("hospital").select("id").limit(1);
      if (error) throw new Error(error.message);
      healthzFailures = 0;
      send(res, 200, { status: "ok" });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error("[HTTP] /healthz failed:", msg);
      healthzFailures++;
      send(res, 503, { status: "unhealthy", error: msg });
      if (healthzFailures >= 3) {
        // Restart once idle, but don't let a stuck download (e.g. a frozen
        // browser tab that never closes) block recovery forever: Fly checks
        // every 30s, so 23 failures ≈ 10 extra minutes of waiting.
        if (activeDownloads === 0 || healthzFailures >= 23) {
          console.error(
            `[HTTP] /healthz failed ${healthzFailures} times — ${activeDownloads} active download(s), restarting process`,
          );
          setTimeout(() => process.exit(1), 500);
        } else {
          console.warn(`[HTTP] /healthz failed ${healthzFailures} times — waiting for ${activeDownloads} active download(s) to finish before restarting`);
        }
      }
    }
    return;
  }

  // ── POST /find ───────────────────────────────────────────────────────────────
  if (req.method === "POST" && url === "/find") {
    try {
      const body = await parseBody(req);
      const host = getString(body.host);
      const port = getNumber(body.port);
      const aeTitle = getString(body.aeTitle);
      const filters = (body.filters ?? {}) as Record<string, string>;

      if (!host || !port || !aeTitle) {
        send(res, 400, { error: "host, port and aeTitle are required" });
        return;
      }

      console.log(`[HTTP] C-FIND → ${aeTitle} @ ${host}:${port}`);
      const results = await executeCFind(host, port, aeTitle, filters);
      console.log(`[HTTP] C-FIND returned ${results.length} result(s)`);
      send(res, 200, { results });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : "Unknown error";
      console.error("[HTTP] /find error:", message);
      send(res, 500, { error: message });
    }
    return;
  }

  // ── POST /move ───────────────────────────────────────────────────────────────
  if (req.method === "POST" && url === "/move") {
    try {
      const body = await parseBody(req);
      const host = getString(body.host);
      const port = getNumber(body.port);
      const aeTitle = getString(body.aeTitle);
      const studyInstanceUID = getString(body.studyInstanceUID);
      const hospitalId = getString(body.hospitalId);

      if (!host || !port || !aeTitle || !studyInstanceUID) {
        send(res, 400, { error: "host, port, aeTitle and studyInstanceUID are required" });
        return;
      }

      if (hospitalId) {
        registerPendingMove(aeTitle, hospitalId);
      }

      console.log(
        `[HTTP] C-MOVE → ${aeTitle} @ ${host}:${port} | Study: ${studyInstanceUID} → ${SCP_AE_TITLE}`,
      );

      const result = await executeCMove(host, port, aeTitle, studyInstanceUID);
      console.log(`[HTTP] C-MOVE done — completed: ${result.completed}, failed: ${result.failed}`);
      send(res, 200, result);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : "Unknown error";
      console.error("[HTTP] /move error:", message);
      send(res, 500, { error: message });
    }
    return;
  }

  // ── POST /get ─────────────────────────────────────────────────────────────────
  if (req.method === "POST" && url === "/get") {
    try {
      const body = await parseBody(req);
      const host = getString(body.host);
      const port = getNumber(body.port);
      const aeTitle = getString(body.aeTitle);
      const studyInstanceUID = getString(body.studyInstanceUID);
      const hospitalId = getString(body.hospitalId);
      const queryLevel = getString(body.queryLevel) as "STUDY" | "SERIES" | "IMAGE" | undefined;
      const seriesInstanceUID = getString(body.seriesInstanceUID);
      const sopInstanceUID = getString(body.sopInstanceUID);

      if (!host || !port || !aeTitle || !studyInstanceUID || !hospitalId) {
        send(res, 400, {
          error: "host, port, aeTitle, studyInstanceUID and hospitalId are required",
        });
        return;
      }

      console.log(`[HTTP] C-GET → ${aeTitle} @ ${host}:${port} | Study: ${studyInstanceUID}`);

      const result = await getRemoteStudy({
        host,
        port,
        callingAeTitle: SCP_AE_TITLE,
        calledAeTitle: aeTitle,
        studyInstanceUID,
        hospitalId,
        queryLevel,
        seriesInstanceUID,
        sopInstanceUID,
      });

      console.log(`[HTTP] C-GET done — completed: ${result.completed}, failed: ${result.failed}`);
      send(res, 200, result);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : "Unknown error";
      console.error("[HTTP] /get error:", message);
      send(res, 500, { error: message });
    }
    return;
  }

  send(res, 404, { error: "Not found" });
};

// ─── HTTP Server ──────────────────────────────────────────────────────────────

export const startHttpServer = (): void => {
  const server = http.createServer((req, res) => {
    handleRequest(req, res).catch((err: unknown) => {
      const message = err instanceof Error ? err.message : "Unknown error";
      console.error("[HTTP] Unhandled error:", message);
    });
  });

  server.listen(HTTP_PORT, () => {
    console.log(`[HTTP] API listening on port ${HTTP_PORT}`);
  });
};