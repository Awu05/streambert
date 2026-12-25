// The subtitle choice when the next episode replaces the stream in the open player.
import { window } from "./dom.mjs";
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";

const { createElement: h } = await import("react");
const { render, screen, fireEvent, cleanup, act } = await import("@testing-library/react");
await import("../src/i18n.js");
const { default: WebPlayer } = await import("../src/components/WebPlayer.jsx");

afterEach(cleanup);

const track = (episode, label, isDefault = false) => ({ src: `/s/${episode}/${label}.vtt`, lang: "en", label, default: isDefault });
const english = (episode) => [track(episode, "English", true)];
const player = (episode, subtitles, props) => h(WebPlayer, {
  src: `http://localhost/${episode}.mp4`, kind: "mp4", streamId: `stream-${episode}`, startAt: 0,
  title: "Show", onClose() {}, subtitles, ...props,
});
// The track that is on: its address, or null
const shown = () => document.querySelector("track[default]")?.getAttribute("src") ?? null;
const pressCaptions = () => fireEvent.click(screen.getByRole("button", { name: "Closed captions" }));

test("subtitles stay on for the next episode", () => {
  const { rerender } = render(player(1, english(1)));
  assert.equal(shown(), "/s/1/English.vtt");
  rerender(player(2, english(2)));
  assert.equal(shown(), "/s/2/English.vtt");
  rerender(player(3, english(3)));
  assert.equal(shown(), "/s/3/English.vtt");
});

test("subtitles turned off stay off for later episodes, and can be turned on again", () => {
  const { rerender } = render(player(1, english(1)));
  pressCaptions();
  assert.equal(shown(), null);
  rerender(player(2, english(2)));
  assert.equal(shown(), null);
  rerender(player(3, english(3)));
  assert.equal(shown(), null);
  pressCaptions();
  assert.equal(shown(), "/s/3/English.vtt");
});

test("turning subtitles off lasts when the same stream renders again", () => {
  const { rerender } = render(player(1, english(1)));
  pressCaptions();
  rerender(player(1, english(1)));
  assert.equal(shown(), null);
});

test("the chosen language carries over, before the default", () => {
  const both = (episode) => [track(episode, "English", true), track(episode, "French")];
  const { rerender } = render(player(1, both(1), { pickedSubtitle: both(1)[1] }));
  assert.equal(shown(), "/s/1/French.vtt");
  rerender(player(2, both(2)));
  assert.equal(shown(), "/s/2/French.vtt");
  pressCaptions();
  pressCaptions();
  assert.equal(shown(), "/s/2/French.vtt");
});

test("of two subtitles with the same name, the chosen one stays on", () => {
  const twins = () => [track(1, "English", true), { ...track(1, "English"), src: "/s/1/other.vtt" }];
  const { rerender } = render(player(1, twins(), { pickedSubtitle: twins()[1] }));
  rerender(player(1, twins()));
  assert.equal(shown(), "/s/1/other.vtt");
});

test("a subtitle found for one episode gives way to the next episode's default", () => {
  const found = { src: "/api/subtitle?u=1", lang: "en", label: "EN · Release" };
  const { rerender } = render(player(1, [...english(1), found], { pickedSubtitle: found }));
  assert.equal(shown(), found.src);
  // While the next stream loads, the found subtitle is already gone
  rerender(player(1, english(1)));
  rerender(player(2, english(2)));
  assert.equal(shown(), "/s/2/English.vtt");
});

test("an episode without subtitles doesn't turn them off for the one after", () => {
  const { rerender } = render(player(1, english(1)));
  rerender(player(2, []));
  assert.equal(shown(), null);
  rerender(player(3, english(3)));
  assert.equal(shown(), "/s/3/English.vtt");
});

test("subtitles start when only a later episode has them", () => {
  const { rerender } = render(player(1, []));
  rerender(player(2, english(2)));
  assert.equal(shown(), "/s/2/English.vtt");
});

