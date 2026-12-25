// The browser player from one episode to the next: retry, and late subtitles.
import { window } from "./dom.mjs";
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";

const { createElement: h } = await import("react");
const { act, render, screen, fireEvent, cleanup } = await import("@testing-library/react");
await import("../src/i18n.js");

// Answers to the subtitle requests are held until the test gives them
let answer = {};
const held = (name) => () => new Promise((resolve) => { answer[name] = resolve; });
window.electron = {
  onPlayQueue() {}, offPlayQueue() {}, onHiAnimeProgress: () => () => {},
  secureGet: async () => "key", secureSet() {},
  searchSubtitles: held("search"), getSubtitleUrl: held("url"),
};
const { default: BrowserMediaPlayer } = await import("../src/components/BrowserMediaPlayer.jsx");

let fail = false;
let hold = false;
globalThis.fetch = async (url, options) => {
  if (url !== "/api/play/hianime") return Response.json({});
  if (hold) return new Promise(() => {});
  if (fail) return Response.json({ error: "Not found" }, { status: 422 });
  const { episodeNumber } = JSON.parse(options.body).args;
  return Response.json({
    streamId: `s${episodeNumber}`, src: `http://localhost/${episodeNumber}.mp4`, kind: "mp4",
    external: "http://localhost/x", subtitles: [{ src: `/s/${episodeNumber}.vtt`, lang: "en" }],
  });
};
afterEach(() => { cleanup(); fail = false; hold = false; answer = {}; });

const episode = (number) => h(BrowserMediaPlayer, {
  itemId: 1, title: "Show", mediaType: "tv", anime: true, anilistId: 1, season: 1, episode: number, dubMode: "sub",
  progressKey: `k${number}`, watchedThreshold: 120, onClose() {},
});
const settle = () => act(() => new Promise((resolve) => { setTimeout(resolve, 20); }));
const tracks = () => [...document.querySelectorAll("track")].map((element) => element.getAttribute("src"));
const row = (name) => screen.getByRole("menuitem", { name });
const openSearch = () => {
  fireEvent.click(screen.getByRole("button", { name: "Options" }));
  fireEvent.click(row(/Find subtitles/));
};
const found = { ok: true, results: [{ file_id: "f1", release: "Episode 1 release", language: "en" }] };

test("retrying a next episode that failed doesn't play the last one again", async () => {
  const { rerender } = render(episode(1));
  await settle();
  assert.deepEqual(tracks(), ["/s/1.vtt"]);
  fail = true;
  rerender(episode(2));
  // Until it fails, the last video stays up
  assert.deepEqual(tracks(), ["/s/1.vtt"]);
  await settle();
  hold = true;
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  await settle();
  assert.equal(document.querySelector("video") === null, true);
});

test("a subtitle picked for one episode isn't added to the next", async () => {
  const { rerender } = render(episode(1));
  await settle();
  openSearch();
  await settle();
  answer.search(found);
  await settle();
  fireEvent.click(screen.getByRole("menuitemradio", { name: /Episode 1 release/ }));
  rerender(episode(2));
  await settle();
  answer.url({ ok: true, url: "https://example.com/1.srt" });
  await settle();
  assert.deepEqual(tracks(), ["/s/2.vtt"]);
});

test("a subtitle picked for the episode playing is added", async () => {
  render(episode(1));
  await settle();
  openSearch();
  await settle();
  answer.search(found);
  await settle();
  fireEvent.click(screen.getByRole("menuitemradio", { name: /Episode 1 release/ }));
  await settle();
  answer.url({ ok: true, url: "https://example.com/1.srt" });
  await settle();
  assert.equal(tracks().length, 2);
});

for (const [name, late] of [
  ["results", () => found],
  ["errors", () => ({ ok: false, error: "Late error" })],
  ["failures", () => Promise.reject(new Error("Late error"))],
]) {
  test(`late search ${name} for one episode don't show for the next`, async () => {
    const { rerender } = render(episode(1));
    await settle();
    openSearch();
    await settle();
    rerender(episode(2));
    await settle();
    answer.search(late());
    await settle();
    assert.equal(screen.queryByText(/Episode 1 release|Late error/) === null, true);
  });
}
