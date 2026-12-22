import { expect, test, type Page } from '@playwright/test';

/**
 * Music player smoke — the controller's DOM wiring, pinned end to end.
 *
 * The player's pure logic (queue math, state sanitization, row markup,
 * the ambience-as-tracks engine) is unit-tested in
 * src/features/music-player/*.test.ts; what only a browser can prove is
 * the wiring: the modal mounts from the navbar, the sidebar switches the
 * six destinations, home lists the popular payload as regular rows, the
 * ambience view lists the bundled sounds as regular rows, the player bar
 * rests at "Nothing playing", and the last view survives a reload through
 * the real storage path.
 *
 * Zero-console-error bar, same as the rest of the suite.
 */

const pageErrors = new WeakMap<Page, string[]>();

test.beforeEach(({ page }) => {
  const errors: string[] = [];
  pageErrors.set(page, errors);
  page.on('pageerror', (error) => errors.push(String(error)));
});

test.afterEach(async ({ page }) => {
  expect(pageErrors.get(page) ?? [], 'uncaught page errors').toEqual([]);
});

async function openPlayer(page: Page): Promise<void> {
  await page.locator('a[data-target="#musicPlayerModal"]').click();
  await expect(page.locator('#musicPlayerModal')).toHaveClass(/in/);
}

/** One catalog-shaped answer for the chip-search test (no artwork, no
 *  preview — the row shell falls back to the note icon). */
const CHIP_TRACK = {
  id: 'chip1',
  uri: 'catalog:track:chip1',
  name: 'Blue in Green',
  artists: [{ name: 'Bill Evans', uri: 'catalog:artist:be' }],
  album: {
    id: 'alb-chip',
    uri: 'catalog:album:alb-chip',
    name: 'Kind of Blue',
    artists: [{ name: 'Bill Evans', uri: 'catalog:artist:be' }],
    images: [],
  },
  duration_ms: 337_000,
  preview_url: null,
  explicit: false,
};

/** A Home payload entry: the same track shape with distinct ids. */
function popularPlaylist(id: string, name: string, trackIds: string[]) {
  return {
    id,
    name,
    image: null,
    tracks: trackIds.map((trackId) => ({
      ...CHIP_TRACK,
      id: trackId,
      uri: `catalog:track:${trackId}`,
    })),
  };
}

/** A second catalog track so the picker-add flow proves a real add. */
const CHIP_TRACK_2 = {
  ...CHIP_TRACK,
  id: 'chip2',
  uri: 'catalog:track:chip2',
  name: 'So What',
};

