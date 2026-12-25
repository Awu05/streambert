import { useEffect, useMemo, useRef, useState } from "react";
import { trackLanguage } from "./subtitleLabel";

// The cue's plain text, without WebVTT markup such as <i> or <b>.
const cueText = (cue) => (cue.getCueAsHTML ? cue.getCueAsHTML().textContent : cue.text || "").trim();
const isCaption = (track) => track.kind === "captions" || track.kind === "subtitles";
const FILE_TRACKS = "track[data-player-subtitle]";

// "eng" and "en-US" → "en"; null when unknown
function baseLanguage(code) {
  const value = trackLanguage(code);
  if (value === "und") return null;
  try { return new Intl.Locale(value).language; } catch { return value.toLowerCase(); }
}

// What the user chose, as { off, track }, applied to the tracks there are now.
// The next episode has other files, so the track is found again by its name (and
// position among tracks of that name), then by its language. Without a match,
// or a choice, the default track is on.
const NO_CHOICE = { off: false, track: null };
function chosenTrack(tracks, { off, track }) {
  if (off) return undefined;
  const sameName = track ? tracks.filter(({ label }) => label === track.label) : [];
  const language = track && baseLanguage(track.lang);
  const sameLanguage = language ? tracks.filter(({ lang }) => baseLanguage(lang) === language) : [];
  return sameName[track?.position] ?? sameName[0]
    ?? sameLanguage.find((entry) => entry.default) ?? sameLanguage[0]
    ?? tracks.find((entry) => entry.default);
}

