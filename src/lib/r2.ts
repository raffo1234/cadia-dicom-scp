import {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  CreateMultipartUploadCommand,
  UploadPartCommand,
  CompleteMultipartUploadCommand,
  AbortMultipartUploadCommand,
  type CompletedPart,
} from "@aws-sdk/client-s3";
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
 * File for ZIP export, read into memory. When the object is bigger than
 * `maxBytes` the body is not read and only its size is returned.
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

// Prepared ZIPs (GET /download/prepare). SDK retries stay on: a failed part is
// re-sent whole from memory. No checksum headers, as with r2Zip. Timeouts so
// a stalled request fails instead of hanging the build (and everyone waiting
// on it) forever.
const r2Upload = new S3Client({
  ...r2Config,
  requestChecksumCalculation: "WHEN_REQUIRED",
  responseChecksumValidation: "WHEN_REQUIRED",
  requestHandler: { connectionTimeout: 10_000, requestTimeout: 60_000 },
});
// R2 requires every part but the last to have the same size.
const ZIP_PART_BYTES = 16 * 1024 * 1024;

/** Age of an R2 object in ms, or undefined when it does not exist. */
export const r2ObjectAgeMs = async (key: string): Promise<number | undefined> => {
  try {
    const head = await r2Upload.send(new HeadObjectCommand({ Bucket: R2_BUCKET, Key: key }));
    return head.LastModified ? Date.now() - head.LastModified.getTime() : 0;
  } catch (err) {
    if ((err as { $metadata?: { httpStatusCode?: number } })?.$metadata?.httpStatusCode === 404) {
      return undefined;
    }
    throw err;
  }
};

/**
 * Streams `body` into R2 as one object, in equal parts. The object only appears
 * once every part is in, so a body that fails or is cut never leaves a partial
 * file: the upload is aborted instead. While a part uploads, `body` is not
 * read, which holds back whoever produces it. Returns bytes stored.
 */
export const uploadStreamToR2 = async (
  key: string,
  body: AsyncIterable<Buffer>,
  contentType: string,
  contentDisposition: string,
): Promise<number> => {
  const { UploadId } = await r2Upload.send(
    new CreateMultipartUploadCommand({
      Bucket: R2_BUCKET,
      Key: key,
      ContentType: contentType,
      ContentDisposition: contentDisposition,
    }),
  );
  const parts: CompletedPart[] = [];
  let total = 0;
  // ponytail: one part in flight; upload parts in parallel if prepare time matters
  const put = async (data: Buffer): Promise<void> => {
    const PartNumber = parts.length + 1;
    const { ETag } = await r2Upload.send(
      new UploadPartCommand({ Bucket: R2_BUCKET, Key: key, UploadId, PartNumber, Body: data }),
    );
    parts.push({ ETag, PartNumber });
    total += data.length;
  };
  try {
    let pending: Buffer[] = [];
    let size = 0;
    for await (const chunk of body) {
      pending.push(chunk);
      size += chunk.length;
      while (size >= ZIP_PART_BYTES) {
        const all = Buffer.concat(pending, size);
        await put(all.subarray(0, ZIP_PART_BYTES));
        pending = [all.subarray(ZIP_PART_BYTES)];
        size -= ZIP_PART_BYTES;
      }
    }
    if (size > 0 || parts.length === 0) {
      await put(Buffer.concat(pending, size));
    }
    await r2Upload.send(
      new CompleteMultipartUploadCommand({
        Bucket: R2_BUCKET,
        Key: key,
        UploadId,
        MultipartUpload: { Parts: parts },
      }),
    );
    return total;
  } catch (err) {
    await r2Upload
      .send(new AbortMultipartUploadCommand({ Bucket: R2_BUCKET, Key: key, UploadId }))
      .catch(() => {});
    throw err;
  }
};
