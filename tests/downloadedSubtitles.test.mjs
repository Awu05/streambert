// Which subtitle file starts on when a download plays in the browser.
import { window } from "./dom.mjs";
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";

const { createElement: h } = await import("react");
const { render, screen, cleanup } = await import("@testing-library/react");
await import("../src/i18n.js");
window.electron = {};
const { storage, STORAGE_KEYS } = await import("../src/utils/storage.js");
const { default: DownloadedWebPlayer } = await import("../src/components/DownloadedWebPlayer.jsx");

globalThis.fetch = async () => Response.json({ src: "http://localhost/v.mp4", subtitles: ["/0.vtt", "/1.vtt"] });
afterEach(() => { cleanup(); storage.remove(STORAGE_KEYS.SUBTITLE_LANG); });

for (const [preferred, languages, expected] of [
  ["fr", ["de", "fr"], "/1.vtt"],
  ["fr", ["de", "es"], "/0.vtt"],
  [null, ["de", "en"], "/1.vtt"],
]) {
  test(`${languages.join(" and ")} files with ${preferred ?? "no"} preferred language`, async () => {
    if (preferred) storage.set(STORAGE_KEYS.SUBTITLE_LANG, preferred);
    render(h(DownloadedWebPlayer, {
      download: { id: "d", name: "Movie", mediaType: "movie", subtitlePaths: languages.map((lang) => ({ lang })) }, onClose() {},
    }));
    await screen.findByRole("button", { name: "Closed captions" });
    assert.equal(document.querySelector("track[default]")?.getAttribute("src"), expected);
  });
}
