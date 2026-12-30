/**
 * The two-device simulation: the devices, the server, the word ledger the
 * invariants read, the convergence probe and the seeded scenario generator.
 *
 * THE INVARIANTS (checked after every step by a scenario):
 *  • NO LOST WORDS — every text a device typed into a note (its latest
 *    contribution per note and kind) is on the device that typed it in the
 *    live note, the trash or a parked conflict record, and on the OTHER
 *    device either the same or explained by a conflict record somewhere.
 *  • CONVERGENCE — after converge() both devices hold the same live ids in
 *    the same order with identical content and names, and the same trash.
 *  • NO SPURIOUS CONFLICTS — scenarios declare they expect none; any parked
 *    record is then a failure.
 *  • NO ZOMBIES — deletedAndConverged / restoredAndConverged probes.
 *  • MONOTONE — a device never lands a row older than its own last landed
 *    row for that id.
 */

import { Rng } from './prng';
import { FakeNotesServer, type SentRow } from './fake-server';
import { SimDevice, type Side } from './device';

export interface Contribution {
  readonly device: Side;
  readonly noteId: string;
  readonly kind: 'content' | 'name';
  readonly text: string;
  released: boolean;
}

export interface Violation {
  readonly invariant: string;
  readonly message: string;
}

const START = 1_700_000_000_000;

export class SyncSim {
  readonly server: FakeNotesServer;
  readonly rng: Rng;
  readonly A: SimDevice;
  readonly B: SimDevice;
  readonly contributions: Contribution[] = [];
  /** The steps taken, in the DSL's spelling — a failing run's repro. */
  readonly trace: string[] = [];
  private tokenSerial = 0;

  private constructor(seed: number, server: FakeNotesServer) {
    this.server = server;
    this.rng = new Rng(seed);
    this.A = new SimDevice('A', server, START, () => this.rng.next());
    this.B = new SimDevice('B', server, START, () => this.rng.next());
  }

  static async create(seed: number, options: { bootB?: boolean } = {}): Promise<SyncSim> {
    const server = await FakeNotesServer.create();
    const sim = new SyncSim(seed, server);
    await sim.A.boot();
    // A late joiner boots over an account that already holds notes
    // (bootB: false) — the scenario boots it when the story gets there.
    if (options.bootB !== false) {
      await sim.B.boot();
    }
    return sim;
  }

  device(side: Side): SimDevice {
    return side === 'A' ? this.A : this.B;
  }

  other(side: Side): SimDevice {
    return side === 'A' ? this.B : this.A;
  }

  /** A unique word the invariants can look for afterwards. */
  word(): string {
    this.tokenSerial += 1;
    return `w${this.tokenSerial}`;
  }

  note(step: string): string {
    this.trace.push(step);
    return step;
  }

  /** Records that `device` typed `text` into `noteId` (superseding its
   *  earlier contribution of that kind — a later edit is the user's own
   *  replacement, not a loss). */
  contribute(device: Side, noteId: string, kind: Contribution['kind'], text: string): void {
    if (text === '') {
      return;
    }
    for (const entry of this.contributions) {
      if (
        !entry.released &&
        entry.device === device &&
        entry.noteId === noteId &&
        entry.kind === kind
      ) {
        entry.released = true;
      }
    }
    this.contributions.push({ device, noteId, kind, text, released: false });
  }

  /** The user let the words go on purpose (purge, "keep theirs"). */
  release(noteId: string, device?: Side): void {
    for (const entry of this.contributions) {
      if (entry.noteId === noteId && (device === undefined || entry.device === device)) {
        entry.released = true;
      }
    }
  }

  /**
   * Syncs the two devices in turn until both ledgers are clean AND a whole
   * round shipped nothing — the "everything settled" state convergence is
   * asserted in. Answers false when it never settles.
   */
  async converge(maxRounds = 8): Promise<boolean> {
    const puts = (): number =>
      this.server.events.filter((event) => event.kind === 'put' && event.rows.length > 0).length;
    for (let round = 0; round < maxRounds; round += 1) {
      const before = puts();
      await this.A.sync();
      await this.B.sync();
      const quiet = puts() === before;
      if (quiet && this.A.dirtyIds().length === 0 && this.B.dirtyIds().length === 0) {
        return true;
      }
    }
    return false;
  }

