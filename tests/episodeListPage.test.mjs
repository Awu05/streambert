// The TV page with the player's episode and season lists, in jsdom: TMDB and
// the stream server are faked, everything between them is the real code.
import { window } from "./dom.mjs";
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";

const { createElement: h } = await import("react");
const { act, render, screen, fireEvent, cleanup, within, waitFor } = await import("@testing-library/react");

const episodesOf = (season, count) => Array.from({ length: count }, (_, i) => ({
  episode_number: i + 1, season_number: season, name: `S${season} Ep${i + 1}`, air_date: "2020-01-01",
}));

let failSeason2 = 0; // TMDB answers season 2 with an error this many times
let resolved = [];
function respond(body, status = 200) {
  return Promise.resolve(new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } }));
}
// Requests not answered and acted on yet: see settle()
const pending = new Set();
globalThis.fetch = (input, init) => {
  const request = answer(input, init);
  pending.add(request);
  void request.finally(() => pending.delete(request));
  return request;
};
function answer(input, init) {
  const url = new URL(String(input), "http://localhost/");
  if (url.hostname === "api.themoviedb.org") {
    const path = url.pathname.replace(/^\/3/, "");
    if (path === "/tv/100") {
      return respond({ id: 100, name: "Show", first_air_date: "2020-01-01", genres: [], seasons: [
        { season_number: 1, episode_count: 3, name: "Season 1" },
        { season_number: 2, episode_count: 2, name: "Season 2" },
      ] });
    }
    if (path === "/tv/100/season/1") return respond({ episodes: episodesOf(1, 3) });
    if (path === "/tv/100/season/2") {
      if (failSeason2 > 0) {
        failSeason2--;
        return respond({ status_message: "nope" }, 500);
      }
      return respond({ episodes: episodesOf(2, 2) });
    }
    if (path.endsWith("/external_ids")) return respond({ imdb_id: "tt100" });
    return respond({ results: [] });
  }
  if (url.pathname === "/api/play/resolve") {
    const body = JSON.parse(init.body);
    resolved.push({ season: body.season, episode: body.episode });
    return respond({ src: "http://localhost/video.mp4", kind: "mp4", subtitles: [], streamId: `st${resolved.length}` });
  }
  return respond({});
}
window.fetch = globalThis.fetch;

const noop = () => {};
window.electron = new Proxy({ isWeb: true }, {
  get: (target, key) => (key in target ? target[key] : typeof key === "string" && /^(on|off|get|query|search)/.test(key)
    ? () => (key.startsWith("on") ? 1 : Promise.resolve(undefined)) : undefined),
});
await import("../src/i18n.js");
const { default: TVPage } = await import("../src/pages/TVPage.jsx");

beforeEach(() => {
  failSeason2 = 0;
  resolved = [];
  window.localStorage.clear();
});
// Waits until no request is in flight and React has applied the answers
// (two quiet turns in a row: an answer can start the next request).
async function settle() {
  for (let quiet = 0; quiet < 2;) {
    await act(() => new Promise((done) => setTimeout(done, 0)));
    quiet = pending.size ? 0 : quiet + 1;
  }
}
afterEach(async () => {
  await settle();
  cleanup();
});

async function renderPage(item = {}) {
  const history = [];
  render(h(TVPage, {
    item: { id: 100, name: "Show", media_type: "tv", ...item }, apiKey: `key-${Math.random()}`,
    playerSettings: {}, onSave: noop, isSaved: false, onHistory: (entry) => history.push(entry),
    progress: {}, saveProgress: noop, onBack: noop, onSettings: noop, onDownloadStarted: noop,
    watched: {}, onMarkWatched: noop, onMarkUnwatched: noop, downloads: [], onGoToDownloads: noop,
    onEpisodeChange: noop, onSelect: noop, onUnwatch: noop, onAutoPlayed: noop,
  }));
  // Let the page finish loading (details, season, trailer…) before acting
  await settle();
  return history;
}
// Clicks and keys in an async act(), so answers they start (even cached
// ones, a microtask later) are applied before the test goes on
const click = (element) => act(async () => { fireEvent.click(element); });
const press = (key) => act(async () => { fireEvent.keyDown(document.activeElement, { key }); });
const player = () => document.querySelector("[data-web-player]");
const panel = () => document.querySelector(".web-player-panel");
const lastResolved = () => resolved[resolved.length - 1];

