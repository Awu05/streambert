import { test } from "node:test";
import assert from "node:assert/strict";
import { activeCueText, parseVttCues } from "../src/web/vttCues.js";

const VTT = `WEBVTT

NOTE not a cue

1
00:00:01.000 --> 00:00:03.500 align:start position:0%
Hello <i>world</i> &amp; friends

00:01:00.250 --> 00:01:02.000
First line
Second &lt;line&gt;

00:00:03.000 --> 00:00:04.000
Overlapping
`;

test("parseVttCues reads timestamps, multiline text, markup and hours", () => {
  const cues = parseVttCues(VTT);
  assert.deepEqual(cues, [
    { start: 1, end: 3.5, text: "Hello world & friends" },
    { start: 60.25, end: 62, text: "First line\nSecond <line>" },
    { start: 3, end: 4, text: "Overlapping" },
  ]);
});

test("activeCueText joins cues active at the time and ignores gaps", () => {
  const cues = parseVttCues(VTT);
  assert.equal(activeCueText(cues, 0.5), "");
  assert.equal(activeCueText(cues, 1), "Hello world & friends");
  assert.equal(activeCueText(cues, 3.25), "Hello world & friends\nOverlapping");
  assert.equal(activeCueText(cues, 5), "");
  assert.equal(activeCueText(cues, 61), "First line\nSecond <line>");
  assert.equal(activeCueText([], 1), "");
});

test("WebVTT markup is stripped while escaped entities stay literal text without throwing", () => {
  const text = "WEBVTT\n\n00:00:00.000 --> 00:00:02.000\n<i>Hi</i> <script>bad()</script> &lt;line&gt; &lt;script&gt;ok&lt;/script&gt; &#60; &#x3E; &#99999999;\n";
  const cues = parseVttCues(text);
  assert.equal(cues.length, 1);
  assert.equal(cues[0].text, "Hi bad() <line> <script>ok</script> < >");
  // Rendered via React text children (<span>{text}</span>), so any literal angle
  // brackets are escaped by React rather than parsed as HTML.
});
