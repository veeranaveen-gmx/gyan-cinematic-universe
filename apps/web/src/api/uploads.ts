import { CreateUploadRequest, type UploadKind, type UploadView } from '@gcu/shared';
import { backoffDelay, newIdempotencyKey } from './client';
import { uploadsApi } from './endpoints';
import { ApiError, isAbortError } from './problem';

export type UploadPhase = 'uploading' | 'processing';

export interface UploadProgress {
  phase: UploadPhase;
  /** 0..1 while the bytes go to storage. */
  fraction: number;
}

/** PUTs bytes straight to storage with the presigned headers; XHR because fetch has no upload progress. */
function putToStorage(
  url: string,
  headers: Record<string, string>,
  file: Blob,
  onProgress: (fraction: number) => void,
  signal: AbortSignal,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', url);
    for (const [k, v] of Object.entries(headers)) xhr.setRequestHeader(k, v);
    xhr.upload.onprogress = (e) => e.lengthComputable && onProgress(e.loaded / e.total);
    xhr.onload = () =>
      xhr.status >= 200 && xhr.status < 300
        ? resolve()
        : reject(
            new ApiError({
              status: xhr.status >= 500 ? 502 : xhr.status,
              code: 'storage_upload_failed',
              title: 'The file could not be stored. Try again.',
            }),
          );
    xhr.onerror = () =>
      reject(new ApiError({ status: 0, code: 'network_error', title: 'The upload was interrupted. Try again.' }));
    xhr.onabort = () => reject(new DOMException('Upload cancelled', 'AbortError'));
    signal.addEventListener('abort', () => xhr.abort(), { once: true });
    xhr.send(file);
  });
}

/**
 * The presigned upload flow: ask the API for a URL, PUT the bytes, then ask the API to read the file
 * (PDF text extraction or transcription). Throws ApiError; a 503 `storage_not_configured` means uploads are off.
 */
export async function uploadFile(
  kind: UploadKind,
  file: File | Blob,
  fileName: string,
  onProgress: (p: UploadProgress) => void,
  signal: AbortSignal,
): Promise<UploadView> {
  const request = { kind, fileName, sizeBytes: file.size, contentType: file.type || 'application/octet-stream' };
  const parsed = CreateUploadRequest.safeParse(request);
  if (!parsed.success) {
    const message = parsed.error.issues[0]?.message ?? 'This file can’t be uploaded.';
    throw new ApiError({ status: 422, code: 'validation_failed', title: capitalise(message) });
  }
  onProgress({ phase: 'uploading', fraction: 0 });
  const created = await uploadsApi.create(parsed.data, { idempotencyKey: newIdempotencyKey(), signal });
  await putToStorage(
    created.uploadUrl,
    created.headers,
    file,
    (f) => onProgress({ phase: 'uploading', fraction: f }),
    signal,
  );
  onProgress({ phase: 'processing', fraction: 1 });

  const view = await processUpload(created.uploadId, signal);
  if (view.status === 'failed') {
    throw new ApiError({
      status: 422,
      code: 'upload_failed',
      title: view.error ?? 'We couldn’t read this file.',
      body: view,
    });
  }
  return view;
}

/** How often, and for how long, to check on a file another request is already processing. */
const POLL_EVERY_MS = 2_000;
const POLL_FOR_MS = 3 * 60_000;
/** The storage PUT can take a moment to become visible to the API. */
const INCOMPLETE_RETRIES = 3;

/**
 * POST /process is synchronous: it answers `ready` or `failed`. A 409 `upload_processing` means another call
 * is already reading the file, so poll GET /v1/uploads/:id instead of starting the work again.
 */
async function processUpload(uploadId: string, signal: AbortSignal): Promise<UploadView> {
  const key = newIdempotencyKey();
  for (let attempt = 0; ; attempt++) {
    try {
      return await uploadsApi.process(uploadId, { idempotencyKey: key, signal });
    } catch (e) {
      if (e instanceof ApiError && e.code === 'upload_incomplete' && attempt < INCOMPLETE_RETRIES) {
        await sleep(backoffDelay(attempt, 1_000, 4_000), signal);
        continue;
      }
      if (e instanceof ApiError && e.code === 'upload_processing') return pollUpload(uploadId, signal);
      throw e;
    }
  }
}

async function pollUpload(uploadId: string, signal: AbortSignal): Promise<UploadView> {
  const until = Date.now() + POLL_FOR_MS;
  while (Date.now() < until) {
    await sleep(POLL_EVERY_MS, signal);
    const view = await uploadsApi.get(uploadId, { signal });
    if (view.status !== 'pending') return view;
  }
  throw new ApiError({
    status: 504,
    code: 'processing_timeout',
    title: 'Reading the file is taking too long. Try again.',
  });
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(t);
        reject(new DOMException('Cancelled', 'AbortError'));
      },
      { once: true },
    );
  });
}

function capitalise(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

export function isStorageOff(e: unknown): boolean {
  return e instanceof ApiError && e.code === 'storage_not_configured';
}

export { isAbortError };
