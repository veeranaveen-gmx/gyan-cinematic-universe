import { createVerify, generateKeyPairSync } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchStub, json } from '../../test/fakes.js';
import { GatewayError } from '../errors.js';
import type { ProviderConnection } from '../types.js';
import { geminiAdapter } from './gemini.js';
import { googleCapabilities } from './google.js';
import {
  clearVertexTokens,
  parseServiceAccountKey,
  parseVertexCredential,
  vertexAdapter,
  vertexEndpoint,
  vertexKeyLabel,
} from './vertex.js';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

const keyFile = JSON.stringify({
  type: 'service_account',
  project_id: 'gcu-proj-123',
  private_key_id: 'abcdef0123456789',
  private_key: pem,
  client_email: 'gcu-vertex@gcu-proj-123.iam.gserviceaccount.com',
  // A pasted file naming another token endpoint must not redirect where the signed assertion goes.
  token_uri: 'https://evil.example.com/token',
});
const conn: ProviderConnection = { apiKey: keyFile, baseUrl: null };

function stub(responses: Array<Response | Error>): ReturnType<typeof fetchStub> {
  const s = fetchStub(responses);
  vi.stubGlobal('fetch', s.fn);
  return s;
}

const tokenOk = () => json({ access_token: 'ya29.test-token', expires_in: 3600, token_type: 'Bearer' });
const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');

beforeEach(() => clearVertexTokens());
afterEach(() => vi.unstubAllGlobals());

describe('vertex key handling', () => {
  it('accepts a service account key and refuses anything else with a plain reason', () => {
    expect(parseServiceAccountKey(keyFile)).toMatchObject({
      projectId: 'gcu-proj-123',
      privateKeyId: 'abcdef0123456789',
    });
    expect(() => parseServiceAccountKey('sk-not-json')).toThrow(/service account JSON key/);
    expect(() => parseServiceAccountKey(JSON.stringify({ type: 'authorized_user' }))).toThrow(GatewayError);
    expect(() => parseServiceAccountKey(null)).toThrow(/no sign-in is saved/);
    expect(vertexKeyLabel(keyFile)).toBe('6789');
  });

  it('uses the global endpoint by default and a region only from a regional address', () => {
    expect(vertexEndpoint(null)).toEqual({ host: 'https://aiplatform.googleapis.com', location: 'global' });
    expect(vertexEndpoint('https://us-central1-aiplatform.googleapis.com/')).toEqual({
      host: 'https://us-central1-aiplatform.googleapis.com',
      location: 'us-central1',
    });
    expect(() => vertexEndpoint('https://example.com')).toThrow(/Vertex AI address/);
  });
});

