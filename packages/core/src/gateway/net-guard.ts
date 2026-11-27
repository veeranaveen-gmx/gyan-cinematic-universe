import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { GatewayError } from './errors.js';

/** Hosts of the providers' own APIs; calls to them skip the lookup below. */
const PROVIDER_HOSTS = new Set(['api.openai.com', 'api.anthropic.com', 'generativelanguage.googleapis.com']);
const METADATA_HOSTS = new Set(['metadata.google.internal', 'metadata', 'instance-data', 'metadata.azure.internal']);

/** An IPv4-mapped IPv6 address in either form (`::ffff:169.254.1.1` or `::ffff:a9fe:101`) as dotted IPv4. */
function mappedIPv4(address: string): string | null {
  const a = address.toLowerCase();
  const dotted = /^(?:0{0,4}:){0,5}:?ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(a);
  if (dotted) return dotted[1]!;
  const hex = /^(?:0{0,4}:){0,5}:?ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(a);
  if (!hex) return null;
  const hi = parseInt(hex[1]!, 16);
  const lo = parseInt(hex[2]!, 16);
  return `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
}

/** Link-local addresses hold cloud metadata services (169.254.169.254, fd00:ec2::254), which hand out credentials. */
export function isLinkLocal(address: string): boolean {
  const host = address.replace(/^\[|\]$/g, '');
  const v = isIP(host);
  if (v === 4) return host.startsWith('169.254.');
  if (v === 6) {
    const mapped = mappedIPv4(host);
    if (mapped) return isLinkLocal(mapped);
    const a = host.toLowerCase();
    return /^fe[89ab]/.test(a) || a === 'fd00:ec2::254';
  }
  return false;
}

export function isMetadataHost(host: string): boolean {
  return METADATA_HOSTS.has(host.toLowerCase());
}

/**
 * Refuses calls to cloud metadata addresses, re-resolving the host on every call so a name that changes what it
 * points at after it was saved (DNS rebinding) is still caught.
 */
export async function assertSafeUrl(
  url: string,
  resolve: (host: string) => Promise<string[]> = defaultResolve,
): Promise<void> {
  const host = new URL(url).hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (PROVIDER_HOSTS.has(host)) return;
  let addresses = [host];
  if (!isIP(host)) {
    if (isMetadataHost(host)) addresses = ['169.254.169.254'];
    else {
      try {
        addresses = await resolve(host);
      } catch {
        throw new GatewayError('network', `could not resolve ${host}`);
      }
    }
  }
  if (addresses.some(isLinkLocal))
    throw new GatewayError('permission', 'calls to cloud metadata addresses are not allowed');
}

async function defaultResolve(host: string): Promise<string[]> {
  return (await lookup(host, { all: true, verbatim: true })).map((r) => r.address);
}

/** `fetch` with the address check above; used for every outbound provider call. */
export const guardedFetch: typeof fetch = async (input, init) => {
  const url = input instanceof Request ? input.url : String(input);
  await assertSafeUrl(url);
  return fetch(input, init);
};
