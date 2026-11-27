import { describe, expect, it } from 'vitest';
import { checkBaseUrl, isLinkLocal } from './base-url.js';

const resolveTo =
  (...addresses: string[]) =>
  () =>
    Promise.resolve(addresses);

describe('checkBaseUrl', () => {
  it('accepts https for hosted providers and http for Ollama', async () => {
    expect(await checkBaseUrl('openai', 'https://llm-proxy.example.com/v1/', resolveTo('10.0.0.5'))).toBe(
      'https://llm-proxy.example.com/v1',
    );
    expect(await checkBaseUrl('ollama', 'http://127.0.0.1:11434', resolveTo())).toBe('http://127.0.0.1:11434');
  });

  it('refuses plain http for hosted providers', async () => {
    await expect(checkBaseUrl('anthropic', 'http://proxy.example.com', resolveTo('10.0.0.5'))).rejects.toMatchObject({
      body: { code: 'invalid_base_url' },
    });
  });

  it('refuses cloud metadata addresses, directly or through DNS', async () => {
    for (const url of ['http://169.254.169.254/latest', 'http://metadata.google.internal', 'http://[fd00:ec2::254]']) {
      await expect(checkBaseUrl('ollama', url, resolveTo())).rejects.toMatchObject({
        body: { code: 'invalid_base_url' },
      });
    }
    await expect(
      checkBaseUrl('ollama', 'http://sneaky.example.com', resolveTo('169.254.169.254')),
    ).rejects.toMatchObject({
      body: { code: 'invalid_base_url' },
    });
  });

  it('refuses credentials and query strings in the address', async () => {
    await expect(checkBaseUrl('ollama', 'http://user:pw@gpu:11434', resolveTo('10.0.0.9'))).rejects.toBeTruthy();
    await expect(checkBaseUrl('ollama', 'http://gpu:11434/?x=1', resolveTo('10.0.0.9'))).rejects.toBeTruthy();
  });

  it('knows link-local ranges', () => {
    expect(isLinkLocal('169.254.10.1')).toBe(true);
    expect(isLinkLocal('fe80::1')).toBe(true);
    expect(isLinkLocal('::ffff:169.254.169.254')).toBe(true);
    expect(isLinkLocal('10.0.0.1')).toBe(false);
  });
});
