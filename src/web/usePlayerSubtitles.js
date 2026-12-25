import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { baseLanguage, languageCloseness } from "./subtitleLabel";

// The cue's plain text, without WebVTT markup such as <i> or <b>.
const cueText = (cue) => (cue.getCueAsHTML ? cue.getCueAsHTML().textContent : cue.text || "").trim();
const isCaption = (track) => track.kind === "captions" || track.kind === "subtitles";
const FILE_TRACKS = "track[data-player-subtitle]";

const speaks = (language) => (track) => baseLanguage(track.lang) === language;

// The track in the language closest to `lang`: "zh-CN" prefers "zh" (also
// Simplified) to "zh-TW". Among equals the default track, then the first one.
function inLanguage(tracks, lang) {
  const language = baseLanguage(lang);
  if (!language) return undefined;
  const score = (track) => languageCloseness(track.lang, lang) + (track.default ? 0.5 : 0);
  return tracks.filter(speaks(language)).reduce((best, track) => (best && score(best) >= score(track) ? best : track), undefined);
}

// Tracks named like `track`. DASH names can be mere numbers, which mean another
// language in the next episode.
const namesakes = (tracks, track) => tracks.filter(({ label, lang }) => label === track.label &&
  (!baseLanguage(lang) || !baseLanguage(track.lang) || baseLanguage(lang) === baseLanguage(track.lang)));

// What the user chose, as { off, track }, applied to the tracks there are now.
// The next episode has other files, so the track is found again by its name (and
// position among its namesakes), then by its language. Without a match, or a
// choice, it is the preferred language, the default track, one that may be the
// preferred language, or English.
const NO_CHOICE = { off: false, track: null };
function chosenTrack(tracks, { off, track }, preferred) {
  if (off) return undefined;
  const named = track ? namesakes(tracks, track) : [];
  return named[track?.position] ?? named[0]
    ?? inLanguage(tracks, track?.lang)
    ?? inLanguage(tracks, preferred)
    ?? tracks.find((entry) => entry.default)
    ?? (preferred ? tracks.find(speaks(null)) ?? inLanguage(tracks, "en") : undefined);
}

/**
 * `stream` identifies the video playing. `preferredLanguage`: subtitles start
 * on, in this language if possible; without it only a default track starts on.
 * `savedChoice`: a ref that keeps the user's choice when the player is replaced.
 */
export function useSubtitles({
  videoRef, stream, subtitles, pickedSubtitle, preferredLanguage, savedChoice, nativePictureInPicture, dashRef, dashTracks,
}) {
  const [choice, setChoice] = useState(() => savedChoice?.current ?? NO_CHOICE);
  useEffect(() => { if (savedChoice) savedChoice.current = choice; }, [choice, savedChoice]);
  const [embedded, setEmbedded] = useState([]);
  // Tracks of earlier streams. They can't be removed from the <video>, only
  // emptied, until the current stream uses them again (reuseTracks).
  const leftovers = useRef(new Set());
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
  const selected = chosenTrack(tracks, choice, preferredLanguage);
  const active = selected?.id ?? null;

  function selectTrack(id) {
    const track = tracks.find((entry) => entry.id === id);
    if (!track) return setChoice((previous) => ({ ...previous, off: true }));
    const position = namesakes(tracks, track).indexOf(track);
    setChoice({ off: false, track: { label: track.label, lang: track.lang, position } });
  }
  const current = useRef({});
  current.current = { selectTrack, active };

  useEffect(() => {
    if (pickedSubtitle) current.current.selectTrack(pickedSubtitle.src);
  }, [pickedSubtitle]);

  const embeddedTracks = useCallback(() => {
    const video = videoRef.current;
    const files = new Set(Array.from(video.querySelectorAll(FILE_TRACKS), (element) => element.track));
    return Array.from(video.textTracks).filter((track) => isCaption(track) && !files.has(track));
  }, [videoRef]);
  const updateEmbedded = useCallback(() => {
    const next = embeddedTracks().filter((track) => !leftovers.current.has(track));
    setEmbedded((previous) => next.length === previous.length && next.every((track, index) => track === previous[index])
      ? previous : next);
  }, [embeddedTracks]);
  // The current stream uses these tracks, also if an earlier one made them
  const reuseTracks = useCallback((matches) => {
    for (const track of leftovers.current) if (matches(track)) leftovers.current.delete(track);
    updateEmbedded();
  }, [updateEmbedded]);

  const shownStream = useRef(stream);
  useEffect(() => {
    if (shownStream.current === stream) return;
    shownStream.current = stream;
    leftovers.current = new Set(embeddedTracks());
    updateEmbedded();
  }, [stream, embeddedTracks, updateEmbedded]);

  useEffect(() => {
    const video = videoRef.current;
    const { textTracks } = video;
    // hls.js announces closed captions it reuses on the video itself
    const reused = (event) => reuseTracks((track) => track === event.track);
    updateEmbedded();
    textTracks.addEventListener("addtrack", updateEmbedded);
    textTracks.addEventListener("removetrack", updateEmbedded);
    video.addEventListener("addtrack", reused);
    return () => {
      textTracks.removeEventListener("addtrack", updateEmbedded);
      textTracks.removeEventListener("removetrack", updateEmbedded);
      video.removeEventListener("addtrack", reused);
    };
  }, [videoRef, updateEmbedded, reuseTracks]);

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
    if (chosenTrack(tracks, shown, preferredLanguage)) setChoice(shown);
    else if (tracks.length) selectTrack(tracks[0].id);
  }

  return { tracks, selected, selectTrack, toggleSubtitles, caption, reuseTracks };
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