async function playFromPage(name) {
  await click(await screen.findByText(name));
  await waitFor(() => assert.ok(player(), "player shows"));
}
async function openSeason(label) {
  if (!panel()) await click(screen.getByRole("button", { name: "Episodes" }));
  await click(within(panel()).getByRole("menuitem", { name: /^(Season|Specials)/ }));
  await click(within(panel()).getByRole("menuitemradio", { name: new RegExp(label) }));
}
async function pickInPlayer(label) {
  await click(await within(panel()).findByRole("menuitemradio", { name: new RegExp(label) }));
}

test("an episode from another season plays without closing the player", async () => {
  const history = await renderPage();
  await playFromPage("S1 Ep1");
  const shownPlayer = player();
  assert.deepEqual(lastResolved(), { season: 1, episode: 1 });

  await openSeason("Season 2");
  await pickInPlayer("1. S2 Ep1");

  await waitFor(() => assert.deepEqual(lastResolved(), { season: 2, episode: 1 }));
  // The same player stayed up the whole time
  assert.equal(player(), shownPlayer);
  assert.equal(panel(), null);
  assert.deepEqual(history.map(({ season, episode }) => ({ season, episode })),
    [{ season: 1, episode: 1 }, { season: 2, episode: 1 }]);
  // The page moved to that season too
  await waitFor(() => assert.match(screen.getByRole("button", { name: /Season 2/, hidden: true }).className, /active/));
  // and its episode list is the new season's, with the episode playing marked
  await click(screen.getByRole("button", { name: "Episodes" }));
  const current = await within(panel()).findByRole("menuitemradio", { name: /1\. S2 Ep1/ });
  assert.equal(current.getAttribute("aria-checked"), "true");
  assert.equal(player(), shownPlayer);
});

test("a Continue Watching episode isn't picked again over the one chosen in the player", async () => {
  await renderPage({ season: 1, episode: 2 });
  await playFromPage("S1 Ep2");
  await openSeason("Season 2");
  await pickInPlayer("1. S2 Ep1");
  await waitFor(() => assert.deepEqual(lastResolved(), { season: 2, episode: 1 }));

  // Back to the Continue Watching season, a different episode
  await openSeason("Season 1");
  await pickInPlayer("3. S1 Ep3");
  await waitFor(() => assert.deepEqual(lastResolved(), { season: 1, episode: 3 }));
  // Once season 1's list is back on the page (where Continue Watching would
  // pick episode 2), episode 3 is still the one playing
  await settle();
  const card = (name) => screen.getByText(name).closest(".episode-card");
  assert.match(card("S1 Ep3").className, /\bplaying\b/);
  assert.doesNotMatch(card("S1 Ep2").className, /\bplaying\b/);
  assert.deepEqual(lastResolved(), { season: 1, episode: 3 });
  assert.ok(player());
});

test("a season that failed to load says so and loads when chosen again", async () => {
  failSeason2 = 1;
  await renderPage();
  await playFromPage("S1 Ep1");
  await openSeason("Season 2");
  await within(panel()).findByText("Couldn't load this season's episodes.");
  assert.equal(within(panel()).queryByRole("menuitemradio"), null);

  await openSeason("Season 2");
  await within(panel()).findByRole("menuitemradio", { name: /1\. S2 Ep1/ });
  assert.equal(within(panel()).queryByText("Couldn't load this season's episodes."), null);
});

test("reopening the list starts at the season playing", async () => {
  await renderPage();
  await playFromPage("S1 Ep1");
  await openSeason("Season 2");
  await within(panel()).findByRole("menuitemradio", { name: /S2 Ep1/ });
  await press("Escape");
  assert.equal(panel(), null);

  await click(screen.getByRole("button", { name: "Episodes" }));
  assert.ok(within(panel()).getByRole("menuitem", { name: /Season 1/ }));
  assert.ok(within(panel()).getByRole("menuitemradio", { name: /S1 Ep1/ }));
});

test("changing season on the page still closes the player", async () => {
  await renderPage();
  await playFromPage("S1 Ep1");
  await click(screen.getByRole("button", { name: /Season 2/, hidden: true }));
  await waitFor(() => assert.equal(player(), null));
});
