/**
 * nl-dates — the GOLDEN CORPUS (the Turso section's Adopt 4, sized to
 * the grammar).
 *
 * Where nl-dates.test.ts pins RULES one at a time, this file pins the
 * CONTRACT: a table of input → literal-expected pairs, written by hand
 * from the documented grammar, executed as one loop. The expectations
 * are literals — never computed by calling the parser on a helper — so
 * a parser regression shows up as a table row going red, and a grammar
 * change shows up as a deliberate table edit.
 *
 * The update policy is the corpus discipline sqllogictest taught: new
 * grammar gets its rows HERE (in the same commit), a row that goes red
 * means the contract moved, and deleting a row silently is how the
 * contract rots. The DST rows ride the forced America/New_York block
 * the rule pins share (a UTC runner has no 25-hour day to test).
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseQuickAdd } from './nl-dates';

/** Wed Oct 21 2026, 14:30 local time. */
const WED = new Date(2026, 9, 21, 14, 30, 0, 0);

interface GoldenRow {
  input: string;
  title: string;
  /** [year, monthIndex, day] — literal calendar truth. */
  due?: [number, number, number];
  /** [hour, minute] on the due day, when a time resolved. */
  at?: [number, number];
  reminder?: [number, number, number, number, number];
  /** The when-words the parser reports consuming. */
  matched?: string[];
}

function day(iso: string, [y, m, d]: [number, number, number], at?: [number, number]): void {
  expect(iso, 'the parser owed a date').not.toBe('');
  const date = new Date(iso);
  expect(date.getFullYear()).toBe(y);
  expect(date.getMonth()).toBe(m);
  expect(date.getDate()).toBe(d);
  if (at) {
    expect(date.getHours()).toBe(at[0]);
    expect(date.getMinutes()).toBe(at[1]);
  }
}

