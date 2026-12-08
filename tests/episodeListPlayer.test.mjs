// The player's Episodes button and lists, rendered in jsdom.
import { window } from "./dom.mjs";
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";

const { createElement: h } = await import("react");
const { act, render, screen, fireEvent, cleanup, within } = await import("@testing-library/react");
await import("../src/i18n.js");
const { default: WebPlayer } = await import("../src/components/WebPlayer.jsx");
const { episodePanels } = await import("../src/web/episodeMenu.js");
const { installAndroidBack } = await import("../src/web/androidApp.js");

afterEach(() => {
  cleanup();
  delete window.StreambertAndroid;
  delete window.streambertAndroidBack;
});

const labels = {
  episodes: "Episodes", seasons: "Seasons", watched: "Watched", unreleased: "Unreleased",
  playing: "Playing", loading: "Loading", failed: "Failed", empty: "Empty",
};
const episodes = [
  { episode_number: 1, name: "Pilot" },
  { episode_number: 2, name: "Second" },
  { episode_number: 3, name: "Third" },
];

function setup({ seasons = [], calls = { picked: [], seasons: [] } } = {}) {
  const panels = episodePanels({
    labels, seasons, season: 1, playingSeason: 1, episodes, current: 2,
    isWatched: () => false, isUnreleased: (ep) => ep.episode_number === 3,
    onOpen: () => {}, onSeason: (number) => calls.seasons.push(number), onPick: (ep) => calls.picked.push(ep),
  });
  render(h(WebPlayer, {
    src: "http://localhost/video.mp4", kind: "mp4", streamId: "s", startAt: 0, title: "Show",
    onClose: () => { calls.closed = true; }, episodePanels: panels,
    menus: [{ id: "download", label: "Download", onSelect() {} }],
  }));
  return calls;
}
const panel = () => document.querySelector('.web-player-panel');
const escape = () => fireEvent.keyDown(document.activeElement, { key: "Escape" });

test("no Episodes button without an episode list", () => {
  render(h(WebPlayer, { src: "http://localhost/v.mp4", kind: "mp4", streamId: "s", startAt: 0, title: "Show", onClose() {} }));
  assert.equal(screen.queryByRole("button", { name: "Episodes" }), null);
});

test("Episodes opens the list at the episode playing; picking another plays it and closes", () => {
  const calls = setup();
  const button = screen.getByRole("button", { name: "Episodes" });
  fireEvent.click(button);
  const list = within(panel());
  assert.equal(panel().getAttribute("aria-label"), "Episodes");
  assert.equal(document.activeElement, list.getByRole("menuitemradio", { name: /2\. Second/ }));
  assert.equal(button.getAttribute("aria-expanded"), "true");
  // Options stays closed while the episode list is open
  assert.equal(screen.getByRole("button", { name: "Options" }).getAttribute("aria-expanded"), "false");
  // The unreleased episode can't be chosen
  assert.equal(list.getByRole("menuitemradio", { name: /Third/ }).disabled, true);

  fireEvent.click(list.getByRole("menuitemradio", { name: /Pilot/ }));
  assert.deepEqual(calls.picked.map((ep) => ep.episode_number), [1]);
  assert.equal(panel(), null);
  assert.equal(document.activeElement, button);
});

test("choosing the episode playing does nothing", () => {
  const calls = setup();
  fireEvent.click(screen.getByRole("button", { name: "Episodes" }));
  fireEvent.click(within(panel()).getByRole("menuitemradio", { name: /Second/ }));
  assert.deepEqual(calls.picked, []);
  assert.notEqual(panel(), null);
});

const seasons = [{ number: 1, label: "Season 1" }, { number: 2, label: "Season 2" }];

test("the season row opens the season list; a season leads back to the episodes", () => {
  const calls = setup({ seasons });
  fireEvent.click(screen.getByRole("button", { name: "Episodes" }));
  fireEvent.click(within(panel()).getByRole("menuitem", { name: /Season 1/ }));
  assert.equal(panel().getAttribute("aria-label"), "Seasons");
  // Starts at the season shown
  assert.equal(document.activeElement, within(panel()).getByRole("menuitemradio", { name: /Season 1/ }));

  fireEvent.click(within(panel()).getByRole("menuitemradio", { name: /Season 2/ }));
  assert.deepEqual(calls.seasons, [2]);
  assert.equal(panel().getAttribute("aria-label"), "Episodes");
  // Focus returns to the season row
  assert.equal(document.activeElement, within(panel()).getByRole("menuitem", { name: /Season 1/ }));
});

test("choosing the season shown again runs it again (a failed load retries)", () => {
  const calls = setup({ seasons });
  fireEvent.click(screen.getByRole("button", { name: "Episodes" }));
  fireEvent.click(within(panel()).getByRole("menuitem", { name: /Season 1/ }));
  fireEvent.click(within(panel()).getByRole("menuitemradio", { name: /Season 1/ }));
  assert.deepEqual(calls.seasons, [1]);
  assert.equal(panel().getAttribute("aria-label"), "Episodes");
});

test("Back steps from seasons to episodes, then closes the list (not the player)", () => {
  const calls = setup({ seasons });
  fireEvent.click(screen.getByRole("button", { name: "Episodes" }));
  fireEvent.click(within(panel()).getByRole("menuitem", { name: /Season 1/ }));
  escape();
  assert.equal(panel().getAttribute("aria-label"), "Episodes");
  escape();
  assert.equal(panel(), null);
  assert.equal(document.activeElement, screen.getByRole("button", { name: "Episodes" }));
  assert.equal(calls.closed, undefined);
});

test("the Android app's Back button steps through the lists the same way", () => {
  window.StreambertAndroid = { postMessage() {} };
  installAndroidBack();
  const calls = setup({ seasons });
  fireEvent.click(screen.getByRole("button", { name: "Episodes" }));
  fireEvent.click(within(panel()).getByRole("menuitem", { name: /Season 1/ }));
  let handled;
  act(() => { handled = window.streambertAndroidBack(); });
  assert.equal(handled, true);
  assert.equal(panel().getAttribute("aria-label"), "Episodes");
  // In full screen the app asks only for overlays and panels to close
  act(() => { handled = window.streambertAndroidBack.dismissOverlay(); });
  assert.equal(handled, true);
  assert.equal(panel(), null);
  assert.equal(calls.closed, undefined);
});
