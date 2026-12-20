/**
 * Perf lab — a repeatable, privacy-safe load and interaction measurement.
 *
 * It serves the production preview (or uses PADIFY_PERF_URL), warms the
 * static server, then measures a fresh context: paint timings, resource
 * transfer, long tasks, and the time to open the app's heavy surfaces.
 * The output is qa/perf/latest.json; CI can compare it with
 * qa/perf/budgets.json (--check).
 *
 * No real-user telemetry: this is a lab instrument, not analytics.
 */
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';

const REPO = fileURLToPath(new URL('..', import.meta.url));
const OUT_DIR = join(REPO, 'qa', 'perf');
const OUT_FILE = join(OUT_DIR, 'latest.json');
const PORT = Number(process.env.PADIFY_PERF_PORT ?? 5240);
const EXTERNAL_URL = (process.env.PADIFY_PERF_URL ?? '').trim();
const BASE_URL = EXTERNAL_URL || `http://127.0.0.1:${PORT}`;
const VIEWPORT = { width: 1440, height: 900 };
const IDLE_WAIT_MS = 1_500;
// The budget environment: a mid-range phone on Fast 3G. Same shape the
// SPEED.md targets assume ("install < 5s on Fast 3G") — the lab's
// localhost numbers are honest for the machine but say nothing about
// the field; this pass makes the field a gate.
const THROTTLED_CPU_RATE = 4;
const FAST_3G = {
  latencyMs: 150,
  downloadBps: (1.6 * 1024 * 1024) / 8,
  uploadBps: (750 * 1024) / 8,
};

function commit() {
  try {
    return execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
      cwd: REPO,
      encoding: 'utf8',
    }).trim();
  } catch {
    return 'unknown';
  }
}

async function waitForServer(url, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url, { method: 'GET' });
      if (response.ok) return;
    } catch {
      // Not listening yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`[perf-lab] preview did not answer at ${url}`);
}

async function launchBrowser() {
  const attempts = [{}, { channel: 'msedge' }, { channel: 'chrome' }];
  for (const options of attempts) {
    try {
      return await chromium.launch({ headless: true, ...options });
    } catch {
      // Try the next installed browser.
    }
  }
  throw new Error('[perf-lab] no Chromium browser available; run npx playwright install chromium');
}

async function resourceSummary(page) {
  return page.evaluate(() => {
    const navigation = performance.getEntriesByType('navigation')[0];
    const paint = performance.getEntriesByName('first-contentful-paint')[0];
    const resources = performance
      .getEntriesByType('resource')
      .filter((entry) => entry.name.startsWith(location.origin));
    const bytes = (entries) =>
      entries.reduce(
        (total, entry) => total + (entry.transferSize || entry.encodedBodySize || 0),
        0,
      );
    const scripts = resources.filter(
      (entry) => entry.initiatorType === 'script' || entry.name.endsWith('.js'),
    );
    const styles = resources.filter((entry) => entry.name.endsWith('.css'));
    return {
      fcpMs: paint ? Math.round(paint.startTime) : null,
      domContentLoadedMs: navigation ? Math.round(navigation.domContentLoadedEventEnd) : null,
      loadMs: navigation ? Math.round(navigation.loadEventEnd) : null,
      requests: resources.length,
      transferBytes: bytes(resources),
      scriptBytes: bytes(scripts),
      cssBytes: bytes(styles),
      scriptRequests: scripts.length,
      cssRequests: styles.length,
      topResources: resources
        .map((entry) => ({
          url: entry.name.replace(location.origin, ''),
          type: entry.initiatorType,
          bytes: entry.transferSize || entry.encodedBodySize || 0,
          ms: Math.round(entry.duration),
        }))
        .sort((a, b) => b.bytes - a.bytes)
        .slice(0, 12),
      heapBytes: performance.memory?.usedJSHeapSize ?? null,
      longTasks: window.__padifyLongTasks ?? [],
    };
  });
}

async function openTiming(page, trigger, modal, timeout = 10_000) {
  await page.keyboard.press('Escape');
  await page.waitForTimeout(350);
  const start = await page.evaluate(() => performance.now());
  await page.click(trigger);
  await page.waitForFunction(
    (selector) => {
      const element = document.querySelector(selector);
      return !!element && !!element.offsetWidth;
    },
    modal,
    { timeout },
  );
  const end = await page.evaluate(() => performance.now());
  await page.keyboard.press('Escape');
  await page.waitForTimeout(350);
  return Math.round(end - start);
}

