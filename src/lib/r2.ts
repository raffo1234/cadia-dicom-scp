import { S3Client, PutObjectCommand, GetObjectCommand } from "@aws-sdk/client-s3";
import { Readable } from "stream";

const endpoint = process.env.CLOUDFLARE_R2_ENDPOINT;
const accessKeyId = process.env.CLOUDFLARE_R2_ACCESS_KEY_ID;
const secretAccessKey = process.env.CLOUDFLARE_R2_SECRET_ACCESS_KEY;
const R2_BUCKET = process.env.CLOUDFLARE_R2_BUCKET ?? "dicoms";

if (!endpoint || !accessKeyId || !secretAccessKey) {
  throw new Error(
    "Missing CLOUDFLARE_R2_ENDPOINT, CLOUDFLARE_R2_ACCESS_KEY_ID or CLOUDFLARE_R2_SECRET_ACCESS_KEY",
  );
}

const r2Config = {
  region: "auto",
  endpoint,
  credentials: {
    accessKeyId,
    secretAccessKey,
  },
};

export const r2 = new S3Client(r2Config);

// ZIP downloads get their own client: their own socket pool (so they never make
// C-STORE uploads or C-MOVE/C-GET wait for a connection) and no SDK retries,
// because the ZIP code retries each file itself.
export const ZIP_R2_MAX_SOCKETS = 50;
const r2Zip = new S3Client({
  ...r2Config,
  maxAttempts: 1,
  // R2 sends x-amz-checksum-crc32 on full GETs (verified). With the SDK default
  // (WHEN_SUPPORTED) the body becomes a ChecksumStream, and destroying that
  // wrapper early leaves the real socket open: one pool slot leaked per
  // large-file probe until every ZIP download hangs. TLS already protects the
  // transfer, and fflate computes the ZIP's own CRC.
  responseChecksumValidation: "WHEN_REQUIRED",
  requestHandler: {
    httpAgent: { keepAlive: true, maxSockets: ZIP_R2_MAX_SOCKETS },
    httpsAgent: { keepAlive: true, maxSockets: ZIP_R2_MAX_SOCKETS },
  },
});

export const uploadToR2 = async (
  folder: string, // hospital folder e.g. "CADIA.PE"
  key: string, // dicom/<study>/<series>/<sop>.dcm
  body: Buffer,
): Promise<string> => {
  const fullKey = `${folder}/${key}`;

  await r2.send(
    new PutObjectCommand({
      Bucket: R2_BUCKET,
      Key: fullKey,
      Body: body,
      ContentType: "application/dicom",
    }),
  );

  return fullKey; // e.g. "CADIA.PE/dicom/<study>/<series>/<sop>.dcm"
};

