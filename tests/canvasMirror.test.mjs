import { test } from "node:test";
import assert from "node:assert/strict";
import { mirrorDimensions, startCanvasMirror } from "../src/web/canvasMirror.js";

class FakeVideo extends EventTarget {
  readyState = 4;
  paused = false;
  videoWidth = 1280;
  videoHeight = 720;
  nextFrameId = 0;
  callbacks = new Map();
  cancelled = [];

  requestVideoFrameCallback(callback) {
    const id = ++this.nextFrameId;
    this.callbacks.set(id, callback);
    return id;
  }

  cancelVideoFrameCallback(id) {
    this.cancelled.push(id);
  }

  runFrame(id) {
    const callback = this.callbacks.get(id);
    this.callbacks.delete(id);
    callback?.();
  }
}

function fakeCanvas(context = { drawImage() {} }) {
  return {
    width: 0,
    height: 0,
    style: { visibility: "" },
    context,
    getContext() { return this.context; },
  };
}

test("mirrorDimensions scales large videos and rejects unusable sizes", () => {
  assert.deepEqual(mirrorDimensions(1280, 720), { width: 1280, height: 720 });
  assert.deepEqual(mirrorDimensions(3840, 2160), { width: 1920, height: 1080 });
  assert.deepEqual(mirrorDimensions(2160, 3840), { width: 1080, height: 1920 });
  assert.equal(mirrorDimensions(0, 720), null);
  assert.equal(mirrorDimensions(1280, -1), null);
  assert.equal(mirrorDimensions(NaN, 720), null);
});

test("startCanvasMirror draws video frames at a capped size and stops cleanly", () => {
  const video = new FakeVideo();
  const calls = [];
  const canvas = fakeCanvas({ drawImage: (...args) => calls.push(args) });

  const stop = startCanvasMirror(video, canvas);

  assert.equal(canvas.width, 1280);
  assert.equal(canvas.height, 720);
  assert.equal(canvas.style.visibility, "visible");
  assert.deepEqual(calls.at(-1), [video, 0, 0, 1280, 720]);

  // A new frame schedules the next callback and resizes when the video changes
  const firstId = video.nextFrameId;
  video.videoWidth = 3840;
  video.videoHeight = 2160;
  video.runFrame(firstId);
  assert.equal(canvas.width, 1920);
  assert.equal(canvas.height, 1080);
  assert.equal(video.nextFrameId, firstId + 1);

  // Paused/seeked frames are still copied through the video events
  const frameCalls = calls.length;
  video.videoWidth = 640;
  video.videoHeight = 360;
  video.dispatchEvent(new Event("seeked"));
  assert.equal(calls.length, frameCalls + 1);
  assert.equal(canvas.width, 640);
  assert.equal(canvas.height, 360);

  const lastId = video.nextFrameId;
  stop();
  assert.deepEqual(video.cancelled, [lastId]);
  assert.equal(canvas.style.visibility, "hidden");
  video.dispatchEvent(new Event("seeked"));
  video.runFrame(lastId);
  assert.equal(calls.length, frameCalls + 1);
});

test("startCanvasMirror stays hidden until the video has a frame", () => {
  const video = new FakeVideo();
  video.readyState = 1;
  const calls = [];
  const canvas = fakeCanvas({ drawImage: (...args) => calls.push(args) });

  const stop = startCanvasMirror(video, canvas);
  assert.equal(calls.length, 0);
  assert.equal(canvas.style.visibility, "hidden");

  video.readyState = 4;
  video.dispatchEvent(new Event("loadeddata"));
  assert.equal(calls.length, 1);
  assert.equal(canvas.style.visibility, "visible");
  stop();
});

test("startCanvasMirror hides the canvas while frames can't be copied, and counts the copied ones", () => {
  const video = new FakeVideo();
  let broken = false;
  let copied = 0;
  const canvas = fakeCanvas({ drawImage() { if (broken) throw new Error("no frame"); } });
  const stop = startCanvasMirror(video, canvas, () => { copied += 1; });
  assert.equal(canvas.style.visibility, "visible");
  assert.equal(copied, 1);

  broken = true;
  video.runFrame(video.nextFrameId);
  assert.equal(canvas.style.visibility, "hidden");
  assert.equal(copied, 1);

  broken = false;
  video.runFrame(video.nextFrameId);
  assert.equal(canvas.style.visibility, "visible");
  assert.equal(copied, 2);
  stop();
});

test("startCanvasMirror leaves the canvas hidden when 2D drawing is unavailable", () => {
  const video = new FakeVideo();
  const canvas = fakeCanvas(null);
  const stop = startCanvasMirror(video, canvas);
  assert.equal(canvas.style.visibility, "hidden");
  assert.equal(video.nextFrameId, 0);
  stop();
});

test("startCanvasMirror falls back to animation frames without requestVideoFrameCallback", () => {
  const video = new FakeVideo();
  video.requestVideoFrameCallback = undefined;
  video.cancelVideoFrameCallback = undefined;
  const calls = [];
  const canvas = fakeCanvas({ drawImage: (...args) => calls.push(args) });
  const frames = new Map();
  let nextId = 0;
  const scheduled = [];
  const originalRequest = globalThis.requestAnimationFrame;
  const originalCancel = globalThis.cancelAnimationFrame;
  globalThis.requestAnimationFrame = (callback) => {
    const id = ++nextId;
    frames.set(id, callback);
    scheduled.push(id);
    return id;
  };
  globalThis.cancelAnimationFrame = (id) => { frames.delete(id); };

  try {
    video.paused = true;
    const stop = startCanvasMirror(video, canvas);
    assert.equal(calls.length, 1);
    assert.equal(scheduled.length, 0);
    video.paused = false;
    video.dispatchEvent(new Event("play"));
    assert.equal(calls.length, 2);
    assert.equal(scheduled.length, 1);
    // A quick pause and play, before the pending frame ran, keeps one loop
    video.dispatchEvent(new Event("play"));
    assert.equal(calls.length, 3);
    assert.equal(scheduled.length, 1);
    const first = scheduled.at(-1);
    frames.get(first)();
    assert.equal(calls.length, 4);
    assert.equal(scheduled.length, 2);
    assert.notEqual(scheduled.at(-1), first);
    const pending = scheduled.at(-1);
    stop();
    assert.equal(frames.has(pending), false);
    const count = calls.length;
    frames.get(first)?.();
    assert.equal(calls.length, count);
  } finally {
    globalThis.requestAnimationFrame = originalRequest;
    globalThis.cancelAnimationFrame = originalCancel;
  }
});