/** `savedChoice`: a ref that keeps the user's choice when the player is replaced. */
export function useSubtitles(videoRef, subtitles, pickedSubtitle, nativePictureInPicture, dashRef, dashTracks, savedChoice) {
  const [choice, setChoice] = useState(() => savedChoice?.current ?? NO_CHOICE);
  useEffect(() => { if (savedChoice) savedChoice.current = choice; }, [choice, savedChoice]);
  const [embedded, setEmbedded] = useState([]);
  const [caption, setCaption] = useState("");
  const [nativeFullscreen, setNativeFullscreen] = useState(false);

  const tracks = useMemo(() => [
    ...subtitles.map((track, index) => ({
      id: track.src,
      key: `file-${index}`,
      label: track.label || track.lang || `Track ${index + 1}`,
      lang: track.lang,
      default: track.default,
    })),
    ...embedded.map((track, index) => ({
      id: track,
      key: `embedded-${index}`,
      label: track.label || track.language || `Track ${subtitles.length + index + 1}`,
      lang: track.language,
    })),
  ], [subtitles, embedded]);
  const selected = chosenTrack(tracks, choice);
  const active = selected?.id ?? null;

  function selectTrack(id) {
    const track = tracks.find((entry) => entry.id === id);
    if (!track) return setChoice((previous) => ({ ...previous, off: true }));
    const position = tracks.filter(({ label }) => label === track.label).indexOf(track);
    setChoice({ off: false, track: { label: track.label, lang: track.lang, position } });
  }
  const current = useRef({});
  current.current = { selectTrack, active };

  useEffect(() => {
    if (pickedSubtitle) current.current.selectTrack(pickedSubtitle.src);
  }, [pickedSubtitle]);

  useEffect(() => {
    const video = videoRef.current;
    const textTracks = video.textTracks;
    function update() {
      const files = new Set(Array.from(video.querySelectorAll(FILE_TRACKS), (element) => element.track));
      const next = Array.from(textTracks).filter((track) => isCaption(track) && !files.has(track));
      setEmbedded((previous) => next.length === previous.length && next.every((track, index) => track === previous[index])
        ? previous : next);
    }

    update();
    textTracks.addEventListener("addtrack", update);
    textTracks.addEventListener("removetrack", update);
    return () => {
      textTracks.removeEventListener("addtrack", update);
      textTracks.removeEventListener("removetrack", update);
    };
  }, [videoRef]);

  // iOS full screen: keep whatever is chosen in its menu when it closes.
  useEffect(() => {
    const video = videoRef.current;
    const begin = () => setNativeFullscreen(true);
    const end = () => {
      const track = Array.from(video.textTracks).find((entry) => isCaption(entry) && entry.mode === "showing");
      const file = Array.from(video.querySelectorAll(FILE_TRACKS)).find((element) => element.track === track);
      const shown = file?.getAttribute("src") ?? track ?? null;
      // Not a choice: this episode may have no subtitles to show
      if (shown !== current.current.active) current.current.selectTrack(shown);
      setNativeFullscreen(false);
    };
    video.addEventListener("webkitbeginfullscreen", begin);
    video.addEventListener("webkitendfullscreen", end);
    return () => {
      video.removeEventListener("webkitbeginfullscreen", begin);
      video.removeEventListener("webkitendfullscreen", end);
    };
  }, [videoRef]);

  useEffect(() => {
    const video = videoRef.current;
    const textTracks = Array.from(video.textTracks).filter(isCaption);
    const file = typeof active === "string"
      ? Array.from(video.querySelectorAll(FILE_TRACKS)).find((element) => element.getAttribute("src") === active)
      : null;
    const chosen = typeof active === "string" ? file?.track : active;
    const dash = dashRef.current;
    if (dash && dashTracks.length) {
      const index = chosen ? dashTracks.indexOf(chosen) : -1;
      if (dash.getCurrentTextTrackIndex() !== index) dash.setTextTrack(index);
    }
    const showing = nativeFullscreen || nativePictureInPicture;
    const selectedMode = showing ? "showing" : "hidden";
    const applyModes = () => textTracks.forEach((track) => {
      const mode = track === chosen ? selectedMode : "disabled";
      if (track.mode !== mode) track.mode = mode;
    });
    applyModes();

    if (nativeFullscreen) {
      setCaption("");
      // Leave space for the native seek bar.
      const lift = () => {
        for (const cue of chosen?.cues || []) {
          if (cue.line !== "auto") continue;
          cue.snapToLines = false;
          cue.line = 80;
          if ("lineAlign" in cue) cue.lineAlign = "end";
        }
      };
      lift();
      file?.addEventListener("load", lift);
      chosen?.addEventListener("cuechange", lift);
      return () => {
        file?.removeEventListener("load", lift);
        chosen?.removeEventListener("cuechange", lift);
      };
    }

    const update = () => setCaption(showing ? "" : Array.from(chosen?.activeCues || [], cueText).filter(Boolean).join("\n"));
    update();
    video.textTracks.addEventListener("change", applyModes);
    video.addEventListener("loadedmetadata", applyModes);
    chosen?.addEventListener("cuechange", update);
    return () => {
      video.textTracks.removeEventListener("change", applyModes);
      video.removeEventListener("loadedmetadata", applyModes);
      chosen?.removeEventListener("cuechange", update);
    };
  }, [videoRef, active, subtitles, embedded, nativeFullscreen, nativePictureInPicture, dashRef, dashTracks]);

  function toggleSubtitles() {
    if (selected) return selectTrack(null);
    const shown = { ...choice, off: false };
    if (chosenTrack(tracks, shown)) setChoice(shown);
    else if (tracks.length) selectTrack(tracks[0].id);
  }

  return { tracks, selected, selectTrack, toggleSubtitles, caption };
}

/** The picture's height inside the video element and the letterbox gap below it. */
export function usePictureBox(videoRef) {
  const [box, setBox] = useState({ gap: 0, height: 0 });
  useEffect(() => {
    const video = videoRef.current;
    const measure = () => {
      const height = video.clientHeight;
      const scale = video.videoWidth && video.videoHeight
        ? Math.min(video.clientWidth / video.videoWidth, height / video.videoHeight) : 0;
      const pictureHeight = scale ? video.videoHeight * scale : height;
      setBox({ gap: (height - pictureHeight) / 2, height: pictureHeight });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(video);
    video.addEventListener("loadedmetadata", measure);
    video.addEventListener("resize", measure);
    return () => {
      observer.disconnect();
      video.removeEventListener("loadedmetadata", measure);
      video.removeEventListener("resize", measure);
    };
  }, [videoRef]);
  return box;
}
