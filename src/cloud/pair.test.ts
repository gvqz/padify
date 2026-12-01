import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./api', () => ({
  ApiError: class ApiError extends Error {
    constructor(
      readonly statusCode: number,
      message: string,
    ) {
      super(message);
    }
  },
  apiRaw: vi.fn(),
  api: vi.fn(),
}));

import { api, ApiError } from './api';
import { formatPairingCode, pairingStatus, pairingUrl, readPairingParam } from './pair';

// The pairing wire helpers. The heavy flows (offer pane clocks, the claim's
// session plumbing) live in cloud/ui.ts and sync.ts and are exercised by
// e2e; these tests pin the small pure surface everything else leans on:
// the display grouping, the QR payload URL, the hash prefill read, and the
// status call's response shape.

const apiMock = vi.mocked(api);

beforeEach(() => {
  apiMock.mockReset();
});

describe('formatPairingCode', () => {
  it('groups six digits the way the offer pane shows them', () => {
    expect(formatPairingCode('384512')).toBe('384 512');
    expect(formatPairingCode('000000')).toBe('000 000');
  });

  it('leaves anything else alone', () => {
    expect(formatPairingCode('')).toBe('');
    expect(formatPairingCode('384')).toBe('384');
  });
});

describe('pairingUrl', () => {
  it('carries the code in the fragment, on the current install', () => {
    const url = pairingUrl('384512');
    expect(url).toMatch(/#pair=384512$/);
    expect(url.startsWith(location.origin)).toBe(true);
  });

  it('honors an explicit base (the tests\u2019 escape from jsdom\u2019s origin)', () => {
    expect(pairingUrl('123456', 'https://padify.example/app/')).toBe(
      'https://padify.example/app/#pair=123456',
    );
  });
});

describe('readPairingParam', () => {
  it('reads a #pair= code and strips the hash from the address', () => {
    history.replaceState(null, '', '/notes#pair=384512');
    expect(readPairingParam()).toBe('384512');
    // The strip: a reload must not resurrect a stale code form.
    expect(location.hash).toBe('');
  });

  it('answers null for any other hash and leaves the address alone', () => {
    history.replaceState(null, '', '/notes#tab=3');
    expect(readPairingParam()).toBeNull();
    expect(location.hash).toBe('#tab=3');
  });
});

describe('pairingStatus', () => {
  it('maps the wire fields to the status shape', async () => {
    apiMock.mockResolvedValueOnce({ valid: true, claimed: false, expires_at: 123 });
    await expect(pairingStatus('384512')).resolves.toEqual({
      valid: true,
      claimed: false,
      expiresAt: 123,
    });
    expect(apiMock).toHaveBeenCalledWith('/api/auth/pair/status', {
      method: 'POST',
      body: { code: '384512' },
    });
  });

  it('tolerates a response without the optional expiry', async () => {
    apiMock.mockResolvedValueOnce({ valid: false, claimed: false });
    await expect(pairingStatus('384512')).resolves.toEqual({
      valid: false,
      claimed: false,
      expiresAt: undefined,
    });
  });

  it('lets ApiErrors travel — the pane decides what to show', async () => {
    apiMock.mockRejectedValueOnce(new ApiError(429, 'Too many requests.'));
    await expect(pairingStatus('384512')).rejects.toMatchObject({ statusCode: 429 });
  });
});