async function measure() {
  const browser = await launchBrowser();
  const run = async (warm) => {
    const context = await browser.newContext({ viewport: VIEWPORT, colorScheme: 'light' });
    const page = await context.newPage();
    await page.addInitScript(() => {
      window.__padifyLongTasks = [];
      try {
        new PerformanceObserver((list) => {
          for (const entry of list.getEntries()) {
            window.__padifyLongTasks.push({
              start: Math.round(entry.startTime),
              duration: Math.round(entry.duration),
            });
          }
        }).observe({ entryTypes: ['longtask'] });
      } catch {
        // The browser may not expose longtask; the field stays empty.
      }
    });
    await page.goto(BASE_URL + '/', { waitUntil: 'load', timeout: 60_000 });
    await page.waitForSelector('#note', { timeout: 20_000 });
    await page.waitForTimeout(IDLE_WAIT_MS);
    const load = await resourceSummary(page);
    if (warm) {
      await context.close();
      return { load };
    }
    const surfaces = {
      settingsMs: await openTiming(page, '#preferences', '#preferencesModal'),
      historyMs: await openTiming(page, '#snapshotsButton', '#snapshotsModal'),
      searchMs: await openTiming(page, '#tabRailSearchTrigger', '#unifiedSearchModal'),
    };
    await context.close();
    return { load, surfaces };
  };

  // The budget-environment pass: a fresh profile (cold HTTP cache) with
  // 4x CPU throttling and Fast 3G network emulation applied BEFORE the
  // navigation, via CDP — the same recipe Lighthouse uses. Load only:
  // surface timings under throttle are lazy-chunk fetch times, a
  // different (and network-dominated) story the cold pass already tells.
  const runThrottled = async () => {
    const context = await browser.newContext({ viewport: VIEWPORT, colorScheme: 'light' });
    const page = await context.newPage();
    const cdp = await context.newCDPSession(page);
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: THROTTLED_CPU_RATE });
    await cdp.send('Network.enable');
    await cdp.send('Network.emulateNetworkConditions', {
      offline: false,
      latency: FAST_3G.latencyMs,
      downloadThroughput: FAST_3G.downloadBps,
      uploadThroughput: FAST_3G.uploadBps,
    });
    await page.goto(BASE_URL + '/', { waitUntil: 'load', timeout: 120_000 });
    await page.waitForSelector('#note', { timeout: 60_000 });
    await page.waitForTimeout(IDLE_WAIT_MS);
    const load = await resourceSummary(page);
    await context.close();
    return { load, throttle: `4x CPU, Fast 3G (${FAST_3G.latencyMs}ms RTT, 1.6Mbps)` };
  };

  // Warm the static server and the OS file cache with a throwaway context,
  // then measure a fresh browser context so its cache starts cold.
  const warmup = await browser.newContext({ viewport: VIEWPORT });
  const warmPage = await warmup.newPage();
  await warmPage.goto(BASE_URL + '/', { waitUntil: 'load', timeout: 60_000 });
  await warmPage.waitForTimeout(500);
  await warmup.close();

  const cold = await run(false);
  const warm = await run(true);
  const throttled = await runThrottled();
  await browser.close();
  return { cold, warm, throttled };
}

