import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * server/index.ts is the one file the vitest suite cannot execute: its
 * boot sequence calls Bun.serve, and Node has no Bun. Its boot ORDER is
 * still a hard-won contract — the 2026-12-01 outage died exactly here:
 * a maintenance sweep ran UNGUARDED before the socket listened, one
 * thrown query ("no such table") killed the process before Bun.serve,
 * and the platform's start backoff kept the API dark for an hour while
 * every CI check stayed green. The fix wrapped the sweep (a sweep that
 * throws is logged and retried by the hourly pass) and ordered the boot
 * so only schema work precedes the socket. These assertions pin that
 * shape from the source, so a refactor cannot quietly un-guard the boot.
 */
// resolve from the run's working directory — vitest always starts at the
// repo root, and a URL-object path trips jsdom's URL implementation.
const source = readFileSync(resolve(process.cwd(), 'server/index.ts'), 'utf8');

const mustFind = (needle: string, what: string): number => {
  const at = source.indexOf(needle);
  expect(at, what).toBeGreaterThan(-1);
  return at;
};

describe('server boot order (pinned from source — index.ts cannot run under Node)', () => {
  it('the boot sweep is maintenance: guarded by try/catch, never between Bun.serve and the socket', () => {
    const sweep = mustFind('await sweepAll();', 'the boot sweep call disappeared from index.ts');

    const tryOpen = source.lastIndexOf('try {', sweep);
    expect(
      tryOpen,
      'the boot sweep must sit inside a try block — a sweep that throws is logged and retried hourly, never fatal',
    ).toBeGreaterThan(-1);
    expect(sweep - tryOpen, 'the try wrapping the boot sweep no longer hugs the call').toBeLessThan(
      160,
    );

    const catchClose = source.indexOf('} catch', sweep);
    expect(
      catchClose,
      'the boot sweep must carry its catch (log + hourly retry) immediately after the call',
    ).toBeGreaterThan(-1);
    expect(catchClose - sweep, 'the catch moved too far from the boot sweep call').toBeLessThan(
      160,
    );

    // 'Bun.serve({' — with the brace — because the guard's own comment
    // above the wrap mentions Bun.serve in prose; the needle must hit
    // the call, not the mention.
    const serve = mustFind('Bun.serve({', 'the Bun.serve call disappeared from index.ts');
    // The catch CLOSES before the socket opens: everything the boot does
    // beyond schema work happens after Bun.serve can already answer.
    expect(
      catchClose,
      'the guarded sweep must close BEFORE Bun.serve — nothing but schema work may precede the socket',
    ).toBeLessThan(serve);
  });

  it('the hourly sweep pass carries its own .catch, so a timer tick can never kill the serving process', () => {
    const sweeper = mustFind(
      'setInterval(() => {',
      'the periodic sweeper disappeared from index.ts',
    );
    const window = source.slice(sweeper, sweeper + 400);
    expect(
      window,
      'the hourly sweep timer must swallow its own errors (.catch) — an unguarded tick kills the API mid-serving',
    ).toMatch(/\.catch\(/);
  });

  it('a prefixed deployment with no trusted proxy warns about the one global anonymous bucket', () => {
    // PATH_PREFIX says "a proxy fronts this API"; TRUST_PROXY_HOPS=0 says
    // "but no X-Forwarded-For is trusted". In that shape every anonymous
    // caller shares the single 'local' rate bucket, and one client can
    // 429 signin/pairing/shares/music for everyone — an availability
    // trap the boot must name, so the operator can see it and set the
    // trust level the front proxy actually warrants.
    const nudge = mustFind(
      'if (PATH_PREFIX && trustProxyHops <= 0)',
      'the anonymous-bucket boot warning disappeared from index.ts',
    );
    const window = source.slice(nudge, nudge + 600);
    expect(window, 'the warning must point the operator at TRUST_PROXY_HOPS').toContain(
      'TRUST_PROXY_HOPS',
    );
    expect(window, 'the warning must point at the setup doc').toContain('CLOUD_SETUP.md');
  });
});