  // ---- the invariants -------------------------------------------------------

  private static holds(
    device: SimDevice,
    entry: Pick<Contribution, 'noteId' | 'kind' | 'text'>,
  ): boolean {
    const text = entry.text;
    if (entry.kind === 'content' && device.editorHolds(text)) return true;
    if (entry.kind === 'content') {
      if (device.live().some((note) => note.id === entry.noteId && note.content.includes(text)))
        return true;
      if (device.trash().some((grave) => grave.id === entry.noteId && grave.content.includes(text)))
        return true;
      const record = device.conflicts().get(entry.noteId);
      return (
        !!record && (record.mine.content.includes(text) || record.theirs.content.includes(text))
      );
    }
    if (device.live().some((note) => note.id === entry.noteId && note.name === text)) return true;
    if (device.trash().some((grave) => grave.id === entry.noteId && grave.name === text))
      return true;
    const record = device.conflicts().get(entry.noteId);
    return !!record && (record.mine.name === text || record.theirs.name === text);
  }

  private parked(noteId: string): boolean {
    return this.A.conflicts().has(noteId) || this.B.conflicts().has(noteId);
  }

  /**
   * Every unreleased contribution is somewhere on the device that typed
   * it (live, trash or a parked record) — checked after every step. The
   * cross-device half (`reached`) is only honest once the devices have
   * synced: then the words are on the other device too, or a conflict
   * record somewhere explains why they are not.
   */
  checkNoLostWords(options: { reached?: boolean } = {}): Violation[] {
    const out: Violation[] = [];
    for (const entry of this.contributions) {
      if (entry.released) continue;
      const typer = this.device(entry.device);
      const other = this.other(entry.device);
      if (!SyncSim.holds(typer, entry)) {
        out.push({
          invariant: 'NO LOST WORDS',
          message: `${entry.device} typed "${entry.text}" (${entry.kind}) into ${entry.noteId}; it is nowhere on ${entry.device} — live, trash or conflict record`,
        });
        continue;
      }
      if (!options.reached) continue;
      if (!SyncSim.holds(other, entry) && !this.parked(entry.noteId)) {
        out.push({
          invariant: 'NO LOST WORDS',
          message: `${entry.device} typed "${entry.text}" (${entry.kind}) into ${entry.noteId}; it never reached ${other.label} and nothing is parked for review`,
        });
      }
    }
    return out;
  }

  /** Same live set, order, content and names; same trash. Call after converge. */
  checkConvergence(): Violation[] {
    const out: Violation[] = [];
    const a = this.A.live();
    const b = this.B.live();
    const idsA = a.map((note) => note.id).join(',');
    const idsB = b.map((note) => note.id).join(',');
    if (idsA !== idsB) {
      out.push({
        invariant: 'CONVERGENCE',
        message: `live ids differ — A: [${idsA}] B: [${idsB}]`,
      });
    }
    for (const note of a) {
      const twin = b.find((candidate) => candidate.id === note.id);
      if (!twin) continue;
      if (twin.content !== note.content) {
        out.push({
          invariant: 'CONVERGENCE',
          message: `${note.id} content differs — A: ${JSON.stringify(note.content)} B: ${JSON.stringify(twin.content)}`,
        });
      }
      if (twin.name !== note.name) {
        out.push({
          invariant: 'CONVERGENCE',
          message: `${note.id} name differs — A: ${JSON.stringify(note.name)} B: ${JSON.stringify(twin.name)}`,
        });
      }
    }
    const trashA = this.A.trash()
      .map((grave) => `${grave.id}:${grave.content}`)
      .join('|');
    const trashB = this.B.trash()
      .map((grave) => `${grave.id}:${grave.content}`)
      .join('|');
    if (trashA !== trashB) {
      out.push({
        invariant: 'CONVERGENCE',
        message: `trash differs — A: ${trashA} | B: ${trashB}`,
      });
    }
    return out;
  }