function checkBudgets(result) {
  const budgetPath = join(OUT_DIR, 'budgets.json');
  if (!existsSync(budgetPath)) return [];
  const budgets = JSON.parse(readFileSync(budgetPath, 'utf8'));
  const cold = result.cold.load;
  const failures = [];
  const max = (label, actual, limit) => {
    if (typeof limit === 'number' && actual !== null && actual > limit) {
      failures.push(`${label}: ${actual} > ${limit}`);
    }
  };
  max('cold fcpMs', cold.fcpMs, budgets.cold?.fcpMs);
  max('cold requests', cold.requests, budgets.cold?.requests);
  max('cold transferBytes', cold.transferBytes, budgets.cold?.transferBytes);
  max('cold scriptBytes', cold.scriptBytes, budgets.cold?.scriptBytes);
  max('cold cssRequests', cold.cssRequests, budgets.cold?.cssRequests);
  max('settingsMs', result.cold.surfaces.settingsMs, budgets.surfaces?.settingsMs);
  max('historyMs', result.cold.surfaces.historyMs, budgets.surfaces?.historyMs);
  max('searchMs', result.cold.surfaces.searchMs, budgets.surfaces?.searchMs);
  const longTask = cold.longTasks.reduce((worst, entry) => Math.max(worst, entry.duration), 0);
  max('longTaskMaxMs', longTask, budgets.longTaskMaxMs);
  max('throttled fcpMs', result.throttled?.load?.fcpMs, budgets.throttled?.fcpMs);
  max('throttled loadMs', result.throttled?.load?.loadMs, budgets.throttled?.loadMs);
  max(
    'throttled transferBytes',
    result.throttled?.load?.transferBytes,
    budgets.throttled?.transferBytes,
  );
  return failures;
}

async function main() {
  if (!existsSync(join(REPO, 'dist', 'index.html'))) {
    throw new Error('[perf-lab] dist/index.html not found. Run `npm run build` first.');
  }
  let child = null;
  if (!EXTERNAL_URL) {
    // --host 127.0.0.1 is load-bearing, not hygiene. vite preview binds
    // 'localhost' by default, and on Linux that resolves to ::1 first —
    // the preview comes up on IPv6 loopback only, the 127.0.0.1 probe
    // below never connects, and the lab dies with "preview did not
    // answer" on every CI run while the orphaned vite process at job
    // cleanup showed the server was alive the whole time. Pin the bind
    // to the address the probe (and BASE_URL) already assume.
    child = spawn(
      process.execPath,
      [
        join(REPO, 'node_modules/vite/bin/vite.js'),
        'preview',
        '--host',
        '127.0.0.1',
        '--port',
        String(PORT),
        '--strictPort',
      ],
      { cwd: REPO, stdio: 'ignore' },
    );
    await waitForServer(BASE_URL + '/');
  }
  try {
    const measured = await measure();
    const cold = measured.cold.load;
    const result = {
      generatedAt: new Date().toISOString(),
      commit: commit(),
      url: BASE_URL,
      viewport: VIEWPORT,
      ...measured,
      summary: {
        fcpMs: cold.fcpMs,
        requests: cold.requests,
        transferKb: Math.round(cold.transferBytes / 1024),
        scriptKb: Math.round(cold.scriptBytes / 1024),
        cssKb: Math.round(cold.cssBytes / 1024),
        cssRequests: cold.cssRequests,
        longTaskMaxMs: cold.longTasks.reduce((worst, entry) => Math.max(worst, entry.duration), 0),
      },
    };
    mkdirSync(OUT_DIR, { recursive: true });
    writeFileSync(OUT_FILE, JSON.stringify(result, null, 2) + '\n');
    console.log(
      `[perf-lab] cold FCP ${result.summary.fcpMs}ms | ${result.summary.requests} req | ${result.summary.transferKb}KB | JS ${result.summary.scriptKb}KB | CSS ${result.summary.cssKb}KB/${result.summary.cssRequests} req`,
    );
    console.log(
      `[perf-lab] surfaces: settings ${result.cold.surfaces.settingsMs}ms, history ${result.cold.surfaces.historyMs}ms, search ${result.cold.surfaces.searchMs}ms`,
    );
    if (result.throttled?.load) {
      const t = result.throttled.load;
      console.log(
        `[perf-lab] throttled (4x CPU, Fast 3G): FCP ${t.fcpMs}ms, load ${t.loadMs}ms, ${Math.round(t.transferBytes / 1024)}KB`,
      );
    }
    console.log(`[perf-lab] wrote ${OUT_FILE}`);
    if (process.argv.includes('--check')) {
      const failures = checkBudgets(result);
      if (failures.length > 0) {
        console.error(`[perf-lab] budget breach:\n  ${failures.join('\n  ')}`);
        process.exitCode = 1;
      } else {
        console.log('[perf-lab] budgets hold.');
      }
    }
  } finally {
    child?.kill('SIGTERM');
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
