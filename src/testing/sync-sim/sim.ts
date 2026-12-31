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
import { uninstallSwitchboard } from './realm';
import { FakeNotesServer, type SentRow } from './fake-server';
import { SimDevice, drainMacrotasks, type Side } from './device';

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

/** The simulation's epoch. Device B's clock runs ahead of A's by a fixed
 *  skew — two devices never share one wall clock, and a harness that starts
 *  both at the same instant manufactures equal updatedAt stamps (and with
 *  them, ties the engine's recency rules were never asked to break). */
const START = 1_700_000_000_000;
const SKEW_B = 123_457;

export class SyncSim {
  readonly server: FakeNotesServer;
  readonly rng: Rng;
  readonly A: SimDevice;
  readonly B: SimDevice;
  readonly contributions: Contribution[] = [];
  /** The steps taken, in the DSL's spelling — a failing run's repro. */
  readonly trace: string[] = [];
  /** Math.random's stream for the engine's id minting (see the constructor). */
  private readonly idRng: Rng;
  /** The generator's roll count when each trace line was written. */
  private readonly rolls: number[] = [];
  private tokenSerial = 0;

  private constructor(seed: number, server: FakeNotesServer) {
    this.server = server;
    this.rng = new Rng(seed);
    // The id stream (Math.random for createTabId) is its own generator, so
    // the tooling's own Math.random calls cannot move the scenario.
    this.idRng = new Rng((seed ^ 0x9e3779b9) >>> 0);
    this.A = new SimDevice('A', server, START, () => this.idRng.next());
    this.B = new SimDevice('B', server, START + SKEW_B, () => this.idRng.next());
  }

  private readonly aliases = new Map<string, string>();

  /** Note ids aliased (n1, n2… by first appearance), so two runs of one
   *  seed compare equal whatever ids the engine minted. */
  aliasIds(text: string): string {
    return text.replace(/tab-[a-z0-9-]+/g, (id) => {
      let alias = this.aliases.get(id);
      if (alias === undefined) {
        alias = `n${this.aliases.size + 1}`;
        this.aliases.set(id, alias);
      }
      return alias;
    });
  }

  /** The steps taken, ids aliased — a failing run's repro. */
  readableTrace(): string[] {
    return this.trace.map((line, index) => {
      const aliased = this.aliasIds(line);
      // The generator's roll count at the step: a run that drifts shows
      // exactly which step rolled a different number of times.
      return `${this.rolls[index] ?? ''} ${aliased}`.trim();
    });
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
    this.rolls.push(this.rng.calls);
    return step;
  }

  /** Records that `device` typed `text` into `noteId` (superseding its
   *  earlier contribution of that kind — a later edit is the user's own
   *  replacement, not a loss). */
  contribute(device: Side, noteId: string, kind: Contribution['kind'], text: string): void {
    if (text === '') {
      return;
    }
    // The device's OWN later edit supersedes an earlier contribution only
    // when the note no longer contains the earlier text — a user who
    // replaced their words. An edit that still carries them (an append)
    // keeps the earlier word alive: a merge that then drops it lost a word
    // nobody removed.
    if (kind === 'name') {
      // Titles converge to the latest rename by design (the engine answers
      // a rename collision clean and lets the push order settle it — no
      // park, no review): a rename supersedes every earlier name either
      // device gave this note, so the ledger stops looking for those.
      this.supersedeNames(noteId);
    }
    const note = this.device(device)
      .live()
      .find((entry) => entry.id === noteId);
    const stillThere = (entry: Contribution): boolean =>
      note !== undefined &&
      (kind === 'content' ? note.content.includes(entry.text) : note.name === entry.text);
    for (const entry of this.contributions) {
      if (
        !entry.released &&
        entry.device === device &&
        entry.noteId === noteId &&
        entry.kind === kind &&
        !stillThere(entry)
      ) {
        entry.released = true;
      }
    }
    this.contributions.push({ device, noteId, kind, text, released: false });
  }