test.describe('music player', () => {
  test('opens from the navbar on Home and rests at "Nothing playing"', async ({ page }) => {
    await page.goto('/');
    await openPlayer(page);

    // Home is the landing view now — the e2e API boots with the music
    // network off (MUSIC_OFFLINE=1), so the popular payload answers
    // honestly and the view says what still works instead of pretending.
    await expect(page.locator('#mpView-home')).toBeVisible();
    await expect(page.locator('#mpHomeEmpty')).toBeVisible();
    await expect(page.locator('#mpHomeEmptyText')).toContainText(
      'favorites and ambience still work',
    );
    await expect(page.locator('#mpPbTitle')).toHaveText('Nothing playing');
    await expect(page.locator('#mpPbSub')).toHaveText('Pick a song above or try Ambience');
  });

  test('home renders the editorial playlists; clicking a card swaps the songs', async ({
    page,
  }) => {
    await page.route('**/api/music/capabilities', (route) =>
      route.fulfill({ json: { search: true, resolve: true } }),
    );
    await page.route('**/api/music/popular', (route) =>
      route.fulfill({
        json: {
          playlists: [
            popularPlaylist('p1', "Today's Top Hits", ['t1', 't2']),
            popularPlaylist('p2', 'Chill Hits', ['t3']),
          ],
        },
      }),
    );
    await page.goto('/');
    await openPlayer(page);

    await expect(page.locator('#mpPopularCards .mp-popular-card')).toHaveCount(2);
    // The flagship playlist is selected by default; its rows play through
    // the same queue machinery every other list uses.
    await expect(page.locator('#mpHomeTitle')).toHaveText("Today's Top Hits");
    await expect(page.locator('#mpHomeCount')).toHaveText('2 songs');
    await expect(page.locator('#mpHomeList .sp-row')).toHaveCount(2);
    await expect(page.locator('.mp-popular-card.is-selected')).toHaveText(/Today's Top Hits/);

    await page.locator('.mp-popular-card', { hasText: 'Chill Hits' }).click();
    await expect(page.locator('#mpHomeTitle')).toHaveText('Chill Hits');
    await expect(page.locator('#mpHomeCount')).toHaveText('1 song');
    await expect(page.locator('#mpHomeList .sp-row')).toHaveCount(1);
    await expect(page.locator('.mp-popular-card.is-selected')).toHaveText(/Chill Hits/);
  });

  test('a partial chart payload heals — the missing charts land on a later open', async ({
    page,
  }) => {
    // The "2 charts instead of 4" freeze: an upstream storefront blip once
    // served a partial payload, and the session kept it forever because
    // the first successful paint flipped homeLoaded. The heal: re-opening
    // the player re-probes (rate-limited past the client's partial-cache
    // window) and repaints only when the answer grew.
    let popularCalls = 0;
    await page.route('**/api/music/popular', (route) => {
      popularCalls += 1;
      const base = [
        popularPlaylist('p1', "Today's Top Hits", ['t1']),
        popularPlaylist('p2', 'Chill Hits', ['t2']),
      ];
      const playlists =
        popularCalls === 1
          ? base
          : [
              ...base,
              popularPlaylist('p3', 'Viva Latino', ['t3']),
              popularPlaylist('p4', 'Top Germany', ['t4']),
            ];
      return route.fulfill({ json: { playlists } });
    });
    await page.route('**/api/music/capabilities', (route) =>
      route.fulfill({ json: { search: true, resolve: true } }),
    );

    // Virtual time drives the heal's floor interval (65s) and the client
    // cache's partial TTL (30s) without a real 70-second sleep.
    page.clock.install({ time: 0 });
    await page.goto('/');
    await openPlayer(page);
    await expect(page.locator('#mpPopularCards .mp-popular-card')).toHaveCount(2);

    // The upstream recovered while the player was closed.
    await page.clock.fastForward(70_000);
    await page.locator('#musicPlayerModal button.close').click();
    await expect(page.locator('#musicPlayerModal')).not.toHaveClass(/in/);
    await openPlayer(page);

    await expect(page.locator('#mpPopularCards .mp-popular-card')).toHaveCount(4);
    // The card the user had selected survives the silent repaint.
    await expect(page.locator('.mp-popular-card.is-selected')).toHaveText(/Today's Top Hits/);
  });

  test('an offline API tells one story — the notice says why, the hero stops promising songs', async ({
    page,
  }) => {
    // The capabilities call answers "search is off, and here is why" —
    // the hero under the notice used to keep advertising "Millions of
    // songs, free", a contradiction on one screen.
    await page.route('**/api/music/capabilities', (route) =>
      route.fulfill({ json: { search: false, reason: 'no upstream credentials in this build' } }),
    );
    await page.goto('/');
    await openPlayer(page);

    // The player lands on Home — the honest line rides there too.
    await expect(page.locator('#mpHomeEmpty')).toBeVisible();
    await expect(page.locator('#mpHomeEmptyText')).toContainText(
      'favorites and ambience still work',
    );

    // The same story on the Search view: the notice says why, the hero
    // stops promising songs.
    await page.locator('#mpNavSearch').click();
    await expect(page.locator('#mpSearchNotice')).toBeVisible();
    await expect(page.locator('#mpSearchNotice')).toHaveText(
      'no upstream credentials in this build',
    );
    await expect(page.locator('#mpSearchIdle .mp-search-idle-sub')).toHaveText(
      'Search is offline here — favorites and your playlists still work.',
    );
    await expect(page.locator('#mpSearchIdle .mp-search-idle-sub')).not.toContainText('Millions');
    // The example chips hide too — every one of them would just fail.
    await expect(page.locator('#mpSearchSuggest')).toBeHidden();

    // And the plain hero comes back when the API does: re-stub on, reopen.
    await page.unroute('**/api/music/capabilities');
    await page.route('**/api/music/capabilities', (route) =>
      route.fulfill({ json: { search: true } }),
    );
    await page.keyboard.press('Escape');
    await expect(page.locator('#musicPlayerModal')).not.toHaveClass(/in/);
    await openPlayer(page);
    // The reload-free reopen lands on Home again (the landing view) —
    // switch to Search for the hero assertions.
    await page.locator('#mpNavSearch').click();
    await expect(page.locator('#mpSearchNotice')).toBeHidden();
    await expect(page.locator('#mpSearchIdle .mp-search-idle-sub')).toContainText(
      'Songs, artists, or albums',
    );
    await expect(page.locator('#mpSearchSuggest')).toBeVisible();
  });

  test('a suggestion chip runs the search it names', async ({ page }) => {
    // The chips replace the old marketing hero: one click fills the box
    // and runs the same search path typing takes.
    await page.route('**/api/music/capabilities', (route) =>
      route.fulfill({ json: { search: true, resolve: true } }),
    );
    await page.route('**/api/music/popular', (route) => route.fulfill({ json: { playlists: [] } }));
    await page.route('**/api/music/search**', (route) =>
      route.fulfill({ json: { tracks: [CHIP_TRACK] } }),
    );
    await page.goto('/');
    await openPlayer(page);

    // The player lands on Home — the chips live in Search.
    await page.locator('#mpNavSearch').click();
    await page.locator('.mp-search-suggest-item', { hasText: 'jazz focus' }).click();
    await expect(page.locator('#mpSearchInput')).toHaveValue('jazz focus');
    await expect(page.locator('#mpResultsList .sp-row')).toHaveCount(1);
    await expect(page.locator('#mpResultsList .sp-row').first()).toContainText('Blue in Green');
  });

  test('an empty catalog search offers a skip — and the skip never names the machinery', async ({
    page,
  }) => {
    // No catalog is infinite: niche and regional tracks miss it. The
    // empty state then offers ONE quiet action; the answer comes from
    // the server's direct-search path, and the UI copy stays clean —
    // no backends, no tools, no internals.
    await page.route('**/api/music/capabilities', (route) =>
      route.fulfill({ json: { search: true, resolve: true } }),
    );
    await page.route('**/api/music/popular', (route) => route.fulfill({ json: { playlists: [] } }));
    await page.route('**/api/music/search**', (route) => route.fulfill({ json: { tracks: [] } }));
    await page.route('**/api/music/direct-search**', (route) =>
      route.fulfill({ json: { tracks: [CHIP_TRACK] } }),
    );
    await page.goto('/');
    await openPlayer(page);

    await page.locator('#mpNavSearch').click();
    await page.locator('#mpSearchInput').fill('ultra obscure song');
    await expect(page.locator('#mpResultsEmpty')).toBeVisible();
    await expect(page.locator('#mpResultsEmptyText')).toContainText('Nothing found for');
    await expect(page.locator('#mpResultsSkip')).toBeVisible();
    await expect(page.locator('#mpResultsSkip')).toHaveText('Search by title instead');

    await page.locator('#mpResultsSkip').click();
    await expect(page.locator('#mpResultsList .sp-row')).toHaveCount(1);
    await expect(page.locator('#mpResultsList .sp-row').first()).toContainText('Blue in Green');

    // The whole player surface stays quiet about what it uses.
    const playerText = await page.locator('#musicPlayerModal').innerText();
    expect(playerText).not.toMatch(/yt-dlp|youtube|spotify connect|connect spotify/i);
  });

  test('favoriting an ambience track fills its heart everywhere it renders', async ({ page }) => {
    await page.goto('/');
    await openPlayer(page);

    // Ambience rows render without any network — the heart contract can be
    // pinned here: click fills, the re-render KEEPS it filled (the old
    // refreshRowHearts selector matched nothing, so every list re-rendered
    // with empty hearts — in Favorites a click on the wrongly-empty heart
    // removed the favorite).
    await page.locator('#mpNavAmbience').click();
    const row = page.locator('#mpAmbienceList .sp-row').first();
    await expect(row).toBeVisible();
    const heart = row.locator('[data-like]');
    await expect(heart).toHaveAttribute('aria-pressed', 'false');

    await heart.click();
    await expect(heart).toHaveAttribute('aria-pressed', 'true');
    await expect(heart).toHaveClass(/is-fav/);

    // The favorites view renders from the library — the persisted state
    // must show as a filled heart there too.
    await page.locator('#mpNavFavorites').click();
    const favRow = page.locator('#mpFavoritesList .sp-row').first();
    await expect(favRow).toBeVisible();
    await expect(favRow.locator('[data-like]')).toHaveAttribute('aria-pressed', 'true');

    // Clicking the (now filled) heart in Favorites removes it again.
    await favRow.locator('[data-like]').click();
    await expect(page.locator('#mpFavoritesEmpty')).toBeVisible();
  });

  test('playlists: create from the hub, save a song from the ⋯ menu, rename, delete', async ({
    page,
  }) => {
    await page.route('**/api/music/capabilities', (route) =>
      route.fulfill({ json: { search: true, resolve: true } }),
    );
    await page.route('**/api/music/search*', (route) =>
      route.fulfill({ json: { tracks: [CHIP_TRACK, CHIP_TRACK_2] } }),
    );
    await page.goto('/');
    await openPlayer(page);

    // Search so two song rows exist.
    await page.locator('#mpNavSearch').click();
    await page.locator('#mpSearchInput').fill('kind of blue');
    await expect(page.locator('#mpResultsList .sp-row')).toHaveCount(2);

    // The ⋯ menu is the playlists menu now: open it, open the picker,
    // create a playlist straight from it — the track lands inside.
    await page.locator('#mpResultsList .sp-row').first().locator('[data-menu]').click();
    await expect(page.locator('.mp-row-menu-item', { hasText: 'Save to playlist' })).toBeVisible();
    await page.locator('.mp-row-menu-item', { hasText: 'Save to playlist' }).click();
    await expect(page.locator('.mp-row-menu-none')).toHaveText('No playlists yet.');
    await page.locator('.mp-row-menu-item', { hasText: 'New playlist' }).click();
    await page.locator('.vz-dialog-input').fill('Deep focus');
    await page.locator('.vz-dialog-confirm').click();

    // The hub lists it; the tile opens the detail with the saved row.
    await page.locator('#mpNavPlaylist').click();
    const tile = page.locator('.mp-playlist-tile', { hasText: 'Deep focus' });
    await expect(tile).toHaveCount(1);
    await tile.click();
    await expect(page.locator('#mpPlaylistDetail')).toBeVisible();
    await expect(page.locator('#mpPlaylistName')).toHaveText('Deep focus');
    await expect(page.locator('#mpLocalPlaylistList .sp-row')).toHaveCount(1);
    await expect(page.locator('#mpLocalPlaylistList .sp-row').first()).toContainText(
      'Blue in Green',
    );

    // The second song saves through the picker — the row it goes to shows
    // unchecked (not there yet), and the count climbs after the pick.
    await page.locator('#mpNavSearch').click();
    await expect(page.locator('#mpResultsList .sp-row')).toHaveCount(2);
    await page.locator('#mpResultsList .sp-row').nth(1).locator('[data-menu]').click();
    await page.locator('.mp-row-menu-item', { hasText: 'Save to playlist' }).click();
    const pickerRow = page.locator('.mp-row-menu-item[data-action="playlist-add"]', {
      hasText: 'Deep focus',
    });
    await expect(pickerRow).toBeVisible();
    await expect(pickerRow).not.toHaveClass(/is-checked/);
    await pickerRow.click();

    // Back to Playlists: the detail is exactly where the user left it —
    // the view keeps the user's place like every other view here.
    await page.locator('#mpNavPlaylist').click();
    await expect(page.locator('#mpPlaylistDetail')).toBeVisible();
    await expect(page.locator('#mpLocalPlaylistList .sp-row')).toHaveCount(2);
    // The count carries its total runtime too (the honest-durations work):
    // two 337s tracks are 11 minutes together.
    await expect(page.locator('#mpPlaylistCount')).toHaveText('2 songs · 11 min');

    // The hub tile mirrors the same count; reopening goes back to detail.
    await page.locator('#mpPlaylistBack').click();
    await expect(page.locator('.mp-playlist-tile', { hasText: 'Deep focus' })).toContainText(
      '2 songs',
    );
    await page.locator('.mp-playlist-tile', { hasText: 'Deep focus' }).click();

    // Rename from the detail header's overflow menu.
    await expect(page.locator('#mpPlaylistMoreBtn')).toBeVisible();
    await page.locator('#mpPlaylistMoreBtn').click();
    await expect(page.locator('#mpPlaylistRename')).toBeVisible();
    await page.locator('#mpPlaylistRename').click();
    await page.locator('.vz-dialog-input').fill('Night drive');
    await page.locator('.vz-dialog-confirm').click();
    await expect(page.locator('#mpPlaylistName')).toHaveText('Night drive');

    // Delete returns to the hub, empty again.
    await page.locator('#mpPlaylistMoreBtn').click();
    await expect(page.locator('#mpPlaylistDelete')).toBeVisible();
    await page.locator('#mpPlaylistDelete').click();
    await expect(page.locator('#mpPlaylistHub')).toBeVisible();
    await expect(page.locator('#mpPlaylistsEmpty')).toBeVisible();
  });

  test('a Home playlist pins into Playlists, plays from there, and unpins', async ({ page }) => {
    await page.route('**/api/music/capabilities', (route) =>
      route.fulfill({ json: { search: true, resolve: true } }),
    );
    await page.route('**/api/music/popular', (route) =>
      route.fulfill({
        json: { playlists: [popularPlaylist('p1', "Today's Top Hits", ['t1', 't2'])] },
      }),
    );
    await page.goto('/');
    await openPlayer(page);

    // Pin from the card.
    const pin = page.locator('[data-pin-playlist="p1"]');
    await expect(pin).toHaveAttribute('aria-pressed', 'false');
    await pin.click();
    await expect(pin).toHaveAttribute('aria-pressed', 'true');

    // The hub shows it as pinned, with its tracks playable locally.
    await page.locator('#mpNavPlaylist').click();
    const tile = page.locator('.mp-playlist-tile.is-pinned', { hasText: "Today's Top Hits" });
    await expect(tile).toContainText('Pinned · 2 songs');
    await tile.click();
    await expect(page.locator('#mpLocalPlaylistList .sp-row')).toHaveCount(2);
    // A pinned playlist unpins instead of renaming/deleting.
    await expect(page.locator('#mpPlaylistMoreBtn')).toBeVisible();
    await page.locator('#mpPlaylistMoreBtn').click();
    await expect(page.locator('#mpPlaylistUnpin')).toBeVisible();
    await expect(page.locator('#mpPlaylistRename')).toBeHidden();
    await expect(page.locator('#mpPlaylistDelete')).toBeHidden();
    await page.locator('#mpPlaylistUnpin').click();
    await expect(page.locator('#mpPlaylistsEmpty')).toBeVisible();

    // Back on Home the card reads unpinned again.
    await page.locator('#mpNavHome').click();
    await expect(page.locator('[data-pin-playlist="p1"]')).toHaveAttribute('aria-pressed', 'false');
  });

  test('the sidebar switches home → favorites → ambience → queue → search and back', async ({
    page,
  }) => {
    await page.goto('/');
    await openPlayer(page);

    await expect(page.locator('#mpView-home')).toBeVisible();

    await page.locator('#mpNavFavorites').click();
    await expect(page.locator('#mpView-favorites')).toBeVisible();
    await expect(page.locator('#mpView-search')).toBeHidden();
    await expect(page.locator('#mpFavoritesEmpty')).toBeVisible();

    await page.locator('#mpNavPlaylist').click();
    await expect(page.locator('#mpView-playlist')).toBeVisible();
    // A fresh profile opens the hub — no playlists yet, so the empty state
    // points at the two ways in (create here, or pin from Home).
    await expect(page.locator('#mpPlaylistHub')).toBeVisible();
    await expect(page.locator('#mpPlaylistsEmpty')).toBeVisible();
    await expect(page.locator('#mpPlaylistDetail')).toBeHidden();
    await expect(page.locator('#mpPlaylistNew')).toBeVisible();

    await page.locator('#mpNavAmbience').click();
    await expect(page.locator('#mpView-ambience')).toBeVisible();
    // The twelve bundled sounds, as plain track rows.
    await expect(page.locator('#mpAmbienceList .sp-row')).toHaveCount(12);
    await expect(page.locator('#mpAmbienceList .sp-row').first()).toContainText('Rain');

    await page.locator('#mpNavQueue').click();
    await expect(page.locator('#mpView-queue')).toBeVisible();
    await expect(page.locator('#mpQueueEmpty')).toBeVisible();
    await expect(page.locator('#mpQueueClear')).toBeHidden(); // nothing to clear

    await page.locator('#mpNavSearch').click();
    await expect(page.locator('#mpView-search')).toBeVisible();
  });

  test('the last open view survives a reload through the real storage path', async ({ page }) => {
    await page.goto('/');
    await openPlayer(page);

    await page.locator('#mpNavQueue').click();
    await expect(page.locator('#mpView-queue')).toBeVisible();
    // Await the reload and prove we're on the fresh document before
    // clicking again — an unawaited reload lets the next click land on the
    // old page (modal already open → no-op) and the new page never sees it.
    await page.reload();
    await expect(page.locator('#musicPlayerModal')).not.toHaveClass(/in/);

    // The modal does not auto-reopen after a reload — open it and land
    // where the user left off.
    await openPlayer(page);
    await expect(page.locator('#mpView-queue')).toBeVisible();
    await expect(page.locator('#mpNavQueue')).toHaveAttribute('aria-selected', 'true');
  });

  test('the debug probe reports a resting player', async ({ page }) => {
    await page.goto('/');
    // The player engine is a lazy chunk — the probe exists once the
    // player has been opened (see initMusicSubsystem in src/app.ts).
    await openPlayer(page);
    const snapshot = await page.evaluate(() =>
      (window as unknown as { __musicProbe: () => Record<string, unknown> }).__musicProbe(),
    );
    expect(snapshot).toMatchObject({
      source: 'none',
      freeIndex: -1,
      freeQueueLength: 0,
      shuffle: false,
      repeat: 'off',
    });
  });
});
