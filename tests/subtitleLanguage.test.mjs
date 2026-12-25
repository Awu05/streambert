import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";

const require = createRequire(import.meta.url);
const { extractSubtitleLang, isOtherVtt, isThumbnailAddress } = require("../src/shared/subtitleLanguage.js");
const language = (path) => extractSubtitleLang("https://cdn.example/" + path);

for (const [path, expected] of Object.entries({
  "en.vtt": "en", "English.vtt": "en", "movie.en.vtt": "en", "movie_eng.vtt": "en", "subs/eng-2.vtt": "en",
  "en.sdh.vtt": "en", "English_9f3a.vtt": "en", "fre.vtt": "fr", "fr/9f3a.vtt": "fr", "subs/fr": "fr",
  "movie.pt-BR.vtt": "pt-BR", "pt-br.vtt": "pt-BR", "x-pt-PT.vtt": "pt-PT", "x.zh-Hant.vtt": "zh-Hant", "movie.fr.EN.vtt": "en",
  "movie.id.vtt": "id", "f.vtt?lang=fr": "fr", "f.vtt?lang=yi": "yi", "en.vtt?sub=1": "en",
  // Not a language, so unknown
  "12345.vtt": "unknown", "sub/9f3a.vtt": "unknown", "api/subtitles/9f3a.vtt": "unknown",
  "id/9f3a.vtt": "unknown", "ts/12.vtt": "unknown", "%E0.vtt": "unknown", "": "unknown",
})) {
  test(`the language of "${path}" is ${expected}`, () => assert.equal(language(path), expected));
}

test("an address that can't be read has no language", () => assert.equal(extractSubtitleLang("nope"), "unknown"));

test("preview pictures are told from subtitles by address", () => {
  const thumbnails = (path) => isThumbnailAddress("https://thumbs.example/" + path);
  for (const path of ["thumbnails.vtt", "thumbs/a1.vtt", "movie-sprite.vtt", "storyboard_1.vtt"]) assert.ok(thumbnails(path), path);
  for (const path of ["en.vtt", "Thumbelina.en.vtt", "a1.vtt?from=thumbs"]) assert.ok(!thumbnails(path), path);
});

test("preview pictures and stream pieces are told from subtitles by content", () => {
  const cue = (text, header = "") => `WEBVTT\n${header}\n00:00.000 --> 00:05.000\n${text}\n`;
  assert.ok(isOtherVtt(cue("sprite.jpg#xywh=0,0,160,90")));
  assert.ok(isOtherVtt(cue("Hello", "X-TIMESTAMP-MAP=MPEGTS:900000,LOCAL:00:00:00.000\n")));
  assert.ok(!isOtherVtt(cue("Hello")));
});