  checkNoConflicts(): Violation[] {
    const out: Violation[] = [];
    for (const device of [this.A, this.B]) {
      for (const id of device.conflicts().keys()) {
        out.push({
          invariant: 'NO SPURIOUS CONFLICTS',
          message: `${device.label} parked a conflict on ${id}: ${JSON.stringify(device.conflicts().get(id))}`,
        });
      }
    }
    return out;
  }

  /** These ids are live on both devices (the blank-note blink probe). */
  checkLive(ids: readonly string[]): Violation[] {
    const out: Violation[] = [];
    for (const id of ids) {
      for (const device of [this.A, this.B]) {
        if (!device.live().some((note) => note.id === id)) {
          out.push({
            invariant: 'NO ZOMBIES / NO DROPPED NOTES',
            message: `${id} is not live on ${device.label} (live: ${device
              .live()
              .map((note) => note.id)
              .join(', ')})`,
          });
        }
      }
    }
    return out;
  }

  /** A note deleted on one device: not live anywhere, in trash everywhere. */
  checkDeletedEverywhere(id: string): Violation[] {
    const out: Violation[] = [];
    for (const device of [this.A, this.B]) {
      if (device.live().some((note) => note.id === id)) {
        out.push({ invariant: 'NO ZOMBIES', message: `${id} is live again on ${device.label}` });
      }
      if (!device.trash().some((grave) => grave.id === id)) {
        out.push({ invariant: 'NO ZOMBIES', message: `${id} is not in ${device.label}'s trash` });
      }
    }
    return out;
  }

  /**
   * No device ever lands an OLDER, DIFFERENT row than its own last landed
   * row for that id — the regression that matters. An older stamp over
   * identical bytes is a re-stamp the server accepts inside its receive-skew
   * budget (server/notes.ts RECEIVE_SKEW_MS) and changes nothing anyone can
   * read, so it is not counted.
   */
  checkMonotone(): Violation[] {
    const out: Violation[] = [];
    for (const side of ['A', 'B'] as const) {
      const last = new Map<string, SentRow>();
      for (const put of this.server.putsOf(side)) {
        for (const row of put.landed) {
          const previous = last.get(row.id);
          const sameBytes =
            previous !== undefined &&
            previous.content === row.content &&
            previous.name === row.name &&
            previous.deleted === row.deleted;
          if (previous !== undefined && row.updated_at < previous.updated_at && !sameBytes) {
            out.push({
              invariant: 'MONOTONE',
              message: `${side} landed ${row.id} at ${row.updated_at} after ${previous.updated_at}`,
            });
          }
          last.set(row.id, row);
        }
      }
    }
    return out;
  }

  /** The whole battery, for a step boundary. */
  checkAll(
    options: { converge?: boolean; noConflicts?: boolean; typing?: boolean } = {},
  ): Violation[] {
    // Keystrokes still in the editor DOM are not in the model yet — the
    // next cycle captures them; nothing can be judged until then.
    const words = options.typing ? [] : this.checkNoLostWords({ reached: options.converge });
    const out = [...words, ...this.checkMonotone()];
    if (options.noConflicts) out.push(...this.checkNoConflicts());
    if (options.converge) out.push(...this.checkConvergence());
    return out;
  }

  dispose(): void {
    this.A.dispose();
    this.B.dispose();
    this.server.dispose();
  }
}

// ---------------------------------------------------------------------------
// The seeded scenario generator
// ---------------------------------------------------------------------------

export interface RandomRunOptions {
  readonly steps: number;
  /** Check convergence at the end of the run. */
  readonly convergeAtEnd?: boolean;
}

