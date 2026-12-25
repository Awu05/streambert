// Which subtitles are on in the browser player, and that the choice outlives
// the player, which the error screen replaces.
import { window } from "./dom.mjs";
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";

const { createElement: h } = await import("react");
const { render, screen, fireEvent, cleanup, waitFor } = await import("@testing-library/react");
await import("../src/i18n.js");
window.electron = { onPlayQueue() {}, offPlayQueue() {}, onHiAnimeProgress: () => () => {} };
const { storage, STORAGE_KEYS } = await import("../src/utils/storage.js");
const { webSourceChoices } = await import("../src/utils/api.js");
const { default: BrowserMediaPlayer } = await import("../src/components/BrowserMediaPlayer.jsx");

let streams = 0;
let languages = ["en"];
globalThis.fetch = async (url) => Response.json(url.startsWith("/api/play/") ? {
  streamId: `s${++streams}`, src: `http://localhost/${streams}.mp4`, kind: "mp4", external: "http://localhost/x",
  subtitles: languages.map((lang) => ({ src: `/s/${streams}/${lang}.vtt`, lang })),
} : {});
afterEach(() => { cleanup(); storage.remove(STORAGE_KEYS.SUBTITLE_LANG); languages = ["en"]; });

const captions = () => screen.findByRole("button", { name: "Closed captions" });
const pressed = async () => (await captions()).getAttribute("aria-pressed");

test("subtitles turned off stay off when the stream fails and is retried", async () => {
  render(h(BrowserMediaPlayer, {
    itemId: 1, title: "Show", mediaType: "tv", anime: true, anilistId: 1, season: 1, episode: 1, dubMode: "sub",
    progressKey: "k1", watchedThreshold: 120, onClose() {},
  }));
  assert.equal(await pressed(), "true");
  fireEvent.click(await captions());
  assert.equal(await pressed(), "false");

  const video = document.querySelector("video");
  Object.defineProperty(video, "error", { value: { code: 3, message: "" } });
  fireEvent(video, new window.Event("error"));
  fireEvent.click(await screen.findByRole("button", { name: "Retry" }));
  assert.equal(await pressed(), "false");
  assert.equal(streams, 2);
});

// A source that isn't HiAnime
const source = webSourceChoices("tv").find((entry) => entry.idType !== "imdb" && entry.idType !== "kinopoisk").id;
async function shown(preferred, available) {
  if (preferred) storage.set(STORAGE_KEYS.SUBTITLE_LANG, preferred);
  storage.set(STORAGE_KEYS.PLAYER_SOURCE, source);
  languages = available;
  const episode = (number) => h(BrowserMediaPlayer, {
    itemId: 1, title: "Show", mediaType: "tv", season: 1, episode: number, progressKey: `k${number}`,
    watchedThreshold: 120, onClose() {},
  });
  const on = () => document.querySelector("track[default]")?.getAttribute("src").split("/").pop() ?? null;
  const { rerender } = render(episode(1));
  await captions();
  const first = on();
  rerender(episode(2));
  await waitFor(() => assert.ok(document.querySelector("track").getAttribute("src").startsWith(`/s/${streams}/`) &&
    document.querySelector(".web-player-loading-next") === null));
  return [first, on()];
}

for (const [name, preferred, available, expected] of [
  ["the preferred language", "fr", ["en", "und", "fr"], "fr.vtt"],
  ["English when no language is set", null, ["ar", "und", "en"], "en.vtt"],
  ["one of unknown language when the preferred one is missing", "fr", ["en", "und"], "und.vtt"],
  ["English when the preferred one is missing", "fr", ["ar", "en"], "en.vtt"],
  ["none when all are in other languages", "fr", ["ar", "de"], null],
]) {
  test(`subtitles start on for every episode: ${name}`, async () => {
    assert.deepEqual(await shown(preferred, available), [expected, expected]);
  });
}