// The corpus. Every expectation is a literal from the grammar's docs.
const GOLDEN: GoldenRow[] = [
  // -- no when-words: the title passes through, nothing is owed --
  { input: 'buy oat milk', title: 'buy oat milk' },
  { input: 'fix the knight', title: 'fix the knight' },
  { input: 'chapter 5', title: 'chapter 5' },
  { input: 'sun shade report', title: 'sun shade report' },
  { input: 'running in circles', title: 'running in circles' },

  // -- relative days (pattern 7) --
  {
    input: 'water the plants today',
    title: 'water the plants',
    due: [2026, 9, 21],
    matched: ['today'],
  },
  {
    input: 'call the bank tomorrow',
    title: 'call the bank',
    due: [2026, 9, 22],
    matched: ['tomorrow'],
  },
  {
    input: 'call the dentist tmrw',
    title: 'call the dentist',
    due: [2026, 9, 22],
    matched: ['tmrw'],
  },
  {
    input: 'submit the form tommorow',
    title: 'submit the form',
    due: [2026, 9, 22],
    matched: ['tommorow'],
  },

  // -- clock times (patterns 1-3). A time without a date lands TODAY —
  //    or TOMORROW once that time has already passed (14:30 now: noon
  //    and 9am are tomorrow, 9pm is still today). --
  { input: 'standup 9am', title: 'standup', due: [2026, 9, 22], at: [9, 0], matched: ['9am'] },
  { input: 'gym at 9', title: 'gym', due: [2026, 9, 21], at: [21, 0], matched: ['at 9'] },
  { input: 'doctor 9:30', title: 'doctor', due: [2026, 9, 21], at: [21, 30], matched: ['9:30'] },
  { input: 'pill 09:30', title: 'pill', due: [2026, 9, 22], at: [9, 30], matched: ['09:30'] },
  { input: 'deploy 21:15', title: 'deploy', due: [2026, 9, 21], at: [21, 15], matched: ['21:15'] },
  {
    input: 'call london 9pm',
    title: 'call london',
    due: [2026, 9, 21],
    at: [21, 0],
    matched: ['9pm'],
  },
  { input: 'lunch at noon', title: 'lunch', due: [2026, 9, 22], at: [12, 0], matched: ['at noon'] },
  {
    input: 'reboot at midnight',
    title: 'reboot',
    due: [2026, 9, 22],
    at: [0, 0],
    matched: ['at midnight'],
  },

  // -- absolute dates (patterns 4-5) --
  { input: 'holiday oct 30', title: 'holiday', due: [2026, 9, 30], matched: ['oct 30'] },
  {
    input: 'audit october 30 2027',
    title: 'audit',
    due: [2027, 9, 30],
    matched: ['october 30 2027'],
  },
  { input: 'shipment 30 oct', title: 'shipment', due: [2026, 9, 30], matched: ['30 oct'] },
  {
    input: 'wedding 30th of october',
    title: 'wedding',
    due: [2026, 9, 30],
    matched: ['30th of october'],
  },
  { input: 'gifts december 25', title: 'gifts', due: [2026, 11, 25], matched: ['december 25'] },

  // -- weekdays (pattern 6) --
  { input: 'demo friday', title: 'demo', due: [2026, 9, 23], matched: ['friday'] },
  { input: 'demo this friday', title: 'demo', due: [2026, 9, 23], matched: ['this friday'] },
  { input: 'demo next friday', title: 'demo', due: [2026, 9, 30], matched: ['next friday'] },
  { input: 'keys on sat', title: 'keys', due: [2026, 9, 24], matched: ['on sat'] },
  { input: 'standup monday', title: 'standup', due: [2026, 9, 26], matched: ['monday'] },

  // -- weekends and weeks (patterns 8-10) --
  {
    input: 'clean the garage weekend',
    title: 'clean the garage',
    due: [2026, 9, 24],
    at: [9, 0],
    matched: ['weekend'],
  },
  {
    input: 'visit grandma next weekend',
    title: 'visit grandma',
    due: [2026, 9, 24],
    at: [9, 0],
    matched: ['next weekend'],
  },
  {
    input: 'review budget next week',
    title: 'review budget',
    due: [2026, 9, 28],
    matched: ['next week'],
  },
  { input: 'water in 3 days', title: 'water', due: [2026, 9, 24], matched: ['in 3 days'] },
  { input: 'check in a week', title: 'check', due: [2026, 9, 28], matched: ['in a week'] },
  {
    input: 'follow up in two weeks',
    title: 'follow up',
    due: [2026, 10, 4],
    matched: ['in two weeks'],
  },

  // -- dayparts (pattern 11; a bare one without a preposition is not a date) --
  {
    input: 'jog in the morning',
    title: 'jog',
    due: [2026, 9, 22],
    at: [9, 0],
    matched: ['in the morning'],
  },
  {
    input: 'review at afternoon',
    title: 'review',
    due: [2026, 9, 22],
    at: [13, 0],
    matched: ['at afternoon'],
  },
  {
    input: 'wind down at evening',
    title: 'wind down',
    due: [2026, 9, 21],
    at: [18, 0],
    matched: ['at evening'],
  },
  {
    input: 'watch the game at night',
    title: 'watch the game',
    due: [2026, 9, 21],
    at: [20, 0],
    matched: ['at night'],
  },
  { input: 'watch the game night', title: 'watch the game night' },

  // -- tonight's implied 20:00, even after 8pm has passed --
  {
    input: 'call mom tonight',
    title: 'call mom',
    due: [2026, 9, 21],
    at: [20, 0],
    matched: ['tonight'],
  },

  // -- polite prefixes --
  {
    input: 'remind me to call mom tomorrow',
    title: 'call mom',
    due: [2026, 9, 22],
    matched: ['tomorrow'],
  },
  {
    input: 'remind me about the invoice friday',
    title: 'the invoice',
    due: [2026, 9, 23],
    matched: ['friday'],
  },

  // -- combos: the tail parser works from the END backwards, so
  //    `matched` lists the time phrase first (it was found first). --
  {
    input: 'dentist tomorrow 9am',
    title: 'dentist',
    due: [2026, 9, 22],
    at: [9, 0],
    matched: ['9am', 'tomorrow'],
  },
  {
    input: 'dentist oct 30 9:30 pm',
    title: 'dentist',
    due: [2026, 9, 30],
    at: [21, 30],
    matched: ['9:30 pm', 'oct 30'],
  },
  {
    input: 'flight 30 oct 21:15',
    title: 'flight',
    due: [2026, 9, 30],
    at: [21, 15],
    matched: ['21:15', '30 oct'],
  },
  {
    input: 'picnic saturday at noon',
    title: 'picnic',
    due: [2026, 9, 24],
    at: [12, 0],
    matched: ['at noon', 'saturday'],
  },

  // -- trailing punctuation survives the match --
  {
    input: 'call the bank tomorrow.',
    title: 'call the bank',
    due: [2026, 9, 22],
    matched: ['tomorrow'],
  },
  { input: 'demo friday?', title: 'demo', due: [2026, 9, 23], matched: ['friday'] },

  // -- the never-eats cases (a when-word INSIDE a word is a word) --
  {
    input: 'book the hotel for monday',
    title: 'book the hotel for',
    due: [2026, 9, 26],
    matched: ['monday'],
  },
  { input: 'the saturday market', title: 'the saturday market' },
  { input: 'tomorrowland tickets', title: 'tomorrowland tickets' },

  // -- a second date phrase stays in the title: the tail parser strips
  //    from the END, so after 'monday' is cut the working string no
  //    longer ends in a date phrase and 'friday' stays put. --
  {
    input: 'move money friday then monday',
    title: 'move money friday then',
    due: [2026, 9, 26],
    matched: ['monday'],
  },
];

