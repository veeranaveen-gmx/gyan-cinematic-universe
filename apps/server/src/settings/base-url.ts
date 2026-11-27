import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { isLinkLocal, isMetadataHost } from '@gcu/core';
import type { Provider } from '@gcu/shared';
import { HttpProblem } from '../problems.js';

function reject(detail: string): never {
  throw new HttpProblem(422, 'invalid_base_url', 'This server address cannot be used', detail);
}

/**
 * Checks a provider base URL before the server will ever call it. Hosted providers must use https;
 * Ollama may use http (it is usually on the same machine or private network). Metadata endpoints are always refused,
 * including hostnames that resolve to them.
 */
export async function checkBaseUrl(
  provider: Provider,
  raw: string,
  resolve: (host: string) => Promise<string[]> = defaultResolve,
): Promise<string> {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    reject('Enter a full address such as https://api.example.com/v1');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') reject('Use an http or https address');
  if (url.protocol === 'http:' && provider !== 'ollama') reject('Hosted providers must use https');
  if (url.username || url.password) reject('Put credentials in the API key field, not in the address');
  if (url.search || url.hash) reject('Remove the query string or fragment from the address');

  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (isMetadataHost(host) || isLinkLocal(host)) reject('Cloud metadata addresses are not allowed');
  if (!isIP(host)) {
    let addresses: string[];
    try {
      addresses = await resolve(host);
    } catch {
      reject(`The host ${host} could not be found`);
    }
    if (addresses.some(isLinkLocal)) reject('Cloud metadata addresses are not allowed');
  }
  return url.toString().replace(/\/+$/, '');
}

async function defaultResolve(host: string): Promise<string[]> {
  const results = await lookup(host, { all: true, verbatim: true });
  return results.map((r) => r.address);
}

export { isLinkLocal };
