import { test } from "node:test";
import assert from "node:assert/strict";
import { episodePanels } from "../src/web/episodeMenu.js";

const labels = {
  episodes: "Episodes", seasons: "Seasons", watched: "Watched", unreleased: "Unreleased",
  playing: "Playing", loading: "Loading", failed: "Failed", empty: "Empty",
};
const seasons = [{ number: 1, label: "Season 1" }, { number: 2, label: "Season 2" }];
const build = (overrides = {}) => episodePanels({
  labels, seasons: [], season: 1, playingSeason: 1, episodes: [], current: 2,
  isWatched: (ep) => ep.episode_number === 1,
  isUnreleased: (ep) => ep.episode_number === 3,
  onOpen: () => {}, onSeason: () => {}, onPick: () => {},
  ...overrides,
});
const summary = (items) => items.map(({ key, label, detail, selected, disabled, submenu, next }) =>
  Object.fromEntries(Object.entries({ key, label, detail, selected, disabled, submenu, next })
    .filter(([, value]) => value !== undefined)));

test("no episode list for one season with a single episode or none", () => {
  assert.equal(build({ episodes: null }), null);
  assert.equal(build({ episodes: [] }), null);
  assert.equal(build({ episodes: [{ episode_number: 1 }] }), null);
  assert.equal(build({ seasons: [seasons[0]], episodes: [{ episode_number: 1 }] }), null);
});

test("one season: episodes only, the one playing marked, watched and unreleased", () => {
  const panels = build({ episodes: [
    { episode_number: 1, name: "Pilot" },
    { episode_number: 2, name: "Second" },
    { episode_number: 3 },
  ] });
  assert.equal(panels.length, 1);
  assert.equal(panels[0].id, "episodes");
  assert.equal(panels[0].status, undefined);
  assert.deepEqual(summary(panels[0].items), [
    { key: "e1", label: "1. Pilot", detail: "Watched", selected: false, disabled: false },
    { key: "e2", label: "2. Second", selected: true, disabled: false },
    { key: "e3", label: "3", detail: "Unreleased", selected: false, disabled: true },
  ]);
});

test("several seasons: a season row opens the season list, which leads back to episodes", () => {
  const chosen = [];
  const [episodes, seasonList] = build({
    seasons, season: 2, playingSeason: 1, current: null,
    episodes: [{ episode_number: 1 }, { episode_number: 2 }],
    onSeason: (number) => chosen.push(number),
  });
  assert.deepEqual(summary(episodes.items)[0], { key: "season", label: "Season 2", submenu: "seasons" });
  assert.equal(episodes.items.filter((item) => item.selected).length, 0);
  assert.equal(seasonList.parent, "episodes");
  assert.deepEqual(summary(seasonList.items), [
    { key: "s1", label: "Season 1", detail: "Playing", selected: false, next: "episodes" },
    { key: "s2", label: "Season 2", selected: true, next: "episodes" },
  ]);
  seasonList.items[0].onSelect();
  assert.deepEqual(chosen, [1]);
});

test("several seasons show the list even for a one-episode season, with load status", () => {
  const loading = build({ seasons, episodes: null });
  assert.equal(loading[0].status, "Loading");
  assert.deepEqual(summary(loading[0].items), [{ key: "season", label: "Season 1", submenu: "seasons" }]);
  assert.equal(build({ seasons, episodes: [], failed: true })[0].status, "Failed");
  assert.equal(build({ seasons, episodes: [] })[0].status, "Empty");
  assert.equal(build({ seasons, episodes: [{ episode_number: 1 }] })[0].status, undefined);
  assert.equal(build({ seasons, episodes: [{ episode_number: 1 }] })[0].items.length, 2);
});

test("choosing an episode plays that episode", () => {
  const picked = [];
  const episodes = [{ episode_number: 1 }, { episode_number: 2 }];
  build({ episodes, onPick: (ep) => picked.push(ep) })[0].items[0].onSelect();
  assert.deepEqual(picked, [episodes[0]]);
});

test("the episode list is busy only while its season loads", () => {
  const busy = (episodes, failed) => episodePanels({
    labels: {}, seasons: [{ number: 1, label: "1" }, { number: 2, label: "2" }], season: 1, episodes, failed,
    isWatched: () => false, isUnreleased: () => false,
  })[0].busy;
  assert.equal(busy(null), true);
  assert.equal(busy(null, true), false);
  assert.equal(busy([]), false);
});