describe('vertex adapter', () => {
  it('signs a JWT for Google only, then calls generateContent on the key’s project', async () => {
    const s = stub([
      tokenOk(),
      json({
        modelVersion: 'gemini-3.8-flash-001',
        candidates: [{ finishReason: 'STOP', content: { parts: [{ text: '{"a":1}' }] } }],
        usageMetadata: { promptTokenCount: 300, candidatesTokenCount: 5 },
      }),
    ]);
    const out = await vertexAdapter.generate(conn, {
      model: 'gemini-3.8-flash',
      system: 'sys',
      messages: [
        {
          role: 'user',
          content: 'Check the panels.',
          images: [{ label: 'Panel S01_SH01', mimeType: 'image/png', data: new Uint8Array(PNG) }],
        },
      ],
      params: { maxOutputTokens: 512 },
      signal: AbortSignal.timeout(5000),
    });

    // 1. The token request: always Google's endpoint, a JWT bearer grant, a signature that verifies.
    expect(s.calls[0]?.url).toBe('https://oauth2.googleapis.com/token');
    const form = new URLSearchParams(String(s.calls[0]?.init.body));
    expect(form.get('grant_type')).toBe('urn:ietf:params:oauth:grant-type:jwt-bearer');
    const [h, c, sig] = form.get('assertion')!.split('.');
    const claims = JSON.parse(Buffer.from(c!, 'base64url').toString()) as Record<string, unknown>;
    expect(claims).toMatchObject({
      iss: 'gcu-vertex@gcu-proj-123.iam.gserviceaccount.com',
      aud: 'https://oauth2.googleapis.com/token',
      scope: 'https://www.googleapis.com/auth/cloud-platform',
    });
    expect(JSON.parse(Buffer.from(h!, 'base64url').toString())).toMatchObject({
      alg: 'RS256',
      kid: 'abcdef0123456789',
    });
    expect(createVerify('RSA-SHA256').update(`${h}.${c}`).verify(publicKey, sig!, 'base64url')).toBe(true);

    // 2. The model call: the key's project, the global location, the token, images before the words.
    expect(s.calls[1]?.url).toBe(
      'https://aiplatform.googleapis.com/v1/projects/gcu-proj-123/locations/global/publishers/google/models/gemini-3.8-flash:generateContent',
    );
    const headers = s.calls[1]?.init.headers as Record<string, string>;
    expect(headers.authorization).toBe('Bearer ya29.test-token');
    expect(headers['x-goog-user-project']).toBe('gcu-proj-123');
    const body = JSON.parse(String(s.calls[1]?.init.body)) as { contents: Array<{ parts: unknown[] }> };
    expect(body.contents[0]?.parts).toEqual([
      { text: 'Panel S01_SH01' },
      { inlineData: { mimeType: 'image/png', data: PNG.toString('base64') } },
      { text: 'Check the panels.' },
    ]);
    expect(out).toMatchObject({ text: '{"a":1}', finish: 'stop', usage: { inputTokens: 300, outputTokens: 5 } });
  });

  it('reuses one access token across calls', async () => {
    const ok = () =>
      json({ candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'x' }] } }], usageMetadata: {} });
    const s = stub([tokenOk(), ok(), ok()]);
    const req = {
      model: 'gemini-3.8-flash',
      system: 's',
      messages: [{ role: 'user' as const, content: 'hi' }],
      params: { maxOutputTokens: 16 },
      signal: AbortSignal.timeout(5000),
    };
    await vertexAdapter.generate(conn, req);
    await vertexAdapter.generate(conn, req);
    expect(s.calls.filter((c) => c.url.includes('oauth2')).length).toBe(1);
  });

  it('draws an image with references, reading image tokens and skipping interim thought images', async () => {
    const s = stub([
      tokenOk(),
      json({
        candidates: [
          {
            finishReason: 'STOP',
            content: {
              parts: [
                { inlineData: { mimeType: 'image/png', data: 'AAAA' }, thought: true },
                { text: 'Here is the panel.' },
                { inlineData: { mimeType: 'image/png', data: PNG.toString('base64') } },
              ],
            },
          },
        ],
        usageMetadata: {
          promptTokenCount: 900,
          candidatesTokenCount: 1130,
          candidatesTokensDetails: [
            { modality: 'TEXT', tokenCount: 10 },
            { modality: 'IMAGE', tokenCount: 1120 },
          ],
        },
      }),
    ]);
    const out = await vertexAdapter.generateImage!(
      { ...conn, baseUrl: 'https://us-central1-aiplatform.googleapis.com' },
      {
        model: 'gemini-3-pro-image',
        system: 'Draw storyboard frames.',
        prompt: 'Theo on the wall at dusk.',
        references: [{ label: 'Reference: Theo', mimeType: 'image/png', data: new Uint8Array(PNG) }],
        aspectRatio: '16:9',
        size: '2K',
        signal: AbortSignal.timeout(5000),
      },
    );
    expect(s.calls[1]?.url).toContain(
      'https://us-central1-aiplatform.googleapis.com/v1/projects/gcu-proj-123/locations/us-central1/',
    );
    const body = JSON.parse(String(s.calls[1]?.init.body)) as Record<string, unknown>;
    expect(body.generationConfig).toEqual({
      responseModalities: ['TEXT', 'IMAGE'],
      imageConfig: { aspectRatio: '16:9', imageSize: '2K' },
    });
    expect(body.systemInstruction).toEqual({ parts: [{ text: 'Draw storyboard frames.' }] });
    expect(out.images).toHaveLength(1);
    expect(Buffer.from(out.images[0]!.data).equals(PNG)).toBe(true);
    expect(out.usage).toMatchObject({ outputTokens: 1130, imageOutputTokens: 1120, images: 1 });
  });

  it('reports a rejected or revoked key as an auth error, not a bad request', async () => {
    stub([json({ error: 'invalid_grant', error_description: 'Invalid JWT Signature.' }, 400)]);
    await expect(vertexAdapter.listModels(conn, AbortSignal.timeout(5000))).rejects.toMatchObject({ kind: 'auth' });
  });

  it('lists only usable Gemini models with their capabilities', async () => {
    stub([
      tokenOk(),
      json({
        publisherModels: [
          { name: 'publishers/google/models/gemini-3-pro-image', launchStage: 'GA' },
          { name: 'publishers/google/models/gemini-3.8-flash', launchStage: 'GA' },
          { name: 'publishers/google/models/gemini-2.5-pro-exp-03-25', launchStage: 'EXPERIMENTAL' },
          { name: 'publishers/google/models/gemini-3.8-flash-tts', launchStage: 'GA' },
          { name: 'publishers/google/models/imagen-4.0', launchStage: 'GA' },
        ],
      }),
    ]);
    const models = await vertexAdapter.listModels(conn, AbortSignal.timeout(5000));
    expect(models.map((m) => [m.modelId, m.capabilities])).toEqual([
      ['gemini-3-pro-image', ['image', 'vision']],
      ['gemini-3.8-flash', ['text', 'json', 'audio', 'vision']],
      ['gemini-3.8-flash-tts', ['tts']],
    ]);
  });
});

