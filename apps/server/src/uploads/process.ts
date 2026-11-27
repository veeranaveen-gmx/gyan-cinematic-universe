import { countDialogueLines, countWords, parseStoryText, type ModelGateway } from '@gcu/core';
import { MAX_UPLOAD_BYTES } from '@gcu/shared';
import { extractText, getDocumentProxy } from 'unpdf';
import { currentSignal } from '../call-scope.js';

export interface ProcessedUpload {
  text: string;
  stats: { pages?: number; scenes?: number; dialogueLines?: number; words?: number };
  method: string;
}

export class UnreadableUpload extends Error {}

/** Deterministic PDF text extraction (no model, KICKOFF.md section 4). Scanned PDFs have no text layer and are refused. */
export async function readPdf(bytes: Uint8Array): Promise<ProcessedUpload> {
  let pages: number;
  let text: string;
  try {
    const pdf = await getDocumentProxy(bytes);
    const out = await extractText(pdf, { mergePages: true });
    pages = out.totalPages;
    text = out.text;
  } catch {
    throw new UnreadableUpload('This file could not be read as a PDF');
  }
  if (countWords(text) < 5) {
    throw new UnreadableUpload('This PDF has no selectable text (it may be a scan); paste the story instead');
  }
  const parsed = parseStoryText(text);
  return {
    text,
    stats: { pages, scenes: parsed.scenes.length, dialogueLines: countDialogueLines(text), words: countWords(text) },
    method: 'read without AI',
  };
}

export const MAX_BYTES = MAX_UPLOAD_BYTES;

export async function transcribe(
  gateway: ModelGateway,
  ctx: { tenantId: string; requestId: string },
  bytes: Uint8Array,
  fileName: string,
  mimeType: string,
): Promise<ProcessedUpload> {
  const res = await gateway.transcribe(
    {
      tenantId: ctx.tenantId,
      projectId: null,
      step: 'transcribe_voice_note',
      requestId: ctx.requestId,
      signal: currentSignal(),
    },
    { bytes, mimeType, fileName },
  );
  const text = res.value.trim();
  return { text, stats: { words: countWords(text) }, method: `transcribed with ${res.modelId}` };
}
