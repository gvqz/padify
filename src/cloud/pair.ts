/**
 * Padify cloud — device pairing helpers ("Link another device").
 *
 * The wire calls and the small pure helpers the panel needs to present a
 * pairing: the code's display grouping, the QR payload URL, and the hash
 * prefill a scanned QR lands with. The SESSION side of a claim lives in
 * sync.ts (pairSignIn — the claim must own the session store, the
 * account-switch guard and the first sync cycle, exactly like sign-in),
 * and the DOM lives in cloud/ui.ts.
 */

import { api } from './api';

export interface OfferedPairing {
  /** Six digits, as the server drew them (display adds the grouping). */
  code: string;
  /** Epoch ms — the moment the code dies. */
  expiresAt: number;
}

export interface PairingStatus {
  /** True while the code exists, belongs to this account, is unexpired
   *  and (as far as the server knows) unclaimed... claimed rides
   *  separately so the poll can distinguish "still waiting" from
   *  "the other device linked". */
  valid: boolean;
  claimed: boolean;
  expiresAt?: number;
}

/** Offers a fresh pairing code for the signed-in account. */
export function createPairing(): Promise<OfferedPairing> {
  return api<{ code: string; expires_at: number }>('/api/auth/pair', {
    method: 'POST',
  }).then((data) => ({ code: String(data.code), expiresAt: Number(data.expires_at) }));
}

/** Polls a code's state — the offering device's panel flips on `claimed`. */
export function pairingStatus(code: string): Promise<PairingStatus> {
  return api<{ valid: boolean; claimed: boolean; expires_at?: number }>('/api/auth/pair/status', {
    method: 'POST',
    body: { code },
  }).then((data) => ({
    valid: Boolean(data.valid),
    claimed: Boolean(data.claimed),
    expiresAt: data.expires_at === undefined ? undefined : Number(data.expires_at),
  }));
}

/** "384512" → "384 512" — the grouping the panel and the QR card show. */
export function formatPairingCode(code: string): string {
  return code.length === 6 ? `${code.slice(0, 3)} ${code.slice(3)}` : code;
}

/**
 * The QR payload: this app's URL plus the code in the FRAGMENT. The hash
 * never reaches a server, survives the SPA's no-path-rewrites hosting,
 * and — decisively for a URL a phone camera will open — keeps the code
 * out of any request line a proxy or log might keep. `path` defaults to
 * the current location so the QR points at the exact install the user is
 * looking at.
 */
export function pairingUrl(code: string, path?: string): string {
  const base = path ?? `${location.origin}${location.pathname}`;
  return `${base}#pair=${code}`;
}

/**
 * Reads the `#pair=` prefill a scanned QR carries and STRIPS it from the
 * address bar — a stale code must not re-open the claim view on the next
 * reload. History.replaceState, not a reload: the code was never server
 * state.
 */
export function readPairingParam(hash: string = location.hash): string | null {
  const match = /^#pair=(\d{6})$/.exec(hash);
  if (!match) {
    return null;
  }
  try {
    const stripped = `${location.pathname}${location.search}`;
    history.replaceState(null, '', stripped);
  } catch {
    /* sandboxed history — the hash lingers; harmless */
  }
  return match[1] ?? null;
}