test("subtitles that were never turned on stay off", () => {
  const { rerender } = render(player(1, [track(1, "English")]));
  rerender(player(2, [track(2, "English")]));
  assert.equal(shown(), null);
});

test("the chosen subtitles come back after an episode without them", () => {
  const { rerender } = render(player(1, [track(1, "English")]));
  pressCaptions();
  rerender(player(2, []));
  rerender(player(3, [track(3, "English")]));
  assert.equal(shown(), "/s/3/English.vtt");
});

test("turning subtitles off and on again in a later episode keeps the language", () => {
  const both = (episode) => [track(episode, "English", true), { ...track(episode, "French"), lang: "fr" }];
  const { rerender } = render(player(1, both(1), { pickedSubtitle: both(1)[1] }));
  pressCaptions();
  rerender(player(2, both(2)));
  assert.equal(shown(), null);
  pressCaptions();
  assert.equal(shown(), "/s/2/French.vtt");
});

test("without the same name, the same language is used, its default first", () => {
  const found = { src: "/found", lang: "eng", label: "EN · Release" };
  const { rerender } = render(player(1, [found], { pickedSubtitle: found }));
  rerender(player(2, [{ ...track(2, "French"), lang: "fr" }, { ...track(2, "Signs"), lang: "en-US" }]));
  assert.equal(shown(), "/s/2/Signs.vtt");
  rerender(player(3, [track(3, "Signs"), track(3, "Full", true)]));
  assert.equal(shown(), "/s/3/Full.vtt");
});

test("unknown languages don't match each other", () => {
  const found = { src: "/found", lang: "und", label: "Release" };
  const { rerender } = render(player(1, [found], { pickedSubtitle: found }));
  rerender(player(2, [{ ...track(2, "Subtitles"), lang: "und" }]));
  assert.equal(shown(), null);
});

test("among subtitles with the same name, the same position is used", () => {
  const twins = (episode) => [1, 2].map((n) => ({ src: `/s/${episode}/${n}.vtt`, lang: "und", label: "Subtitles" }));
  const { rerender } = render(player(1, twins(1), { pickedSubtitle: twins(1)[1] }));
  rerender(player(2, twins(2)));
  assert.equal(shown(), "/s/2/2.vtt");
  rerender(player(3, twins(3).slice(0, 1)));
  assert.equal(shown(), "/s/3/1.vtt");
});

test("leaving iOS full screen in an episode without subtitles doesn't turn them off", () => {
  const { rerender } = render(player(1, english(1)));
  const video = document.querySelector("video");
  video.textTracks[Symbol.iterator] = function* none() {};
  rerender(player(2, []));
  act(() => { fireEvent(video, new window.Event("webkitendfullscreen")); });
  rerender(player(3, english(3)));
  assert.equal(shown(), "/s/3/English.vtt");
  // Off in the iOS menu is a choice (jsdom's <track> has no track object)
  document.querySelector("track").track = { mode: "disabled" };
  act(() => { fireEvent(video, new window.Event("webkitendfullscreen")); });
  rerender(player(4, english(4)));
  assert.equal(shown(), null);
});

test("a track inside the stream stays chosen over the next episode's default", () => {
  const inside = { kind: "subtitles", mode: "disabled", label: "Signs", language: "en", addEventListener() {}, removeEventListener() {} };
  const { rerender } = render(player(1, english(1)));
  const { textTracks } = document.querySelector("video");
  Object.assign(textTracks, { 0: inside, length: 1 });
  act(() => { textTracks.dispatchEvent(new window.Event("addtrack")); });
  fireEvent.click(screen.getByRole("button", { name: "Options" }));
  fireEvent.click(screen.getByRole("menuitem", { name: /Subtitles/ }));
  fireEvent.click(screen.getByRole("menuitemradio", { name: "Signs" }));
  assert.equal(inside.mode, "hidden");
  rerender(player(2, english(2)));
  assert.equal(shown(), null);
  assert.equal(inside.mode, "hidden");
});
