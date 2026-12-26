import { test } from "node:test";
import assert from "node:assert/strict";
import { window } from "./dom.mjs";
import { installCarMediaFacade } from "../src/web/carMediaFacade.js";

test("the car media facade drives the player from state and restores the video", async () => {
  const video = window.document.createElement("video");
  window.document.body.append(video);
  const nativeDisablePip = video.disablePictureInPicture;
  const facade = installCarMediaFacade(video, { currentTime: 5, volume: 0.5 });
  const calls = [];
  facade.handlers.play = () => { calls.push("play"); };
  facade.handlers.pause = () => { calls.push("pause"); };
  facade.handlers.seek = (value) => { calls.push(["seek", value]); };
  facade.handlers.volume = (value) => { calls.push(["volume", value]); };
  facade.handlers.muted = (value) => { calls.push(["muted", value]); };

  assert.equal(video.currentTime, 5);
  assert.equal(video.volume, 0.5);
  assert.equal(video.paused, true);
  assert.equal(video.disablePictureInPicture, true);
  await video.play();
  video.pause();
  video.currentTime = 12;
  video.volume = 2;
  video.muted = true;
  assert.equal(video.volume, 1);
  assert.equal(video.muted, true);
  assert.deepEqual(calls, ["play", "pause", ["seek", 12], ["volume", 1], ["muted", true]]);

  facade.state.paused = false;
  facade.state.currentTime = 6;
  facade.state.duration = 60;
  facade.state.readyState = 4;
  assert.equal(video.paused, false);
  assert.equal(video.currentTime, 6);
  assert.equal(video.duration, 60);
  assert.equal(video.readyState, 4);
  let heard = 0;
  video.addEventListener("timeupdate", () => { heard += 1; });
  facade.emit("timeupdate");
  assert.equal(heard, 1);

  facade.restore();
  assert.equal(video.paused, true);
  assert.equal(video.currentTime, 0);
  assert.equal(video.disablePictureInPicture, nativeDisablePip);
  video.remove();
});
