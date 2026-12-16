/**
 * The music stream proxy's SSRF guard — the URL shape checks that decide
 * which upstreams the /api/music/stream proxy will fetch.
 *
 * The audit that motivated these cases proved the pre-hardening guard
 * passed IPv4-mapped IPv6 loopback ([::ffff:127.0.0.1] — WHATWG parsing
 * hands back ::ffff:7f00:1) straight through to fetch, which then
 * CONNECTED to the loopback service; only the TLS name check of the PoC's
 * self-signed cert stopped the marker from streaming back. These tests
 * pin the closed door: every mapped/compatible/NAT64/special IPv6
 * spelling, every private IPv4 range, and the DNS-name path through
 * assertPublicHttpsHost (a public-looking name that RESOLVES to a
 * private address is the metadata-service shape).
 */
import { describe, expect, it } from 'vitest';
import {
  assertPublicHttpsHost,
  isSafePublicHttpsUrlForTests as isSafePublicHttpsUrl,
  type HostLookup,
} from '../server/music';

describe('isSafePublicHttpsUrl — IPv4 literals', () => {
  it.each(['https://8.8.8.8/', 'https://1.1.1.1/', 'https://93.184.216.34/'])(
    'accepts public %s',
    (url) => {
      expect(isSafePublicHttpsUrl(url)).toBe(true);
    },
  );

  it.each(
    [
      ['loopback', 'https://127.0.0.1/'],
      ['loopback high octet', 'https://127.255.255.254/'],
      ['this-network', 'https://0.0.0.0/'],
      ['private 10/8', 'https://10.1.2.3/'],
      ['private 172.16/12 low edge', 'https://172.16.0.1/'],
      ['private 172.16/12 high edge', 'https://172.31.255.255/'],
      ['just outside 172.16/12 (public)', undefined], // placeholder replaced below
      ['private 192.168/16', 'https://192.168.1.1/'],
      ['link-local incl. cloud metadata', 'https://169.254.169.254/'],
      ['CGNAT 100.64/10', 'https://100.64.0.1/'],
      ['benchmarking 198.18/15', 'https://198.18.0.1/'],
      ['multicast', 'https://224.0.0.1/'],
      ['reserved', 'https://240.0.0.1/'],
      ['hex shorthand loopback (normalized)', 'https://0x7f.0.0.1/'],
      ['decimal loopback (normalized)', 'https://2130706433/'],
    ].filter(([, url]) => url !== undefined),
  )('rejects %s %s', (_name, url) => {
    expect(isSafePublicHttpsUrl(url as string)).toBe(false);
  });

  it('accepts 172.32.0.1 (just outside the private range)', () => {
    expect(isSafePublicHttpsUrl('https://172.32.0.1/')).toBe(true);
  });
});

describe('isSafePublicHttpsUrl — IPv6 literals (the audit finding)', () => {
  it('rejects the IPv4-mapped loopback that reached loopback services pre-fix', () => {
    // Both spellings normalize to ::ffff:7f00:1 inside the parser.
    expect(isSafePublicHttpsUrl('https://[::ffff:127.0.0.1]/')).toBe(false);
    expect(isSafePublicHttpsUrl('https://[::ffff:7f00:1]/')).toBe(false);
  });

  it('rejects an IPv4-mapped PRIVATE address (10.0.0.1)', () => {
    expect(isSafePublicHttpsUrl('https://[::ffff:10.0.0.1]/')).toBe(false);
  });

  it('rejects an IPv4-mapped link-local metadata address', () => {
    expect(isSafePublicHttpsUrl('https://[::ffff:169.254.169.254]/')).toBe(false);
  });

  it('accepts an IPv4-mapped PUBLIC address', () => {
    // The mapped form is not banned wholesale — the embedded v4 decides.
    expect(isSafePublicHttpsUrl('https://[::ffff:8.8.8.8]/')).toBe(true);
  });

  it.each([
    ['unspecified ::', 'https://[::]/'],
    ['loopback ::1', 'https://[::1]/'],
    ['IPv4-compatible ::7f00:1', 'https://[::7f00:1]/'],
    ['NAT64 well-known 64:ff9b::/96', 'https://[64:ff9b::8.8.8.8]/'],
    ['discard-only 100::', 'https://[100::]/'],
    ['documentation 2001:db8::', 'https://[2001:db8::1]/'],
    ['ULA fd12::1', 'https://[fd12::1]/'],
    ['ULA fc00::1', 'https://[fc00::1]/'],
    ['link-local fe80::1', 'https://[fe80::1]/'],
    ['link-local fe90:: (inside /10)', 'https://[fe90::1]/'],
    ['multicast ff02::1', 'https://[ff02::1]/'],
  ])('rejects %s', (_name, url) => {
    expect(isSafePublicHttpsUrl(url)).toBe(false);
  });

  it('accepts a global unicast IPv6 address', () => {
    expect(isSafePublicHttpsUrl('https://[2606:4700::6810:85e5]/')).toBe(true);
  });

  it('rejects malformed IPv6 shapes instead of guessing', () => {
    expect(isSafePublicHttpsUrl('https://[fe80::1::2]/')).toBe(false);
    expect(isSafePublicHttpsUrl('https://[1:2:3:4:5:6:7:8:9]/')).toBe(false);
    expect(isSafePublicHttpsUrl('https://[not-an-address]/')).toBe(false);
  });
});

