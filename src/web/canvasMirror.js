// Copies a <video> onto a canvas, for a Tesla browser that hides the video's
// picture while the car is in gear. This only helps if the car keeps decoding
// the video, which hasn't been confirmed in one: the "Car canvas" line in
// Playback stats shows whether frames and the video's clock still advance.
const MIRROR_MAX_DIMENSION = 1920;
const MIRROR_EVENTS = ["loadedmetadata", "loadeddata", "canplay", "playing", "pause", "seeked", "resize"];

export function mirrorDimensions(width, height) {
  if (!(Number.isFinite(width) && width > 0 && Number.isFinite(height) && height > 0)) return null;
  const scale = Math.min(1, MIRROR_MAX_DIMENSION / Math.max(width, height));
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

// Draws video frames onto canvas until stop() is called, reporting each one to
// onCopy. The canvas stays hidden until a frame has been copied, and is
// transparent, so the video still shows through if the browser draws nothing.
// A browser that draws black instead of the frame can't be told apart from a
// dark scene, and does cover the video.
export function startCanvasMirror(video, canvas, onCopy) {
  let context = null;
  try {
    context = canvas.getContext("2d");
  } catch {}
  canvas.style.visibility = "hidden";
  if (!context) return () => {};

  let stopped = false;
  let frameId = 0;
  let fallbackFrameId = 0;
  const useFrameCallback = typeof video.requestVideoFrameCallback === "function";

  function draw() {
    if (stopped || video.readyState < 2) return;
    const size = mirrorDimensions(video.videoWidth, video.videoHeight);
    if (!size) return;
    try {
      if (canvas.width !== size.width) canvas.width = size.width;
      if (canvas.height !== size.height) canvas.height = size.height;
      context.drawImage(video, 0, 0, size.width, size.height);
    } catch {
      canvas.style.visibility = "hidden";
      return;
    }
    canvas.style.visibility = "visible";
    onCopy?.();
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