export const downloadFromR2 = async (folder: string, key: string): Promise<Buffer> => {
  const bucket = process.env.CLOUDFLARE_R2_BUCKET ?? "dicoms";
  const result = await r2.send(
    new GetObjectCommand({
      Bucket: bucket,
      Key: `${folder}/${key}`,
    }),
  );

  if (!result.Body) {
    throw new Error(`Empty body from R2 for key: ${key}`);
  }

  // Convert readable stream to Buffer
  const stream = result.Body as Readable;
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// Opens an R2 object for ZIP export. Aborts when `signal` fires (client left)
// or when R2 sends no bytes for `idleTimeoutMs` — an idle timeout, not a total
// one, so a big file that is slow but moving is never cut. Callers must call
// bump() on every chunk, abort() if they stop reading early, and cleanup().
const openForZip = async (
  folder: string,
  key: string,
  signal: AbortSignal,
  idleTimeoutMs: number,
): Promise<{
  stream: Readable;
  length?: number;
  bump: () => void;
  abort: () => void;
  cleanup: () => void;
}> => {
  const idle = new AbortController();
  const stop = new AbortController(); // lets the caller drop the connection early
  const onIdle = () => idle.abort(new Error(`R2 sent no data for ${idleTimeoutMs}ms`));
  let timer = setTimeout(onIdle, idleTimeoutMs);
  const bump = () => {
    clearTimeout(timer);
    timer = setTimeout(onIdle, idleTimeoutMs);
  };
  const abortSignal = AbortSignal.any([signal, idle.signal, stop.signal]);

  try {
    const result = await r2Zip.send(
      new GetObjectCommand({
        Bucket: process.env.CLOUDFLARE_R2_BUCKET ?? "dicoms",
        Key: `${folder}/${key}`,
      }),
      { abortSignal },
    );
    bump();
    if (!result.Body) {
      throw new Error(`Empty body from R2 for key: ${key}`);
    }

    const stream = result.Body as Readable;
    // Abort must also stop a body that stalls mid-transfer, not just the request.
    const onAbort = () =>
      stream.destroy(
        abortSignal.reason instanceof Error ? abortSignal.reason : new Error("R2 download aborted"),
      );
    abortSignal.addEventListener("abort", onAbort, { once: true });
    if (abortSignal.aborted) {
      onAbort();
    }
    const cleanup = () => {
      clearTimeout(timer);
      abortSignal.removeEventListener("abort", onAbort);
    };
    const abort = () => {
      stop.abort(new Error("R2 download stopped early"));
      stream.destroy();
    };
    return { stream, length: result.ContentLength, bump, abort, cleanup };
  } catch (err) {
    clearTimeout(timer);
    throw err;
  }
};

// Not fixable by retrying: bad request, auth, missing object, object changed
// mid-download (412 on If-Match), bad range (416). 429/408/5xx are retried.
const PERMANENT_R2_STATUS = new Set([400, 401, 403, 404, 412, 416]);
export const isPermanentR2Error = (err: unknown): boolean => {
  const status = (err as { $metadata?: { httpStatusCode?: number } })?.$metadata?.httpStatusCode;
  return status !== undefined && PERMANENT_R2_STATUS.has(status);
};

/**
 * Small file for ZIP export, read into memory. When the object is bigger than
 * `maxBytes` the body is not read and only its size is returned (use
 * streamForZip for it).
 */
export const downloadForZip = async (
  folder: string,
  key: string,
  signal: AbortSignal,
  idleTimeoutMs: number,
  maxBytes: number,
): Promise<{ data: Buffer } | { largeSize: number }> => {
  const { stream, length, bump, abort, cleanup } = await openForZip(
    folder,
    key,
    signal,
    idleTimeoutMs,
  );
  try {
    if (length === undefined) {
      abort();
      throw new Error(`R2 sent no Content-Length for key: ${key}`);
    }
    if (length > maxBytes) {
      abort();
      return { largeSize: length };
    }
    const chunks: Buffer[] = [];
    for await (const chunk of stream as AsyncIterable<Buffer>) {
      bump();
      chunks.push(chunk);
    }
    return { data: Buffer.concat(chunks) };
  } finally {
    cleanup();
  }
};

export interface StreamForZipOptions {
  signal: AbortSignal; // client left
  idleTimeoutMs: number; // R2 sent nothing for this long → retry
  retryDelaysMs: number[]; // waits between consecutive no-progress failures
  maxResumes: number; // cap on R2 drops resumed for one file
  parkAfterMs: number; // client not draining for this long → release R2 + slot
  acquireSlot: () => Promise<void>;
  releaseSlot: () => void;
  onChunk: (chunk: Buffer) => void; // push into the ZIP entry
  consumerReady: () => Promise<void>; // resolves once the client has drained
}

/**
 * Large file for ZIP export, streamed chunk by chunk — never held whole in
 * memory or written to disk. Holds an R2 connection and a global slot only
 * while data is flowing: if the client stops draining for `parkAfterMs`, both
 * are released and the transfer resumes when the client catches up. R2 drops
 * are resumed from the last byte received (Range + If-Match on the ETag, so a
 * changed object fails instead of mixing versions). Returns bytes delivered.
 */
export const streamForZip = async (
  folder: string,
  key: string,
  opts: StreamForZipOptions,
): Promise<number> => {
  let received = 0;
  let total: number | undefined;
  let etag: string | undefined;
  let failuresWithoutProgress = 0;
  let resumes = 0;
  let consumerFailed = false; // errors from onChunk are not R2's fault: never retried

  for (;;) {
    let parked = false;
    let retryAfterMs = 0;
    const idle = new AbortController();
    const stop = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    const arm = () => {
      timer = setTimeout(
        () => idle.abort(new Error(`R2 sent no data for ${opts.idleTimeoutMs}ms`)),
        opts.idleTimeoutMs,
      );
    };
    const disarm = () => clearTimeout(timer);
    const abortSignal = AbortSignal.any([opts.signal, idle.signal, stop.signal]);

    await opts.acquireSlot();
    try {
      opts.signal.throwIfAborted();
      arm();
      const result = await r2Zip.send(
        new GetObjectCommand({
          Bucket: process.env.CLOUDFLARE_R2_BUCKET ?? "dicoms",
          Key: `${folder}/${key}`,
          Range: received > 0 ? `bytes=${received}-` : undefined,
          IfMatch: etag,
        }),
        { abortSignal },
      );
      disarm();
      if (!result.Body) {
        throw new Error(`Empty body from R2 for key: ${key}`);
      }
      if (received > 0 && !result.ContentRange?.startsWith(`bytes ${received}-`)) {
        stop.abort();
        throw new Error(`R2 did not honour Range bytes=${received}- (got ${result.ContentRange})`);
      }
      etag ??= result.ETag;
      total ??= result.ContentLength;
      if (total === undefined) {
        stop.abort();
        throw new Error(`R2 sent no Content-Length for key: ${key}`);
      }

      const stream = result.Body as Readable;
      const onAbort = () =>
        stream.destroy(
          abortSignal.reason instanceof Error
            ? abortSignal.reason
            : new Error("R2 download aborted"),
        );
      abortSignal.addEventListener("abort", onAbort, { once: true });
      if (abortSignal.aborted) {
        onAbort();
      }
      try {
        const it = (stream as AsyncIterable<Buffer>)[Symbol.asyncIterator]();
        for (;;) {
          arm(); // only while waiting on R2, not while the client drains
          const next = await it.next();
          disarm();
          if (next.done) {
            break;
          }
          received += next.value.length;
          failuresWithoutProgress = 0;
          try {
            opts.onChunk(next.value);
          } catch (err) {
            consumerFailed = true;
            throw err;
          }
          // Wait for the client, but don't hold R2 and a slot for a paused one.
          let readyTimer: NodeJS.Timeout | undefined;
          const drainedInTime = await Promise.race([
            opts.consumerReady().then(() => true),
            new Promise<boolean>((resolve) => {
              readyTimer = setTimeout(() => resolve(false), opts.parkAfterMs);
            }),
          ]);
          clearTimeout(readyTimer);
          if (!drainedInTime) {
            parked = true;
            break;
          }
          opts.signal.throwIfAborted();
        }
      } finally {
        abortSignal.removeEventListener("abort", onAbort);
        if (parked || received !== total) {
          stop.abort(); // drop the connection instead of leaving it half-read
        }
        stream.destroy();
      }

      if (!parked) {
        if (received !== total) {
          throw new Error(`R2 body ended at ${received} of ${total} bytes`);
        }
        return received;
      }
    } catch (err) {
      disarm();
      if (opts.signal.aborted || consumerFailed) {
        throw err;
      }
      if (total !== undefined && received === total) {
        return received; // every byte already delivered; a late error changes nothing
      }
      failuresWithoutProgress++;
      resumes++;
      if (
        isPermanentR2Error(err) ||
        failuresWithoutProgress > opts.retryDelaysMs.length ||
        resumes > opts.maxResumes
      ) {
        throw err;
      }
      retryAfterMs = opts.retryDelaysMs[failuresWithoutProgress - 1] * (0.75 + Math.random() * 0.5);
    } finally {
      opts.releaseSlot();
    }

    // Outside the slot: wait for the client (parked) or back off (R2 error).
    if (parked) {
      await opts.consumerReady();
      opts.signal.throwIfAborted();
    } else if (retryAfterMs > 0) {
      await sleep(retryAfterMs);
    }
  }
};
