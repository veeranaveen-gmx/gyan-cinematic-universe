import type { ModelGateway } from '@gcu/core';
import type { Prisma } from '@gcu/db';
import { type Db } from '@gcu/db';
import { CreateUploadRequest, MAX_UPLOAD_BYTES, type UploadView } from '@gcu/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { actorFor } from '../actor.js';
import { HttpProblem, parseBody } from '../problems.js';
import { storageKeys, type ObjectStorage } from '../storage/s3.js';
import { readPdf, transcribe, UnreadableUpload } from './process.js';

type UploadRow = Prisma.UploadGetPayload<object>;

const IdParam = z.object({ id: z.string().uuid() });
/** A processing claim older than this is treated as abandoned (the process died) and may be taken over. */
const CLAIM_TTL_MS = 10 * 60 * 1000;

function view(u: UploadRow): UploadView {
  const meta = (u.meta ?? {}) as { stats?: UploadView['stats']; method?: string };
  return {
    uploadId: u.id,
    kind: u.kind as UploadView['kind'],
    fileName: u.fileName,
    sizeBytes: u.sizeBytes,
    status: u.status,
    text: u.extractedText,
    stats: meta.stats ?? {},
    method: meta.method ?? null,
    error: u.error,
  };
}

function requireStorage(storage: ObjectStorage | null): ObjectStorage {
  if (!storage) {
    throw new HttpProblem(
      503,
      'storage_not_configured',
      'File uploads are not set up yet',
      'Paste the text instead, or ask the admin to add the S3 settings.',
    );
  }
  return storage;
}

export function uploadRoutes(db: Db, storage: ObjectStorage | null, gateway: ModelGateway) {
  return async function register(app: FastifyInstance): Promise<void> {
    app.post('/v1/uploads', async (request, reply) => {
      const actor = actorFor(request);
      const s3 = requireStorage(storage);
      const req = parseBody(CreateUploadRequest, request.body);
      const contentType = req.contentType.split(';')[0]!.trim().toLowerCase();
      const row = await db.upload.create({
        data: {
          tenantId: actor.tenantId,
          createdBy: actor.userId,
          kind: req.kind,
          fileName: req.fileName,
          sizeBytes: req.sizeBytes,
          contentType,
          storageKey: 'pending',
        },
      });
      const key = storageKeys.upload(actor.tenantId, row.id);
      await db.upload.update({ where: { id: row.id }, data: { storageKey: key } });
      const put = await s3.presignPut(key, contentType, req.sizeBytes);
      return reply
        .status(201)
        .send({ uploadId: row.id, uploadUrl: put.url, headers: put.headers, expiresAt: put.expiresAt });
    });

    app.get('/v1/uploads/:id', async (request) => {
      const { id } = parseBody(IdParam, request.params);
      const actor = actorFor(request);
      const row = await db.upload.findFirst({ where: { id, tenantId: actor.tenantId, createdBy: actor.userId } });
      if (!row) throw new HttpProblem(404, 'not_found', 'Upload not found');
      return view(row);
    });

    /** Extracts the PDF's text or transcribes the voice note, once. Repeated calls return the stored result. */
    app.post('/v1/uploads/:id/process', { config: { deadlineMs: 240_000 } }, async (request) => {
      const actor = actorFor(request);
      const s3 = requireStorage(storage);
      const { id } = parseBody(IdParam, request.params);
      const row = await db.upload.findFirst({ where: { id, tenantId: actor.tenantId, createdBy: actor.userId } });
      if (!row) throw new HttpProblem(404, 'not_found', 'Upload not found');
      if (row.status !== 'pending') return view(row);

      const head = await s3.head(row.storageKey);
      if (!head) throw new HttpProblem(409, 'upload_incomplete', 'The file has not finished uploading');

      // Claim the upload so two requests never transcribe (and pay for) the same file twice.
      const claimed = await db.$executeRaw`
        UPDATE uploads SET meta = meta || jsonb_build_object('processingAt', now()), updated_at = now()
        WHERE id = ${row.id}::uuid AND status = 'pending'
          AND (NOT (meta ? 'processingAt') OR (meta->>'processingAt')::timestamptz < now() - ${`${CLAIM_TTL_MS / 1000} seconds`}::interval)`;
      if (claimed === 0)
        throw new HttpProblem(409, 'upload_processing', 'This file is already being processed; check again shortly');

      try {
        const max = MAX_UPLOAD_BYTES[row.kind === 'pdf' ? 'pdf' : 'audio'];
        const bytes = await s3.getBytes(row.storageKey, max);
        const out =
          row.kind === 'pdf'
            ? await readPdf(bytes)
            : await transcribe(
                gateway,
                { tenantId: actor.tenantId, requestId: request.id },
                bytes,
                row.fileName,
                row.contentType,
              );
        const saved = await db.upload.update({
          where: { id: row.id },
          data: {
            status: 'ready',
            extractedText: out.text,
            meta: { stats: out.stats, method: out.method } as Prisma.InputJsonValue,
            error: null,
          },
        });
        return view(saved);
      } catch (e) {
        if (e instanceof UnreadableUpload) {
          const failed = await db.upload.update({
            where: { id: row.id },
            data: { status: 'failed', error: e.message },
          });
          return view(failed);
        }
        // Temporary failures (e.g. the transcriber is down) release the claim so the creator can retry.
        await db.$executeRaw`UPDATE uploads SET meta = meta - 'processingAt' WHERE id = ${row.id}::uuid`;
        throw e;
      }
    });
  };
}
