import { MAX_STORY_CHARS, MAX_UPLOAD_BYTES, type ProjectInput, type UploadView } from '@gcu/shared';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError, isAbortError } from '../../api/problem';
import { uploadFile } from '../../api/uploads';

export type AttachmentKind = 'pdf' | 'text' | 'audio';
export type AttachmentStatus = 'uploading' | 'processing' | 'ready' | 'failed';

export interface Attachment {
  localId: string;
  kind: AttachmentKind;
  fileName: string;
  sizeBytes: number;
  status: AttachmentStatus;
  /** 0..1 while uploading. */
  fraction: number;
  /** Set once the server has read a PDF or transcribed audio. */
  upload: UploadView | null;
  /** The text of a .txt file, read in the browser. */
  text: string | null;
  error: ApiError | null;
  /** Audio is intent evidence (how it should feel), not story text. */
  isIntentEvidence: boolean;
}

const MAX_ATTACHMENTS = 9; // plus the idea or pasted text: the API accepts at most 10 inputs

function kindOf(file: File): AttachmentKind | null {
  const name = file.name.toLowerCase();
  if (file.type === 'application/pdf' || name.endsWith('.pdf')) return 'pdf';
  if (file.type === 'text/plain' || name.endsWith('.txt')) return 'text';
  if (file.type.startsWith('audio/')) return 'audio';
  return null;
}

/**
 * Files added on the input screen: PDFs and audio go through the presigned upload flow; .txt is read locally.
 * Each upload can be removed (which cancels it) or retried after a failure.
 */
export function useAttachments() {
  const [items, setItems] = useState<Attachment[]>([]);
  const controllers = useRef(new Map<string, AbortController>());
  const blobs = useRef(new Map<string, Blob>());
  const itemsRef = useRef(items);
  itemsRef.current = items;

  useEffect(() => {
    const map = controllers.current;
    return () => map.forEach((c) => c.abort());
  }, []);

  const patch = useCallback((localId: string, p: Partial<Attachment>) => {
    setItems((list) => list.map((a) => (a.localId === localId ? { ...a, ...p } : a)));
  }, []);

  const start = useCallback(
    async (a: Attachment, blob: Blob) => {
      const controller = new AbortController();
      controllers.current.set(a.localId, controller);
      try {
        if (a.kind === 'text') {
          if (blob.size > MAX_UPLOAD_BYTES.text) throw tooLarge('Text files', MAX_UPLOAD_BYTES.text);
          const text = (await blob.text()).trim();
          if (!text) throw new ApiError({ status: 422, code: 'empty_file', title: 'This file is empty.' });
          if (text.length > MAX_STORY_CHARS) {
            throw new ApiError({
              status: 422,
              code: 'too_long',
              title: 'This story is longer than we can read at once.',
            });
          }
          patch(a.localId, { status: 'ready', text, fraction: 1 });
          return;
        }
        const kind = a.kind === 'pdf' ? 'pdf' : 'audio';
        const view = await uploadFile(
          kind,
          blob,
          a.fileName,
          (p) => patch(a.localId, { status: p.phase, fraction: p.fraction }),
          controller.signal,
        );
        patch(a.localId, { status: 'ready', upload: view, fraction: 1 });
      } catch (e) {
        if (isAbortError(e) || controller.signal.aborted) return;
        const error =
          e instanceof ApiError
            ? e
            : new ApiError({ status: 0, code: 'read_failed', title: 'We couldn’t read this file.' });
        patch(a.localId, { status: 'failed', error });
      } finally {
        controllers.current.delete(a.localId);
      }
    },
    [patch],
  );

  /** Adds files from the drop zone or a file picker. Unsupported files come back as a message. */
  const addFiles = useCallback(
    (files: Iterable<File>, only?: AttachmentKind): string | null => {
      const added: Array<[Attachment, Blob]> = [];
      let rejected: string | null = null;
      for (const file of files) {
        const kind = kindOf(file);
        if (!kind || (only && kind !== only)) {
          rejected = `${file.name} isn’t a ${only === 'audio' ? 'supported audio file' : 'PDF or .txt file'}.`;
          continue;
        }
        added.push([newAttachment(kind, file.name, file.size), file]);
      }
      // Side effects stay outside the state updater: StrictMode may run updaters twice.
      const room = Math.max(0, MAX_ATTACHMENTS - itemsRef.current.length);
      if (added.length > room) rejected = `You can add up to ${MAX_ATTACHMENTS} files.`;
      const accepted = added.slice(0, room);
      setItems((list) => [...list, ...accepted.map(([a]) => a)]);
      for (const [a, blob] of accepted) {
        blobs.current.set(a.localId, blob);
        void start(a, blob);
      }
      return rejected;
    },
    [start],
  );

  /** Adds a recorded voice note. */
  const addBlob = useCallback(
    (blob: Blob, fileName: string) => {
      const a = newAttachment('audio', fileName, blob.size);
      blobs.current.set(a.localId, blob);
      setItems((list) => [...list, a]);
      void start(a, blob);
    },
    [start],
  );

  const remove = useCallback((localId: string) => {
    controllers.current.get(localId)?.abort();
    blobs.current.delete(localId);
    setItems((list) => list.filter((a) => a.localId !== localId));
  }, []);

  const retry = useCallback(
    (localId: string) => {
      const blob = blobs.current.get(localId);
      const a = items.find((x) => x.localId === localId);
      if (!blob || !a) return;
      const fresh = { ...a, status: 'uploading' as const, fraction: 0, error: null };
      patch(localId, fresh);
      void start(fresh, blob);
    },
    [items, patch, start],
  );

  const busy = items.some((a) => a.status === 'uploading' || a.status === 'processing');
  return { items, addFiles, addBlob, remove, retry, busy };
}

function newAttachment(kind: AttachmentKind, fileName: string, sizeBytes: number): Attachment {
  return {
    localId: crypto.randomUUID(),
    kind,
    fileName,
    sizeBytes,
    status: kind === 'text' ? 'processing' : 'uploading',
    fraction: 0,
    upload: null,
    text: null,
    error: null,
    isIntentEvidence: kind === 'audio',
  };
}

function tooLarge(label: string, max: number): ApiError {
  return new ApiError({ status: 413, code: 'too_large', title: `${label} are limited to ${max / (1024 * 1024)} MB.` });
}

/** The ready attachments as project inputs, in the order they were added. */
export function attachmentInputs(items: Attachment[]): ProjectInput[] {
  return items.flatMap((a): ProjectInput[] => {
    if (a.status !== 'ready') return [];
    if (a.kind === 'text' && a.text)
      return [{ kind: 'text', text: a.text, fileName: a.fileName, isIntentEvidence: false }];
    if (a.upload) return [{ kind: 'upload', uploadId: a.upload.uploadId, isIntentEvidence: a.isIntentEvidence }];
    return [];
  });
}
