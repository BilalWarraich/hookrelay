import { BlockList, isIP } from 'node:net';
import dns from 'node:dns';

/**
 * Server-side request forgery guard. A webhook service makes HTTP requests to
 * URLs its customers choose, so without this anyone could point an endpoint at
 * http://169.254.169.254/ (cloud metadata) or at internal services.
 *
 * Checking the URL when the endpoint is created is not enough: DNS can change
 * between the check and the request ("DNS rebinding"). So the check also runs
 * inside the socket's DNS lookup, on the exact address the connection uses.
 */
const blocked = new BlockList();
// IPv4
blocked.addSubnet('0.0.0.0', 8, 'ipv4');
blocked.addSubnet('10.0.0.0', 8, 'ipv4');
blocked.addSubnet('100.64.0.0', 10, 'ipv4'); // carrier-grade NAT
blocked.addSubnet('127.0.0.0', 8, 'ipv4');
blocked.addSubnet('169.254.0.0', 16, 'ipv4'); // link-local, cloud metadata
blocked.addSubnet('172.16.0.0', 12, 'ipv4');
blocked.addSubnet('192.0.0.0', 24, 'ipv4');
blocked.addSubnet('192.168.0.0', 16, 'ipv4');
blocked.addSubnet('198.18.0.0', 15, 'ipv4'); // benchmarking
blocked.addSubnet('224.0.0.0', 4, 'ipv4'); // multicast
blocked.addSubnet('240.0.0.0', 4, 'ipv4'); // reserved + broadcast
// IPv6
blocked.addAddress('::', 'ipv6');
blocked.addAddress('::1', 'ipv6');
blocked.addSubnet('fc00::', 7, 'ipv6'); // unique local
blocked.addSubnet('fe80::', 10, 'ipv6'); // link-local
blocked.addSubnet('ff00::', 8, 'ipv6'); // multicast
blocked.addSubnet('64:ff9b::', 96, 'ipv6'); // NAT64 can map to private v4

export function isBlockedAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 0) return true; // not an IP at all: refuse rather than guess
  if (family === 6) {
    // IPv4-mapped IPv6 (::ffff:10.0.0.1) must be judged as the IPv4 address.
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
    if (mapped?.[1]) return blocked.check(mapped[1], 'ipv4');
    return blocked.check(address, 'ipv6');
  }
  return blocked.check(address, 'ipv4');
}

export class UrlPolicyError extends Error {}

export interface UrlPolicy {
  allowPrivate: boolean;
  allowInsecure: boolean;
}

/** Static checks done when an endpoint is created or updated. */
export function assertAllowedUrl(raw: string, policy: UrlPolicy): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new UrlPolicyError('not a valid URL');
  }
  if (url.protocol !== 'https:' && !(policy.allowInsecure && url.protocol === 'http:')) {
    throw new UrlPolicyError('endpoint URL must use https');
  }
  if (url.username || url.password) throw new UrlPolicyError('credentials in the URL are not allowed');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (!policy.allowPrivate) {
    if (isIP(host) && isBlockedAddress(host)) throw new UrlPolicyError('endpoint resolves to a private address');
    if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.internal')) {
      throw new UrlPolicyError('endpoint host is not public');
    }
  }
  return url;
}

type LookupCallback = (err: NodeJS.ErrnoException | null, address: string | dns.LookupAddress[], family?: number) => void;

/**
 * A drop-in for net.connect's `lookup` option that refuses private addresses.
 * Node skips `lookup` for IP-literal hosts, so callers must also check those
 * (assertAllowedUrl does).
 */
export function guardedLookup(allowPrivate: boolean) {
  return (hostname: string, options: dns.LookupOptions, callback: LookupCallback): void => {
    dns.lookup(hostname, { ...options, all: true }, (err, addresses) => {
      if (err) return callback(err, '');
      const list = addresses as dns.LookupAddress[];
      if (!allowPrivate) {
        const bad = list.find((a) => isBlockedAddress(a.address));
        if (bad) {
          const e: NodeJS.ErrnoException = new Error(`refusing to connect to private address ${bad.address}`);
          e.code = 'ESSRF';
          return callback(e, '');
        }
      }
      if (options.all) return callback(null, list);
      const first = list[0];
      if (!first) return callback(Object.assign(new Error('no addresses'), { code: 'ENOTFOUND' }), '');
      callback(null, first.address, first.family);
    });
  };
}