describe('isSafePublicHttpsUrl — scheme and host names', () => {
  it('rejects non-https schemes', () => {
    expect(isSafePublicHttpsUrl('http://example.com/')).toBe(false);
    expect(isSafePublicHttpsUrl('ftp://example.com/')).toBe(false);
    expect(isSafePublicHttpsUrl('file:///etc/passwd')).toBe(false);
  });

  it('rejects localhost names', () => {
    expect(isSafePublicHttpsUrl('https://localhost/')).toBe(false);
    expect(isSafePublicHttpsUrl('https://api.localhost/')).toBe(false);
    expect(isSafePublicHttpsUrl('https://foo.local/')).toBe(false);
  });

  it('accepts ordinary public host names (literal check passes; the DNS answer is the egress guard’s call)', () => {
    expect(isSafePublicHttpsUrl('https://example.com/')).toBe(true);
  });
});

describe('assertPublicHttpsHost — the DNS egress gate', () => {
  const lookupOf =
    (addresses: string[]): HostLookup =>
    async () =>
      addresses.map((address) => ({ address }));

  it('rejects a name that resolves to loopback (metadata-service shape)', async () => {
    expect(
      await assertPublicHttpsHost(
        'https://metadata.google.internal/',
        lookupOf(['169.254.169.254']),
      ),
    ).toBe(false);
    expect(
      await assertPublicHttpsHost('https://localhost.evil.test/', lookupOf(['127.0.0.1'])),
    ).toBe(false);
  });

  it('rejects when ANY answered address is private (dual A records)', async () => {
    expect(
      await assertPublicHttpsHost('https://evil.test/', lookupOf(['8.8.8.8', '10.0.0.5'])),
    ).toBe(false);
  });

  it('rejects a private IPv6 resolution', async () => {
    expect(await assertPublicHttpsHost('https://evil.test/', lookupOf(['fd12::1']))).toBe(false);
  });

  it('accepts a name resolving to public addresses only', async () => {
    expect(
      await assertPublicHttpsHost(
        'https://cdn.example.test/',
        lookupOf(['93.184.216.34', '2606:4700::6810:85e5']),
      ),
    ).toBe(true);
  });

  it('rejects a name that does not resolve', async () => {
    const failing: HostLookup = async () => {
      throw new Error('ENOTFOUND');
    };
    expect(await assertPublicHttpsHost('https://nope.test/', failing)).toBe(false);
  });

  it('answers for literals from the synchronous guard (no DNS call)', async () => {
    let called = false;
    const counting: HostLookup = async () => {
      called = true;
      return [{ address: '1.1.1.1' }];
    };
    expect(await assertPublicHttpsHost('https://8.8.8.8/', counting)).toBe(true);
    expect(await assertPublicHttpsHost('https://127.0.0.1/', counting)).toBe(false);
    expect(called).toBe(false);
  });
});
