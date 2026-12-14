/**
 * API bench — a local, throwaway-database p50/p95 baseline for the Bun API.
 *
 * Boots the real server exactly as production does (Bun, schema apply,
 * boot sweep), then measures the routes that carry the product: health,
 * capabilities, auth, notes push and notes pull. The database is a temp
 * SQLite file; it is deleted with the run.
 *
 * `npm run perf:api` writes qa/perf/api-latest.json. `--check` compares it
 * with qa/perf/api-budgets.json. No production traffic is touched.
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = fileURLToPath(new URL('..', import.meta.url));
const OUT_DIR = join(REPO, 'qa', 'perf');
const OUT_FILE = join(OUT_DIR, 'api-latest.json');
const PORT = Number(process.env.PADIFY_API_BENCH_PORT ?? 3042);
const BASE = `http://127.0.0.1:${PORT}`;

async function waitForServer(timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${BASE}/api/health`);
      if (response.ok) return;
    } catch {
      // Not listening yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error('[perf:api] the API did not answer on /api/health');
}

function percentile(values, p) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
}

async function request(path, options = {}) {
  const start = performance.now();
  const response = await fetch(BASE + path, options);
  const text = await response.text();
  return { status: response.status, text, ms: performance.now() - start };
}

async function bench(name, count, run) {
  const samples = [];
  let lastStatus = 0;
  for (let i = 0; i < count; i += 1) {
    const result = await run(i);
    lastStatus = result.status;
    if (result.status >= 400) {
      throw new Error(`[perf:api] ${name} answered ${result.status}: ${result.text.slice(0, 200)}`);
    }
    samples.push(result.ms);
  }
  return {
    samples: samples.length,
    status: lastStatus,
    p50Ms: Math.round(percentile(samples, 50) * 10) / 10,
    p95Ms: Math.round(percentile(samples, 95) * 10) / 10,
    maxMs: Math.round(Math.max(...samples) * 10) / 10,
  };
}

function checkBudgets(result) {
  const path = join(OUT_DIR, 'api-budgets.json');
  if (!existsSync(path)) return [];
  const budgets = JSON.parse(readFileSync(path, 'utf8'));
  const failures = [];
  for (const [name, limit] of Object.entries(budgets)) {
    const actual = result.benchmarks[name]?.p95Ms;
    if (typeof actual === 'number' && typeof limit === 'number' && actual > limit) {
      failures.push(`${name} p95: ${actual}ms > ${limit}ms`);
    }
  }
  return failures;
}

async function main() {
  const dir = mkdtempSync(join(tmpdir(), 'padify-api-bench-'));
  const dbPath = join(dir, 'api.db').replace(/\\/g, '/');
  const server = spawn('bun', ['server/index.ts'], {
    cwd: REPO,
    stdio: 'ignore',
    env: {
      ...process.env,
      IP: '127.0.0.1',
      PORT: String(PORT),
      TURSO_DATABASE_URL: `file:${dbPath}`,
      MUSIC_OFFLINE: '1',
      RATE_LIMIT_SCALE: '1000',
    },
  });
  try {
    await waitForServer();
    const benchmarks = {};
    benchmarks.health = await bench('health', 50, () => request('/api/health'));
    benchmarks.capabilities = await bench('capabilities', 20, () =>
      request('/api/music/capabilities'),
    );
    benchmarks.notesUnauthorized = await bench('notesUnauthorized', 20, async () => {
      const result = await request('/api/notes');
      return { ...result, status: result.status === 401 ? 200 : result.status };
    });

    const signup = await request('/api/auth/signup', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: `bench-${Date.now()}@example.com`, password: 'bench-pass' }),
    });
    if (signup.status !== 201) {
      throw new Error(`[perf:api] signup answered ${signup.status}: ${signup.text.slice(0, 200)}`);
    }
    const token = JSON.parse(signup.text).token;
    if (typeof token !== 'string' || token.length === 0) {
      throw new Error('[perf:api] signup did not return a token');
    }
    const auth = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };

    const now = Date.now();
    const rows = Array.from({ length: 20 }, (_, index) => ({
      id: `bench-${index}`,
      name: `Bench ${index}`,
      content: 'x'.repeat(1024),
      position: index,
      created_at: now,
      updated_at: now,
      deleted: false,
      deleted_at: null,
      note_type: null,
    }));
    benchmarks.notesPush20 = await bench('notesPush20', 10, (index) =>
      request('/api/notes', {
        method: 'PUT',
        headers: auth,
        body: JSON.stringify({ rows: rows.map((row) => ({ ...row, updated_at: now + index })) }),
      }),
    );
    benchmarks.notesPull = await bench('notesPull', 20, () =>
      request('/api/notes?v=2&cursor=0', { headers: auth }),
    );

    const result = {
      generatedAt: new Date().toISOString(),
      base: BASE,
      database: 'throwaway sqlite',
      benchmarks,
    };
    mkdirSync(OUT_DIR, { recursive: true });
    writeFileSync(OUT_FILE, JSON.stringify(result, null, 2) + '\n');
    for (const [name, value] of Object.entries(benchmarks)) {
      console.log(`[perf:api] ${name.padEnd(18)} p50 ${value.p50Ms}ms p95 ${value.p95Ms}ms`);
    }
    console.log(`[perf:api] wrote ${OUT_FILE}`);
    if (process.argv.includes('--check')) {
      const failures = checkBudgets(result);
      if (failures.length > 0) {
        console.error(`[perf:api] budget breach:\n  ${failures.join('\n  ')}`);
        process.exitCode = 1;
      } else {
        console.log('[perf:api] budgets hold.');
      }
    }
  } finally {
    server.kill('SIGTERM');
    await new Promise((resolve) => setTimeout(resolve, 300));
    server.kill('SIGKILL');
    rmSync(dir, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
