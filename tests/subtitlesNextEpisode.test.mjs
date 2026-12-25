// The subtitle choice when the next episode replaces the stream in the open player.
import "./dom.mjs";
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";

const { createElement: h } = await import("react");
const { render, screen, fireEvent, cleanup } = await import("@testing-library/react");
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