  /** A later rename of `noteId` supersedes its earlier names on both
   *  devices — titles converge to the latest rename (see the rename step). */
  supersedeNames(noteId: string): void {
    for (const entry of this.contributions) {
      if (!entry.released && entry.noteId === noteId && entry.kind === 'name') {
        entry.released = true;
      }
    }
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
    // Every simulator leaves the test runner's globals exactly as it found
    // them — the next one starts from the same world.
    uninstallSwitchboard();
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

/** One random step; answers the DSL line and whether the words it typed
 *  live only in the editor so far (see typeIn). */
export async function randomStep(
  sim: SyncSim,
  rng: Rng,
): Promise<string | { line: string; typing: boolean }> {
  const side = rng.chance(0.5) ? 'A' : 'B';
  const device = sim.device(side);
  const live = device.live();
  const op = rng.weighted([
    ['edit', 30],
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
    ['restore', 2],
    ['purge', 2],
    ['resolve', 3],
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
      sim.note(`${side}.edit(${note.id}, +${word}) was=${JSON.stringify(note.content)}`);
      await device.edit(note.id, next);
      return done(`${side}.edit(${note.id})`);
    }
    case 'type': {
      if (!note) return done('type (no notes)');
      const word = sim.word();
      const next = insertWord(note.content, word, rng);
      sim.contribute(side, note.id, 'content', word);
      sim.note(`${side}.type(${note.id}, +${word}) was=${JSON.stringify(note.content)}`);
      await device.typeIn(note.id, next);
      return done(`${side}.type(${note.id})`, true);
    }
    case 'restore': {
      const grave = rng.pick(device.trash());
      if (!grave) return done('restore (empty trash)');
      sim.note(`${side}.restore(${grave.id})`);
      await device.restore(grave.id);
      return `${side}.restore(${grave.id})`;
    }
    case 'purge': {
      const grave = rng.pick(device.trash());
      if (!grave) return done('purge (empty trash)');
      // Delete forever is a deliberate release of the note's words.
      sim.release(grave.id);
      sim.note(`${side}.purge(${grave.id})`);
      await device.purge(grave.id);
      return `${side}.purge(${grave.id})`;
    }
    case 'resolve': {
      const parked = [...device.conflicts().keys()];
      const id = rng.pick(parked);
      if (!id) return done('resolve (nothing parked)');
      const how = rng.pick(['mine', 'theirs', 'both'] as const)!;
      if (how === 'theirs') {
        // "Keep theirs" is the user letting this device's parked words go.
        sim.release(id, side);
      }
      sim.note(`${side}.resolve(${id}, ${how})`);
      await device.resolve(id, how);
      return `${side}.resolve(${id}, ${how})`;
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

/** Lets every device finish whatever a step started (see runRandomScenario). */
async function quiesce(sim: SyncSim): Promise<void> {
  await drainMacrotasks();
  for (const device of [sim.A, sim.B]) {
    await device.sync();
  }
  await drainMacrotasks();
}

/** Both devices' live notes and trash, serialized — the state a run is
 *  compared by after every step (the determinism test). */
function runStateOf(sim: SyncSim): RunState {
  return {
    liveA: sim.aliasIds(JSON.stringify(sim.A.live())),
    liveB: sim.aliasIds(JSON.stringify(sim.B.live())),
    trashA: sim.aliasIds(JSON.stringify(sim.A.trash())),
    trashB: sim.aliasIds(JSON.stringify(sim.B.trash())),
  };
}

/** The end state a run is compared by (the determinism test). */
export interface RunState {
  readonly liveA: string;
  readonly liveB: string;
  readonly trashA: string;
  readonly trashB: string;
}

/** Runs a seeded random scenario; answers every violation with the trace
 *  (note ids aliased) and the end state. */
export async function runRandomScenario(
  seed: number,
  options: RandomRunOptions,
): Promise<{ violations: Violation[]; trace: string[]; states: RunState[]; state: RunState }> {
  const sim = await SyncSim.create(seed);
  const violations: Violation[] = [];
  try {
    const states: RunState[] = [];
    for (let step = 0; step < options.steps; step += 1) {
      const outcome = await randomStep(sim, sim.rng);
      violations.push(...sim.checkAll({ typing: typeof outcome === 'object' && outcome.typing }));
      // Both devices reach the same quiescent state after every step,
      // whatever async work the step left behind: every scheduled
      // macrotask runs, then each device fires the timers it armed (the
      // push debounce, a queued re-run) and finishes the cycles they start
      // under its own scope. Without this, a continuation that had not
      // resumed yet when the step ended ran early in one run and late in
      // the next — the random lane's timing leak.
      await quiesce(sim);
      states.push(runStateOf(sim));
      if (violations.length > 0) break;
    }
    if (violations.length === 0 && options.convergeAtEnd !== false) {
      sim.note('converge()');
      if (!(await sim.converge())) {
        violations.push({ invariant: 'CONVERGENCE', message: 'the devices never settled' });
      }
      violations.push(...sim.checkAll({ converge: true }));
    }
    return {
      violations,
      trace: sim.readableTrace(),
      states,
      state: runStateOf(sim),
    };
  } finally {
    sim.dispose();
  }
}
