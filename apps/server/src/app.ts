import { existsSync } from 'node:fs';
import { join } from 'node:path';
import fastifyStatic from '@fastify/static';
import { isGatewayError } from '@gcu/core';
import Fastify, { type FastifyError, type FastifyPluginAsync } from 'fastify';
import type { Logger } from './logger.js';
import { gatewayProblem, HttpProblem, problem } from './problems.js';

export interface HealthPort {
  /** Throws when the database is unreachable. */
  checkDatabase(): Promise<void>;
}

export interface AppOptions {
  logger: Logger;
  health: HealthPort;
  /** Folder with the built web app (index.html). Omitted in development, where Vite serves the UI. */
  webRoot?: string;
  /** Registers the API routes. Kept outside so tests can build the app without a database. */
  routes?: FastifyPluginAsync;
}

export { problem } from './problems.js';

export async function buildApp(options: AppOptions) {
  const app = Fastify({
    loggerInstance: options.logger,
    trustProxy: true,
    bodyLimit: 1024 * 1024,
    // Request IDs make logs traceable across one request.
    requestIdHeader: 'x-request-id',
  });

  app.setErrorHandler((error: unknown, request, reply) => {
    if (error instanceof HttpProblem) {
      return reply.status(error.body.status).type('application/problem+json').send(error.body);
    }
    if (isGatewayError(error)) {
      const body = gatewayProblem(error);
      request.log.warn(
        { kind: error.kind, provider: error.provider, model: error.model, status: error.status },
        'model call failed',
      );
      return reply.status(body.status).type('application/problem+json').send(body);
    }
    // Anything can be thrown; read only the fields Fastify errors carry, and never leak 5xx details.
    const e: Partial<FastifyError> = typeof error === 'object' && error !== null ? error : {};
    const status = typeof e.statusCode === 'number' && e.statusCode >= 400 && e.statusCode < 600 ? e.statusCode : 500;
    if (status >= 500) request.log.error({ err: error }, 'request failed');
    const body =
      e.validation !== undefined
        ? problem(400, 'invalid_request', 'The request is not valid', e.message)
        : status >= 500
          ? problem(status, 'internal_error', 'Something went wrong on our side')
          : problem(status, e.code ?? 'request_error', e.message ?? 'Request failed');
    return reply.status(status).type('application/problem+json').send(body);
  });

  app.get('/healthz', async () => ({ status: 'ok' }));

  app.get('/readyz', async (request, reply) => {
    try {
      await options.health.checkDatabase();
      return { status: 'ready' };
    } catch (err) {
      request.log.warn({ err }, 'readiness check failed');
      return reply
        .status(503)
        .type('application/problem+json')
        .send(problem(503, 'not_ready', 'The database is not reachable'));
    }
  });

  // Registered as a plugin, so it inherits the error handler above.
  if (options.routes) await app.register(options.routes);

  const webRoot = options.webRoot && existsSync(join(options.webRoot, 'index.html')) ? options.webRoot : undefined;
  if (webRoot) {
    await app.register(fastifyStatic, { root: webRoot, wildcard: false, index: ['index.html'] });
  }

  app.setNotFoundHandler((request, reply) => {
    // Unknown API routes are JSON errors; any other GET serves the single-page app so client routes work on reload.
    // A missing file (a path with an extension, e.g. an old /assets/*.js after a deploy) is a plain 404, never
    // index.html: the browser would otherwise try to run HTML as a script and show a blank page.
    const path = request.url.split('?')[0]!;
    if (request.url.startsWith('/v1/') || request.method !== 'GET' || !webRoot || /\.[A-Za-z0-9]+$/.test(path)) {
      return reply
        .status(404)
        .type('application/problem+json')
        .send(problem(404, 'not_found', 'Not found'));
    }
    return reply.sendFile('index.html');
  });

  return app;
}