/** One random step; answers a short DSL line for the trace. */
async function randomStep(
  sim: SyncSim,
  rng: Rng,
): Promise<string | { line: string; typing: boolean }> {
  const side = rng.chance(0.5) ? 'A' : 'B';
  const device = sim.device(side);
  const live = device.live();
  const op = rng.weighted([
    ['edit', 34],
    ['sync', 18],
    ['add', 8],
    ['delete', 7],
    ['rename', 8],
    ['type', 6],
    ['race', 6],
    ['offline', 3],
    ['online', 3],
    ['reload', 3],
    ['tick', 4],
  ] as const);
  const done = (line: string, typing = false): { line: string; typing: boolean } => ({
    line,
    typing,
  });
  const note = rng.pick(live);
  switch (op) {
    case 'edit': {
      if (!note) return done('edit (no notes)');
      const word = sim.word();
      const next = insertWord(note.content, word, rng);
      sim.contribute(side, note.id, 'content', word);
      sim.note(`${side}.edit(${note.id}, +${word})`);
      await device.edit(note.id, next);
      return done(`${side}.edit(${note.id})`);
    }
    case 'type': {
      if (!note) return done('type (no notes)');
      const word = sim.word();
      const next = insertWord(note.content, word, rng);
      sim.contribute(side, note.id, 'content', word);
      sim.note(`${side}.type(${note.id}, +${word})`);
      await device.typeIn(note.id, next);
      return done(`${side}.type(${note.id})`, true);
    }
    case 'add': {
      const id = await device.add();
      const word = sim.word();
      sim.contribute(side, id, 'content', word);
      sim.note(`${side}.add(${id}, ${word})`);
      await device.edit(id, `<p>${word}</p>`);
      return `${side}.add()`;
    }
    case 'delete': {
      if (!note || live.length <= 1) return 'delete (nothing to delete)';
      sim.note(`${side}.delete(${note.id})`);
      await device.delete(note.id);
      return `${side}.delete(${note.id})`;
    }
    case 'rename': {
      if (!note) return 'rename (no notes)';
      const name = `Name ${sim.word()}`;
      sim.contribute(side, note.id, 'name', name);
      sim.note(`${side}.rename(${note.id}, ${name})`);
      await device.rename(note.id, name);
      return `${side}.rename(${note.id})`;
    }
    case 'sync':
      sim.note(`${side}.sync()`);
      await device.sync();
      return `${side}.sync()`;
    case 'race': {
      // Both devices push before either pulls: A's cycle holds at its GET
      // while B runs a whole cycle, then A's pull proceeds. The hold is the
      // network's: B syncs first, A afterwards — the interleave that makes
      // the two pushes land back to back.
      sim.note('race()');
      await sim.B.sync();
      await sim.A.sync();
      return 'race()';
    }
    case 'offline':
      device.offline();
      sim.note(`${side}.offline()`);
      await device.sync();
      return `${side}.offline()`;
    case 'online':
      device.online();
      sim.note(`${side}.online()`);
      await device.sync();
      return `${side}.online()`;
    case 'tick':
      sim.note(`${side}.tick(31000)`);
      await device.tick(31_000);
      return `${side}.tick()`;
    case 'reload':
      sim.note(`${side}.reload()`);
      await device.reload();
      return `${side}.reload()`;
  }
}

/** Inserts a word at a random word boundary of an html note. */
function insertWord(html: string, word: string, rng: Rng): string {
  const words = html.split(' ');
  if (words.length <= 1) {
    return html.replace(/<\/p>\s*$/, ` ${word}</p>`) === html
      ? `${html}<p>${word}</p>`
      : html.replace(/<\/p>\s*$/, ` ${word}</p>`);
  }
  const at = rng.int(words.length);
  words.splice(at, 0, word);
  return words.join(' ');
}

/** Runs a seeded random scenario; answers every violation with the trace. */
export async function runRandomScenario(
  seed: number,
  options: RandomRunOptions,
): Promise<{ violations: Violation[]; trace: string[] }> {
  const sim = await SyncSim.create(seed);
  const violations: Violation[] = [];
  try {
    for (let step = 0; step < options.steps; step += 1) {
      const step = await randomStep(sim, sim.rng);
      violations.push(...sim.checkAll({ typing: typeof step === 'object' }));
      if (violations.length > 0) break;
    }
    if (violations.length === 0 && options.convergeAtEnd !== false) {
      sim.note('converge()');
      if (!(await sim.converge())) {
        violations.push({ invariant: 'CONVERGENCE', message: 'the devices never settled' });
      }
      const after = sim.checkAll({ converge: true });
      violations.push(...after);
    }
  } finally {
    sim.dispose();
  }
  return { violations, trace: sim.trace };
}
