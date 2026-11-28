import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildApp } from './app.js';
import { createLogger } from './logger.js';

const logger = createLogger('test');
logger.level = 'silent';
const healthy = { checkDatabase: async () => {} };
const broken = {
  checkDatabase: async () => {
    throw new Error('connection refused');
  },
};

describe('health endpoints', () => {
  it('reports liveness without touching the database', async () => {
    const app = await buildApp({ logger, health: broken });
    const res = await app.inject({ method: 'GET', url: '/healthz' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: 'ok' });
  });

  it('reports readiness from the database check', async () => {
    const ok = await buildApp({ logger, health: healthy });
    expect((await ok.inject({ method: 'GET', url: '/readyz' })).statusCode).toBe(200);

    const down = await buildApp({ logger, health: broken });
    const res = await down.inject({ method: 'GET', url: '/readyz' });
    expect(res.statusCode).toBe(503);
    expect(res.headers['content-type']).toContain('application/problem+json');
    expect(res.json()).toMatchObject({ code: 'not_ready', status: 503 });
    expect(res.body).not.toContain('connection refused');
  });
});

describe('routing', () => {
  it('answers unknown API routes with problem+json', async () => {
    const app = await buildApp({ logger, health: healthy });
    const res = await app.inject({ method: 'GET', url: '/v1/nope' });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ code: 'not_found' });
  });

  it('serves the single-page app for client routes when a web build exists', async () => {
    const webRoot = mkdtempSync(join(tmpdir(), 'gcu-web-'));
    writeFileSync(join(webRoot, 'index.html'), '<!doctype html><title>Shot Planner</title>');
    const app = await buildApp({ logger, health: healthy, webRoot });
    const res = await app.inject({ method: 'GET', url: '/projects/123/story' });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('Shot Planner');
    expect((await app.inject({ method: 'GET', url: '/v1/projects' })).statusCode).toBe(404);
    // A missing asset is a 404, never index.html run as a script.
    expect((await app.inject({ method: 'GET', url: '/assets/index-old.js' })).statusCode).toBe(404);
  });
});