describe('nl-dates golden corpus — the contract as literal pairs', () => {
  it.each(GOLDEN.map((row) => [row.input, row] as const))(
    '%s',
    (_input, row) => {
      const parsed = parseQuickAdd(row.input, WED);
      expect(parsed.title).toBe(row.title);
      if (row.due) {
        day(parsed.dueDate, row.due, row.at);
        expect(parsed.reminderAt).toBe('');
      } else if (row.at) {
        day(parsed.dueDate, [2026, 9, 21], row.at);
      } else {
        expect(parsed.dueDate).toBe('');
        expect(parsed.reminderAt).toBe('');
      }
      if (row.matched) expect(parsed.matched).toEqual(row.matched);
    },
    20_000,
  );
});

// ---------------------------------------------------------------------------
// The DST rows (forced America/New_York — the same discipline the rule
// pins use): the fall-back day's 25 hours and the spring-forward day's
// 23 must both keep 'tomorrow' on tomorrow's CALENDAR day.
// ---------------------------------------------------------------------------
describe('nl-dates golden corpus — DST rows (America/New_York, forced)', () => {
  const originalTz = process.env.TZ;
  beforeAll(() => {
    process.env.TZ = 'America/New_York';
  });
  afterAll(() => {
    process.env.TZ = originalTz;
  });

  interface DstRow {
    input: string;
    title: string;
    due: [number, number, number];
    /** [monthIndex, day, hour, minute] — the `now` the row is filed at. */
    now: [number, number, number, number];
    at?: [number, number];
  }

  it.each<DstRow>([
    // Sun Nov 2 2025, 00:30 EDT — inside the 25-hour fall-back day.
    {
      input: 'call the dentist tomorrow',
      title: 'call the dentist',
      due: [2025, 10, 3],
      now: [10, 2, 0, 30],
    },
    {
      input: 'file taxes in 3 days',
      title: 'file taxes',
      due: [2025, 10, 5],
      now: [10, 2, 0, 30],
    },
    {
      input: 'call the dentist tomorrow 9am',
      title: 'call the dentist',
      due: [2025, 10, 3],
      now: [10, 2, 0, 30],
      at: [9, 0],
    },
    // Sun Mar 9 2025, 00:30 EST — the 23-hour spring-forward day.
    {
      input: 'renew plates tomorrow',
      title: 'renew plates',
      due: [2025, 2, 10],
      now: [2, 9, 0, 30],
    },
  ])('$input', (row) => {
    // The Date is built INSIDE the test, after the TZ change took.
    const now = new Date(2025, row.now[0], row.now[1], row.now[2], row.now[3]);
    const parsed = parseQuickAdd(row.input, now);
    expect(parsed.title).toBe(row.title);
    day(parsed.dueDate, row.due, row.at);
  });
});
