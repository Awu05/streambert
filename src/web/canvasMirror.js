// A Tesla browser keeps decoding and playing a <video> while the car is in
// gear, but hides the picture. Copying each frame onto a canvas keeps it
// visible there (the vehicle does not suppress canvas output).
const MIRROR_MAX_DIMENSION = 1920;
const MIRROR_EVENTS = ["loadedmetadata", "loadeddata", "canplay", "playing", "pause", "seeked", "resize"];

export function mirrorDimensions(width, height, maxDimension = MIRROR_MAX_DIMENSION) {
  if (!(Number.isFinite(width) && width > 0 && Number.isFinite(height) && height > 0)) return null;
  const limit = Number.isFinite(maxDimension) && maxDimension > 0 ? maxDimension : Infinity;
  const scale = Math.min(1, limit / Math.max(width, height));
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

// Draws video frames onto canvas until stop() is called. The canvas stays
// hidden until a frame has been drawn, so a browser that cannot copy the
// video never covers it with a black rectangle.
export function startCanvasMirror(video, canvas, { maxDimension = MIRROR_MAX_DIMENSION } = {}) {
  let context = null;
  try {
    context = canvas.getContext("2d", { alpha: false });
  } catch {}
  canvas.style.visibility = "hidden";
  if (!context) return () => {};

  let stopped = false;
  let frameId = 0;
  let fallbackFrameId = 0;
  const useFrameCallback = typeof video.requestVideoFrameCallback === "function";

  function draw() {
    if (stopped || video.readyState < 2) return;
    const size = mirrorDimensions(video.videoWidth, video.videoHeight, maxDimension);
    if (!size) return;
    try {
      if (canvas.width !== size.width) canvas.width = size.width;
      if (canvas.height !== size.height) canvas.height = size.height;
      context.drawImage(video, 0, 0, size.width, size.height);
      canvas.style.visibility = "visible";
    } catch {
      canvas.style.visibility = "hidden";
    }
  }

  function scheduleFrame() {
    if (stopped) return;
    if (useFrameCallback) {
      frameId = video.requestVideoFrameCallback(() => {
        if (stopped) return;
        draw();
        scheduleFrame();
      });
    } else if (!video.paused && !fallbackFrameId) {
      fallbackFrameId = requestAnimationFrame(function tick() {
        fallbackFrameId = 0;
        if (stopped) return;
        draw();
        scheduleFrame();
      });
    }
  }

  function onPlay() {
    draw();
    if (!useFrameCallback) scheduleFrame();
  }

  for (const event of MIRROR_EVENTS) video.addEventListener(event, draw);
  video.addEventListener("play", onPlay);
  draw();
  scheduleFrame();

  return () => {
    stopped = true;
    for (const event of MIRROR_EVENTS) video.removeEventListener(event, draw);
    video.removeEventListener("play", onPlay);
    if (useFrameCallback) video.cancelVideoFrameCallback?.(frameId);
    else if (fallbackFrameId) cancelAnimationFrame(fallbackFrameId);
    canvas.style.visibility = "hidden";
  };
}
