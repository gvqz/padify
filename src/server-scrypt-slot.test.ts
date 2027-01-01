/**
 * The scrypt slot — server/auth.ts.
 *
 * scrypt holds a 128 MiB working set at the current cost and the
 * deployment target budgets 256 MB for the whole account, so two
 * overlapping jobs (the row verify beside the timing dummy, or two
 * clients) peak at ~300 MB RSS — measured 2026-12-29 for ONE
 * existing-account sign-in before the slot existed. Every scrypt goes
 * through one queue here; the crypto call itself is replaced by a runner
 * so these pins are fast and deterministic.
 */
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ScryptBusyError,
  hashPassword,
  scryptQueueDepthForTests,
  setScryptRunnerForTests,
  verifyPasswordWithCost,
} from '../server/auth';

afterEach(() => {
  setScryptRunnerForTests(null);
});

/** A deterministic 64-byte "derived key" from (password, salt). */
function derive(password: string | Buffer, salt: string | Buffer): Buffer {
  const saltHex = Buffer.isBuffer(salt) ? salt.toString('hex') : String(salt);
  const digest = createHash('sha256').update(String(password)).update(saltHex).digest();
  return Buffer.concat([digest, digest]);
}

describe('the scrypt slot', () => {
  it('never runs two scrypt jobs at the same time', async () => {
    let running = 0;
    let peak = 0;
    setScryptRunnerForTests(async (password, salt) => {
      running += 1;
      peak = Math.max(peak, running);
      await new Promise((resolve) => setTimeout(resolve, 8));
      running -= 1;
      return derive(password, salt);
    });
    await Promise.all([hashPassword('a'), hashPassword('b'), hashPassword('c'), hashPassword('d')]);
    expect(peak).toBe(1);
    expect(scryptQueueDepthForTests()).toBe(0);
  });

  it('answers a row already at the current cost with exactly one scrypt — no parallel dummy', async () => {
    let calls = 0;
    setScryptRunnerForTests(async (password, salt) => {
      calls += 1;
      return derive(password, salt);
    });
    const stored = await hashPassword('correct horse');
    await verifyPasswordWithCost('x', null); // warms the cached dummy hash

    calls = 0;
    expect(await verifyPasswordWithCost('correct horse', stored)).toBe(true);
    expect(calls).toBe(1);
    expect(await verifyPasswordWithCost('wrong horse', stored)).toBe(false);
    expect(calls).toBe(2);
  });

  it('still pays the timing dummy for a LEGACY row — sequentially, after it', async () => {
    let order: string[] = [];
    setScryptRunnerForTests(async (password, salt) => {
      order.push(
        `${String(password)}|${Buffer.isBuffer(salt) ? salt.toString('hex') : String(salt)}`,
      );
      return derive(password, salt);
    });
    // A pre-versioning row: "scrypt$<saltHex>$<hashHex>" (node's default N).
    const salt = Buffer.from('000102030405060708090a0b0c0d0e0f', 'hex');
    const legacy = `scrypt$${salt.toString('hex')}$${derive('correct horse', salt).toString('hex')}`;
    await verifyPasswordWithCost('x', null); // warm the dummy

    order = [];
    expect(await verifyPasswordWithCost('correct horse', legacy)).toBe(true);
    // Two scrypts, both with the caller's password: the dummy's SALT
    // runs first (the equalizer), the legacy row's own salt after it.
    expect(order.length).toBe(2);
    expect(order[1]).toBe(`correct horse|${salt.toString('hex')}`);
    expect(order[0].startsWith('correct horse|')).toBe(true);
    expect(order[0]).not.toBe(order[1]);
  });

  it('refuses the job past the queue limit with ScryptBusyError instead of queueing it', async () => {
    const releases: Array<() => void> = [];
    setScryptRunnerForTests(
      () =>
        new Promise<Buffer>((resolve) => {
          releases.push(() => resolve(Buffer.alloc(64)));
        }),
    );
    const hanging = Array.from({ length: 8 }, (_, i) => hashPassword(`job-${i}`));
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(scryptQueueDepthForTests()).toBe(8);
    await expect(hashPassword('one-too-many')).rejects.toBeInstanceOf(ScryptBusyError);
    expect(scryptQueueDepthForTests()).toBe(8);

    // Drain: the slot runs one at a time, so release them one by one.
    for (let i = 0; i < 8; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 2));
      releases.shift()?.();
    }
    await Promise.all(hanging);
    expect(scryptQueueDepthForTests()).toBe(0);
  });
});