describe('google capabilities', () => {
  it('knows image models by name, including the nano-banana family', () => {
    expect(googleCapabilities('gemini-3.1-flash-image')).toEqual(['image', 'vision']);
    expect(googleCapabilities('gemini-nano-banana-2.1')).toEqual(['image', 'vision']);
    expect(googleCapabilities('models/gemini-3.8-flash')).toEqual(['text', 'json', 'audio', 'vision']);
    expect(googleCapabilities('veo-3.1')).toBeNull();
  });

  it('the Gemini API adapter draws images too, with the key in a header', async () => {
    const s = stub([
      json({
        candidates: [
          { finishReason: 'STOP', content: { parts: [{ inlineData: { mimeType: 'image/png', data: 'iVBO' } }] } },
        ],
        usageMetadata: {
          candidatesTokenCount: 1120,
          candidatesTokensDetails: [{ modality: 'IMAGE', tokenCount: 1120 }],
        },
      }),
    ]);
    const out = await geminiAdapter.generateImage!(
      { apiKey: 'AIza-test', baseUrl: null },
      {
        model: 'gemini-3-pro-image',
        system: '',
        prompt: 'A sheep.',
        references: [],
        aspectRatio: '1:1',
        size: '1K',
        signal: AbortSignal.timeout(5000),
      },
    );
    expect(s.calls[0]?.url).toBe(
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-3-pro-image:generateContent',
    );
    expect(JSON.parse(String(s.calls[0]?.init.body))).not.toHaveProperty('systemInstruction');
    expect(out.usage).toMatchObject({ imageOutputTokens: 1120, images: 1 });
  });
});

describe('vertex keyless sign-in', () => {
  const ok = () =>
    json({ candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'ok' }] } }], usageMetadata: {} });
  const req = {
    model: 'gemini-3.1-pro-preview',
    system: 's',
    messages: [{ role: 'user' as const, content: 'hi' }],
    params: { maxOutputTokens: 16 },
    signal: AbortSignal.timeout(5000),
  };

  it('accepts the server identity, a key file, or application default credentials, and labels each without secrets', () => {
    expect(parseVertexCredential('{"type":"vm_service_account"}')).toEqual({ kind: 'vm', projectId: null });
    expect(vertexKeyLabel('{"type":"vm_service_account"}')).toBe('host');
    const adc = JSON.stringify({
      type: 'authorized_user',
      client_id: 'cid',
      client_secret: 'cs',
      refresh_token: 'rt',
      quota_project_id: 'p1',
    });
    expect(parseVertexCredential(adc)).toMatchObject({ kind: 'authorized_user', projectId: 'p1' });
    expect(vertexKeyLabel(adc)).toBe('user');
    // Application default credentials without a project cannot bill anything.
    expect(() =>
      parseVertexCredential(
        JSON.stringify({ type: 'authorized_user', client_id: 'a', client_secret: 'b', refresh_token: 'c' }),
      ),
    ).toThrow(/project/);
  });

  it('uses the VM identity from the fixed metadata address, and the VM project for billing', async () => {
    const s = stub([
      json({ access_token: 'ya29.vm', expires_in: 3599, token_type: 'Bearer' }),
      new Response('gcu-vm-project', { status: 200 }),
      ok(),
    ]);
    await vertexAdapter.generate({ apiKey: '{"type":"vm_service_account"}', baseUrl: null }, req);
    expect(s.calls[0]?.url).toBe(
      'http://169.254.169.254/computeMetadata/v1/instance/service-accounts/default/token?scopes=https%3A%2F%2Fwww.googleapis.com%2Fauth%2Fcloud-platform',
    );
    expect((s.calls[0]?.init.headers as Record<string, string>)['Metadata-Flavor']).toBe('Google');
    expect(s.calls[2]?.url).toContain('/projects/gcu-vm-project/locations/global/');
    expect((s.calls[2]?.init.headers as Record<string, string>).authorization).toBe('Bearer ya29.vm');
  });

  it('explains plainly when the server has no Google Cloud identity', async () => {
    stub([new Error('connect ECONNREFUSED 169.254.169.254:80')]);
    await expect(
      vertexAdapter.generate({ apiKey: '{"type":"vm_service_account"}', baseUrl: null }, req),
    ).rejects.toMatchObject({ kind: 'auth', message: expect.stringContaining('no Google Cloud identity') });
  });

  it('refreshes application default credentials at Google’s token endpoint only', async () => {
    const s = stub([json({ access_token: 'ya29.user', expires_in: 3600 }), ok()]);
    const adc = JSON.stringify({
      type: 'authorized_user',
      client_id: 'cid',
      client_secret: 'cs',
      refresh_token: 'rt',
      quota_project_id: 'p1',
    });
    await vertexAdapter.generate({ apiKey: adc, baseUrl: null }, req);
    expect(s.calls[0]?.url).toBe('https://oauth2.googleapis.com/token');
    expect(new URLSearchParams(String(s.calls[0]?.init.body)).get('grant_type')).toBe('refresh_token');
    expect(s.calls[1]?.url).toContain('/projects/p1/');
  });
});
