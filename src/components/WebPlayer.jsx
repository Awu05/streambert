import React, { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal, flushSync } from "react-dom";
import { useTranslation } from "react-i18next";
import { bufferedAhead, bufferedRanges } from "../web/bufferedRanges";
import { dashLevels } from "../web/dashLevels";
import { pickPreferredLevel, preferredQualityHeight } from "../web/preferredQuality";
import {
  hlsBandwidthConfig, hlsDeviceConfig, isLowEndPlaybackDevice, saveBandwidthEstimate,
  screenLevelCap, screenPixelHeight,
} from "../web/hlsStart";
import { createPlaybackStats } from "../web/playbackStats";
import { startCanvasMirror } from "../web/canvasMirror";
import { installCarMediaFacade } from "../web/carMediaFacade";
import { isCarPlaybackOn, isCarVolumeBoostOn, saveCarPlayback, saveCarVolumeBoost } from "../web/carPlayback";
import { activeCueText, parseVttCues } from "../web/vttCues";
import PlaybackStatsOverlay from "./PlaybackStatsOverlay";
import { mapPlayerKey } from "../web/playerKeys";
import { itemOutcome, panelBackTarget } from "../web/panelNav";
import { isAndroidApp } from "../web/androidApp";
import { pickInDirection } from "../utils/gamepadSpatialNav";
import { trackLanguage } from "../web/subtitleLabel";
import { activeSkipSegment, fetchSkipSegments, hasReachedCredits, skipSegmentChanged, timelineSections } from "../web/skipSegments";
import { storage, STORAGE_KEYS } from "../utils/storage";
import { usePictureInPicture } from "../web/usePictureInPicture";
import { usePictureBox, useSubtitles } from "../web/usePlayerSubtitles";
import {
  PlayIcon, PauseIcon, SeekBackIcon, SeekForwardIcon, VolumeIcon, MutedIcon,
  FullscreenIcon, ExitFullscreenIcon, NextEpisodeIcon, SettingsIcon, CloseIcon,
  CheckIcon, ChevronLeftIcon, ChevronRightIcon, PictureInPictureIcon, SubtitlesIcon, EpisodesIcon,
} from "./Icons";
import "../styles/webPlayer.css";

// The "Next episode" prompt shows this many seconds before the end (at most a
// tenth of the episode, so short episodes aren't mostly prompt), and from the
// credits when their start is known. In TV remote mode it takes the focus in
// the final window only, not at the start of the credits.
const NEXT_PROMPT_SECONDS = 60;
const NEXT_PROMPT_SHARE = 0.1;
export function nextPromptWindow(duration) {
  return Math.min(NEXT_PROMPT_SECONDS, duration * NEXT_PROMPT_SHARE);
}

const FOCUSABLE = 'button:not(:disabled), a[href], input:not([tabindex="-1"])';
const DIRECTIONS = { ArrowUp: "up", ArrowDown: "down", ArrowLeft: "left", ArrowRight: "right" };
const BACK_KEYS = ["Escape", "Backspace", "GoBack", "BrowserBack"];
// The only keys that count as activity: others (media, volume, Shift) can be
// sent all the time by a stuck key or another program
const USED_KEYS = [...Object.keys(DIRECTIONS), ...BACK_KEYS,
  "Enter", " ", "Tab", "Home", "End", "PageUp", "PageDown", "f", "F"];
const EMPTY_TRACKS = [];
const EMPTY_SEGMENTS = [];
const EMPTY_RANGES = [];

// Left/Right stay within the focused control's row; Up/Down move between rows.
function nextControl(from, candidates, direction) {
  if (direction === "up" || direction === "down") return pickInDirection(from, candidates, direction);
  const rect = from.getBoundingClientRect();
  const middle = (rect.top + rect.bottom) / 2;
  const row = candidates.filter((element) => {
    const other = element.getBoundingClientRect();
    return other.top <= middle && other.bottom >= middle;
  });
  return pickInDirection(from, row, direction);
}

function formatTime(value) {
  if (!Number.isFinite(value)) return "0:00";
  const total = Math.floor(value);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor(total % 3600 / 60);
  const seconds = String(total % 60).padStart(2, "0");
  return hours ? `${hours}:${String(minutes).padStart(2, "0")}:${seconds}` : `${minutes}:${seconds}`;
}

const hasSubmenu = (menu) => !!(menu.items || menu.note || menu.extra);

// Memoized: the player re-renders as the video plays, and an episode list can be long
const OptionsPanel = memo(function OptionsPanel({ panelRef, menus, open, onRow, onItem, onBack }) {
  const menu = menus.find((entry) => entry.id === open);
  if (!menu) {
    return (
      <div ref={panelRef} className="web-player-panel" role="menu" aria-label="Options">
        {menus.map((entry) => entry.info ? (
          <p key={entry.id} className="web-player-note">{entry.label}</p>
        ) : (
          <button key={entry.id} className="web-player-row" data-menu={entry.id} role="menuitem" onClick={() => onRow(entry)}>
            <span>{entry.label}</span>
            {entry.value && <span className="web-player-row-value">{entry.value}</span>}
            {hasSubmenu(entry) && <ChevronRightIcon size={18} />}
          </button>
        ))}
      </div>
    );
  }
  return (
    <div ref={panelRef} className="web-player-panel" role="menu" aria-label={menu.label}>
      <button className="web-player-row web-player-row--back" onClick={onBack}>
        <ChevronLeftIcon size={18} /><span>{menu.label}</span>
      </button>
      {menu.status && <p className="web-player-note" role="status">{menu.status}</p>}
      {menu.items?.map((item) => {
        if (item.submenu) {
          return <button key={item.key} className="web-player-row" data-menu={item.submenu} role="menuitem"
            onClick={() => onItem(item)}>
            <span>{item.label}</span><ChevronRightIcon size={18} />
          </button>;
        }
        const content = <>
          <span className="web-player-check">{item.selected && <CheckIcon />}</span>
          <span className="web-player-row-label">{item.label}{item.detail && <small>{item.detail}</small>}</span>
        </>;
        return item.href
          ? <a key={item.key} className="web-player-row" href={item.href} role="menuitem" onClick={() => onItem(item)}>{content}</a>
          : <button key={item.key} className="web-player-row"
            role={item.toggle ? "menuitemcheckbox" : "menuitemradio"} aria-checked={!!item.selected}
            disabled={item.disabled} onClick={() => onItem(item)}>{content}</button>;
      })}
      {menu.extra}
      {menu.note && <p className="web-player-note">{menu.note}</p>}
    </div>
  );
});

// The user moves the pointer when it travels this far (pixels) in this time (ms)
const POINTER_MOVE_MIN = 10;
const POINTER_MOVE_TIME = 400;
// Without input, the bars hide after this long, and an open menu closes (ms)
const HIDE_BARS_AFTER = 3000;
const CLOSE_MENU_AFTER = 5000;
// Back pressed this soon after a menu closed by itself was meant for the menu
const LATE_BACK = 1000;

/**
 * Full-screen player for the browser build.
 * `menus` adds rows to the Options panel: { id, label, value?, items?, onSelect?,
 * onOpen?, status?, busy? (loading: stays open), note?, extra? }; an item is { key, label, detail?, selected?,
 * disabled?, href?, keepOpen?, onSelect? }.
 * `episodePanels` are menus of the same shape opened from their own button, the
 * first one first. A menu's `parent` is where Back goes; an item opens the
 * menu named by its `submenu`, or goes on to its `next` once chosen.
 * Subtitles: { src, lang, label, default? }. A new pickedSubtitle selects that track.
 * With `subtitleLanguage` they start on, in that language if possible.
 * `subtitleChoice` is a ref that keeps the user's choice for the next player.
 */
export default function WebPlayer(props) {
  const home = useRef(null);
  const [host] = useState(() => document.createElement("div"));
  useLayoutEffect(() => {
    home.current.append(host);
    return () => host.remove();
  }, [host]);

  return <><div ref={home} />{createPortal(<Player {...props} host={host} home={home} />, host)}</>;
}

function Player({
  src, carSrc, kind, streamId, startAt, subtitles = EMPTY_TRACKS, pickedSubtitle, subtitleLanguage, subtitleChoice,
  title, accent, onProgress, onEnded,
  onClose, onError, onNext, overlay, menus = [], episodePanels, skipMedia,
  host, home,
}) {
  const { t } = useTranslation();
  const container = useRef(null);
  const videoRef = useRef(null);
  const canvasRef = useRef(null);
  const controlsRef = useRef(null);
  const panelRef = useRef(null);
  const playButton = useRef(null);
  const skipButton = useRef(null);
  const optionsButton = useRef(null);
  const episodesButton = useRef(null);
  const hls = useRef(null);
  const dash = useRef(null);
  const dashFixedHeight = useRef(0);
  const playbackStats = useRef(null);
  const [showStats, setShowStats] = useState(false);
  const callbacks = useRef({});
  callbacks.current = { onProgress, onEnded, onError, t };
  const resume = useRef(startAt);
  // Position/pause state to continue from when Play while driving switches engines.
  const resumeFromToggle = useRef(null);
  const resumePausedFromToggle = useRef(null);
  const carReloadPaused = useRef(null);
  const carStreamKeyRef = useRef(null);
  const carPositionRef = useRef(0);
  const carPlayerRef = useRef(null);
  const carCuesRef = useRef([]);
  const carCaptionRef = useRef("");
  const carTimeRef = useRef(0);
  // The latest startAt, for when a new stream replaces the current one in the
  // same <video> (next episode: the video, and picture-in-picture, stay up)
  const startAtRef = useRef(startAt);
  startAtRef.current = startAt;
  const reportedCredits = useRef(false);
  const hideTimer = useRef(null);
  const hintTimer = useRef(null);
  const lastDown = useRef(null);
  const pointerType = useRef("mouse");
  const pressedInPanel = useRef(false);
  const pressedWithMouse = useRef(false);
  // A clicked control gave its focus to the video: the next Back still steps
  // out of the control, rather than out of the player
  const backLeavesControl = useRef(false);
  // Where the pointer is, and where and when its current move started
  const pointerAt = useRef(null);
  const moveStart = useRef(null);
  const menuBusy = useRef(false);
  const menuTimedOutAt = useRef(0);
  const returnTo = useRef(null);
  const [controls, setControls] = useState(true);
  const [paused, setPaused] = useState(true);
  const [started, setStarted] = useState(false);
  const [at, setAt] = useState(0);
  const [duration, setDuration] = useState(0);
  const [buffered, setBuffered] = useState(EMPTY_RANGES);
  const [skipMode, setSkipMode] = useState(() => storage.get(STORAGE_KEYS.INTRO_SKIP_MODE) || "manual");
  const [skipSegments, setSkipSegments] = useState(EMPTY_SEGMENTS);
  const [volume, setVolume] = useState(1);
  const [muted, setMuted] = useState(false);
  const [autoMuted, setAutoMuted] = useState(false);
  const [isFullscreen, setFullscreen] = useState(false);
  const [levels, setLevels] = useState([]);
  const [quality, setQuality] = useState(-1);
  const [preferredQuality, setPreferredQuality] = useState(
    () => storage.get(STORAGE_KEYS.PREFERRED_QUALITY) ?? "auto",
  );
  const [fixedQuality, setFixedQuality] = useState(
    () => storage.get(STORAGE_KEYS.FIXED_QUALITY) === true,
  );
  const [dashTracks, setDashTracks] = useState(EMPTY_TRACKS);
  const [carPlayback, setCarPlayback] = useState(isCarPlaybackOn);
  const [carBoost, setCarBoost] = useState(isCarVolumeBoostOn);
  const carBoostRef = useRef(carBoost);
  const [carCaption, setCarCaption] = useState("");
  const [carError, setCarError] = useState(null);
  const [carLoading, setCarLoading] = useState(false);
  const [carRetry, setCarRetry] = useState(0);
  const [hint, setHint] = useState("");
  const [panel, setPanel] = useState(null);
  // A car stream plays through the canvas-only WebCodecs player, never <video>.
  const carActive = carPlayback && !!carSrc;
  const preferredHeightForCar = preferredQualityHeight(preferredQuality);
  const carHeight = preferredHeightForCar > 0 ? Math.min(1080, Math.max(360, preferredHeightForCar)) : 720;
  const pictureInPicture = usePictureInPicture(videoRef, host, home);
  const { tracks, selected, selectTrack, toggleSubtitles, caption, reuseTracks } = useSubtitles({
    videoRef, stream: `${kind} ${streamId} ${src}`, subtitles, pickedSubtitle,
    preferredLanguage: subtitleLanguage, savedChoice: subtitleChoice,
    nativePictureInPicture: pictureInPicture.native, dashRef: dash, dashTracks,
  });
  const picture = usePictureBox(videoRef);
  const { tmdbId, mediaType, season, episode, malId, animeEpisode, creditsWatched = true } = skipMedia || {};
  const hasSkipMedia = Boolean(tmdbId || malId);
  const lookupDuration = Math.round(duration);
  const skipSegment = activeSkipSegment(skipSegments, at, duration);
  const sections = useMemo(() => timelineSections(skipSegments, duration), [skipSegments, duration]);
  // "Next episode" on screen near the end (credits, or the last minute), so a
  // TV remote can go on without pausing to reach the control bar
  const remaining = duration - at;
  // In the final window (and the remote may take focus there), or during credits
  const inNextWindow = duration > 0 && remaining <= nextPromptWindow(duration);
  // Shown until the autoplay countdown takes over (or the user acts), also at
  // the very end: with autoplay off, a stream ending just short of its length
  // must not drop focus to the video, where OK would replay from the start
  const nextPrompt = !!onNext && started && duration > 0 && !overlay && !panel &&
    (inNextWindow || hasReachedCredits(skipSegments, at, duration));
  const nextButton = useRef(null);
  const attachNextButton = useCallback((button) => {
    const previous = nextButton.current;
    if (!button && previous && previous.ownerDocument.activeElement === previous) {
      container.current?.focus();
      // Replaced by the autoplay countdown: its first button gets the focus
      // (after this commit, once the countdown is in the page)
      setTimeout(() => {
        const countdown = container.current?.querySelector(".web-player-next:not(.web-player-loading-next) button");
        if (countdown && container.current.ownerDocument.activeElement === container.current) countdown.focus();
      }, 0);
    }
    nextButton.current = button;
  }, []);
  const attachSkipButton = useCallback((button) => {
    const previous = skipButton.current;
    if (!button && previous && previous.ownerDocument.activeElement === previous) container.current?.focus();
    skipButton.current = button;
  }, []);

  useEffect(() => {
    setSkipSegments(EMPTY_SEGMENTS);
    if (!hasSkipMedia || lookupDuration <= 0) return;
    const controller = new AbortController();
    fetchSkipSegments({ tmdbId, mediaType, season, episode, malId, animeEpisode,
      duration: lookupDuration, signal: controller.signal }).then((segments) => {
      if (!controller.signal.aborted) setSkipSegments(segments);
    });
    return () => controller.abort();
  }, [src, tmdbId, mediaType, season, episode, malId, animeEpisode, lookupDuration, hasSkipMedia]);

  useEffect(() => {
    const video = videoRef.current;
    if (creditsWatched && started && !video.seeking && !reportedCredits.current &&
      hasReachedCredits(skipSegments, video.currentTime, video.duration)) {
      reportedCredits.current = true;
      callbacks.current.onProgress?.({ currentTime: video.currentTime, duration: video.duration, reachedCredits: true });
    }
    if (skipMode !== "auto" || paused || video.paused || video.seeking) return;
    const segment = activeSkipSegment(skipSegments, video.currentTime, video.duration, { automatic: true });
    if (segment) video.currentTime = segment.endTime;
  }, [skipMode, started, paused, at, duration, skipSegments, creditsWatched]);

  // timeupdate fires about 4 times a second, and each one re-renders the
  // whole player: weak TV sticks stutter when the main thread is busy. The
  // clock, the seek bar and the next-episode prompt work in whole seconds, so
  // re-render when the playhead reaches another second, or right away when it
  // enters or leaves a skip segment (whose bounds are fractions of a second).
  function updateAt() {
    const video = videoRef.current;
    const now = video.currentTime;
    // Pausing is left to onPause: a stream being replaced also reads as paused
    if (!video.paused) setPaused(false);
    setAt((previous) => (Math.floor(previous) !== Math.floor(now) ||
      skipSegmentChanged(skipSegments, previous, now, video.duration) ? now : previous));
  }

  // Any input shows the bars and restarts the wait
  function showControls() {
    setControls(true);
    clearTimeout(hideTimer.current);
    hideTimer.current = setTimeout(() => {
      if (panelRef.current) hideTimer.current = setTimeout(hideControls, CLOSE_MENU_AFTER - HIDE_BARS_AFTER);
      else hideControls();
    }, HIDE_BARS_AFTER);
  }
  function hideControls() {
    // A menu that is loading waits for its content
    if (panelRef.current && menuBusy.current) return showControls();
    if (panelRef.current) menuTimedOutAt.current = Date.now();
    // Hiding a focused control would drop the focus out of the player, and
    // its keys with it. Back on the video, Up brings the bars back.
    const active = container.current.ownerDocument.activeElement;
    const { paused: barsStay } = videoRef.current;
    if (!barsStay) backLeavesControl.current = false;
    if (panelRef.current?.contains(active)) {
      const opener = container.current.querySelector('.web-player-bar [aria-expanded="true"]');
      (barsStay && opener ? opener : container.current).focus();
    } else if (!barsStay && inBars(active)) container.current.focus();
    setPanel(null);
    setControls(false);
  }
  function inBars(element) {
    return container.current.contains(element) && !!element.closest(".web-player-top, .web-player-controls");
  }

  // A resting mouse can shake or creep, and browsers can repeat a move on the
  // same spot. None of these may keep the bars on screen, so only a quick
  // enough move counts. While dragging (the seek bar), every pixel counts.
  function handlePointerMove({ clientX, clientY, buttons }) {
    const now = Date.now();
    const last = pointerAt.current;
    pointerAt.current = { x: clientX, y: clientY };
    if (last && !buttons) {
      if (!moveStart.current || now - moveStart.current.time > POINTER_MOVE_TIME) moveStart.current = { ...last, time: now };
      const { x, y } = moveStart.current;
      if (Math.hypot(clientX - x, clientY - y) < POINTER_MOVE_MIN) return;
    }
    moveStart.current = null;
    showControls();
  }
  // A screen reader moves the focus without sending keys
  function handleFocus({ target }) {
    if (inBars(target) || panelRef.current?.contains(target)) showControls();
  }

  function showHint(message, duration) {
    setHint(message);
    clearTimeout(hintTimer.current);
    hintTimer.current = setTimeout(() => setHint(""), duration);
  }

  useEffect(() => {
    container.current?.focus();
    return () => {
      clearTimeout(hideTimer.current);
      clearTimeout(hintTimer.current);
    };
  }, []);
  // Moving the player to its picture-in-picture window, or back, drops its
  // focus. Back over the page it takes the focus from whatever it covers.
  useEffect(() => {
    const { activeElement } = container.current.ownerDocument;
    if (!activeElement?.closest('dialog, [role="dialog"], [class*="overlay"]')) container.current.focus();
  }, [pictureInPicture.floating]);
  // While in picture-in-picture, the seek and pause keys also work from the page
  useEffect(() => {
    if (!pictureInPicture.active) return undefined;
    const handlePageKey = (event) => {
      const { key, target } = event;
      if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;
      // In TV remote mode the arrows move through the page
      if (document.body.classList.contains("tv-remote")) return;
      if (target.isContentEditable || target.closest?.("[data-web-player], input, textarea, select")) return;
      if (key === "ArrowLeft") seekWithKey(-10);
      else if (key === "ArrowRight") seekWithKey(10);
      else if (key === " " && !target.closest?.("button, a, [role], [tabindex]")) {
        if (!event.repeat) togglePlay();
      } else return;
      event.preventDefault();
    };
    document.addEventListener("keydown", handlePageKey);
    return () => document.removeEventListener("keydown", handlePageKey);
  }, [pictureInPicture.active]);
  useEffect(() => {
    const update = () => setFullscreen(!!document.fullscreenElement);
    document.addEventListener("fullscreenchange", update);
    return () => document.removeEventListener("fullscreenchange", update);
  }, []);
  useEffect(() => {
    if (!carPlayback || carActive) return undefined;
    const video = videoRef.current;
    const canvas = canvasRef.current;
    if (!video || !canvas) return undefined;
    return startCanvasMirror(video, canvas, () => playbackStats.current?.frameCopied());
  }, [carPlayback, carActive, src, kind, streamId]);
  // A reminder for every video, not only when the mode is turned on
  useEffect(() => {
    if (carPlayback && started) showHint(callbacks.current.t("player.carPlaybackHint"), 4500);
  }, [carPlayback, started]);

  // Subtitles during canvas playback: parse the chosen WebVTT file and pick
  // cues from the car player's clock instead of a <video>'s text tracks.
  useEffect(() => {
    carCuesRef.current = [];
    carCaptionRef.current = "";
    setCarCaption("");
    if (!carActive || typeof selected?.id !== "string") return undefined;
    const controller = new AbortController();
    fetch(selected.id, { signal: controller.signal, credentials: "same-origin" })
      .then((response) => (response.ok ? response.text() : ""))
      .then((text) => {
        if (controller.signal.aborted || !text) return;
        carCuesRef.current = parseVttCues(text);
        const next = activeCueText(carCuesRef.current, carTimeRef.current);
        if (next !== carCaptionRef.current) {
          carCaptionRef.current = next;
          setCarCaption(next);
        }
      })
      .catch(() => {});
    return () => controller.abort();
  }, [carActive, selected?.id]);

  useEffect(() => {
    if (!carActive) return undefined;
    const video = videoRef.current;
    const canvas = canvasRef.current;
    if (!video || !canvas) return undefined;
    const streamKey = `${streamId}\n${carSrc}`;
    const sameStream = carStreamKeyRef.current === streamKey;
    carStreamKeyRef.current = streamKey;
    const toggledStart = resumeFromToggle.current;
    resumeFromToggle.current = null;
    const toggledPaused = resumePausedFromToggle.current;
    resumePausedFromToggle.current = null;
    const reloadPaused = carReloadPaused.current;
    carReloadPaused.current = null;
    const start = Math.max(0, toggledStart ?? (sameStream ? carPositionRef.current : startAtRef.current ?? 0));
    const initialPaused = reloadPaused ?? toggledPaused ?? false;
    const resumeSaved = toggledStart === null && !sameStream;
    resume.current = start;
    reportedCredits.current = false;
    setCarError(null);
    setCarLoading(true);
    setStarted(false);
    setPaused(initialPaused);
    setAt(start);
    setDuration(0);
    setBuffered(EMPTY_RANGES);
    setLevels([]);
    setQuality(-1);
    setDashTracks(EMPTY_TRACKS);
    setHint("");
    const stats = createPlaybackStats();
    playbackStats.current = stats;
    const reportOwn = callbacks.current.onProgress;
    const facade = installCarMediaFacade(video, {
      paused: initialPaused, currentTime: start, volume, muted,
    });
    carTimeRef.current = start;
    carPositionRef.current = start;
    let player = null;
    let cancelled = false;
    let reportedError = false;
    let seekTimer = null;
    let pendingSeek = null;
    let wantPaused = initialPaused;
    const report = () => callbacks.current.onProgress?.({
      currentTime: facade.state.currentTime, duration: facade.state.duration,
    });
    const interval = setInterval(() => {
      if (!facade.state.paused && !reportedError) report();
    }, 5000);
    const updateCaption = (time) => {
      const next = activeCueText(carCuesRef.current, time);
      if (next === carCaptionRef.current) return;
      carCaptionRef.current = next;
      setCarCaption(next);
    };
    // Car engine failures stay inside WebPlayer (with Retry / turn-off buttons)
    // instead of calling onError, which parents treat as fatal and unmount us.
    function reportCarError(message, detail = "") {
      if (cancelled || reportedError) return;
      reportedError = true;
      wantPaused = true;
      clearTimeout(seekTimer);
      facade.state.seeking = false;
      try { player?.pause?.(); } catch {}
      facade.state.paused = true;
      setPaused(true);
      setCarLoading(false);
      setCarError({ message, detail });
    }
    const onPauseReport = () => { if (!cancelled && !reportedError) report(); };
    video.addEventListener("pause", onPauseReport);
    facade.handlers.play = () => {
      wantPaused = false;
      if (player) return player.play();
      facade.state.paused = false;
      setPaused(false);
      return Promise.resolve();
    };
    facade.handlers.pause = () => {
      wantPaused = true;
      if (player) player.pause();
      else {
        facade.state.paused = true;
        setPaused(true);
        report();
      }
    };
    facade.handlers.volume = (value) => { player?.setVolume(value); };
    facade.handlers.muted = (value) => {
      if (!player) return;
      void Promise.resolve(player.setMuted(value)).catch(() => {});
    };
    facade.handlers.seek = (value) => {
      const max = facade.state.duration;
      const target = Math.max(0, Number.isFinite(max) && max > 0 ? Math.min(value, max) : value);
      pendingSeek = target;
      facade.state.currentTime = target;
      carPositionRef.current = target;
      facade.state.seeking = true;
      setAt(target);
      clearTimeout(seekTimer);
      seekTimer = setTimeout(() => {
        // Keep pendingSeek if the module is still loading; initial load applies it.
        if (cancelled || !player) return;
        const next = pendingSeek ?? target;
        pendingSeek = null;
        player.seek(next);
        facade.state.seeking = false;
      }, 150);
    };
    import("../web/carPlayer").then(({ CarPlayer, carPlayerAvailable }) => {
      if (cancelled) return;
      if (!carPlayerAvailable()) {
        reportCarError(callbacks.current.t(
          globalThis.isSecureContext === false ? "player.carPlaybackInsecure" : "player.carPlaybackUnsupported"
        ));
        return;
      }
      player = new CarPlayer({
        canvas,
        hooks: {
          onTime: (seconds) => {
            if (cancelled || reportedError || facade.state.seeking) return;
            facade.state.currentTime = seconds;
            carPositionRef.current = seconds;
            carTimeRef.current = seconds;
            facade.state.readyState = 4;
            updateCaption(seconds);
            facade.emit("timeupdate");
          },
          onDuration: (value) => {
            if (cancelled || reportedError) return;
            facade.state.duration = value;
            facade.emit("durationchange");
          },
          onState: (isPaused) => {
            if (cancelled) return;
            wantPaused = isPaused;
            facade.state.paused = isPaused;
            facade.emit(isPaused ? "pause" : "play");
            if (!isPaused) facade.emit("playing");
          },
          onDimensions: (width, height) => {
            if (cancelled || reportedError) return;
            facade.state.videoWidth = width;
            facade.state.videoHeight = height;
            facade.emit("resize");
          },
          onAudioBlocked: () => {
            if (cancelled || reportedError) return;
            facade.state.muted = true;
            setMuted(true);
            setAutoMuted(true);
          },
          onLoading: (loading) => { if (!cancelled && !reportedError) setCarLoading(loading); },
          onFrame: () => playbackStats.current?.frameCopied(),
          onEnded: () => {
            if (cancelled || reportedError) return;
            report();
            callbacks.current.onEnded?.();
          },
          onError: (error) => {
            reportCarError(callbacks.current.t("player.streamError"),
              `in-car player: ${error?.message || error || "playback failed"}`);
          },
        },
      });
      carPlayerRef.current = player;
      player.setBoost(carBoostRef.current);
      player.setVolume(facade.state.volume);
      player.setMuted(facade.state.muted);
      const hadPendingSeek = pendingSeek !== null;
      const loadStart = Math.max(0, pendingSeek ?? start);
      pendingSeek = null;
      clearTimeout(seekTimer);
      facade.state.seeking = false;
      facade.state.currentTime = loadStart;
      const separator = carSrc.includes("?") ? "&" : "?";
      player.load({
        url: `${carSrc}${separator}height=${carHeight}`,
        start: loadStart,
        duration: 0,
        autoplay: !wantPaused,
        resumeFromSaved: resumeSaved && !hadPendingSeek,
      }).catch((error) => {
        reportCarError(callbacks.current.t("player.streamError"),
          `in-car player: ${error?.message || error}`);
      });
    }).catch((error) => {
      reportCarError(callbacks.current.t("player.carPlaybackUnsupported"),
        error?.message || String(error));
    });
    return () => {
      cancelled = true;
      clearInterval(interval);
      clearTimeout(seekTimer);
      clearTimeout(hintTimer.current);
      video.removeEventListener("pause", onPauseReport);
      reportOwn?.({ currentTime: facade.state.currentTime, duration: facade.state.duration });
      const activePlayer = player;
      player = null;
      carPlayerRef.current = null;
      activePlayer?.destroy();
      facade.restore();
    };
  }, [carActive, carSrc, src, kind, streamId, carHeight, carRetry]);

  useEffect(() => {
    if (carActive) return undefined;
    const video = videoRef.current;
    let cancelled = false;
    let native = kind !== "hls" && kind !== "dash";
    const fixedHeight = preferredQualityHeight(storage.get(STORAGE_KEYS.PREFERRED_QUALITY));
    dashFixedHeight.current = fixedHeight > 0 && storage.get(STORAGE_KEYS.FIXED_QUALITY) === true
      ? fixedHeight : 0;
    // Per-stream state starts over (the first run is the initial state anyway)
    const toggledStart = resumeFromToggle.current;
    resumeFromToggle.current = null;
    const startPaused = resumePausedFromToggle.current;
    resumePausedFromToggle.current = null;
    resume.current = toggledStart ?? startAtRef.current;
    reportedCredits.current = false;
    setStarted(false);
    setAt(0);
    setDuration(0);
    setBuffered(EMPTY_RANGES);
    setLevels([]);
    setQuality(-1);
    setDashTracks(EMPTY_TRACKS);
    setHint("");
    if (startPaused) setPaused(true);
    const stats = createPlaybackStats();
    playbackStats.current = stats;
    const stallStarted = () => { if (!video.seeking && video.currentTime > 0) stats.stallStarted(); };
    const stallEnded = () => stats.stallEnded();
    const report = () => callbacks.current.onProgress?.({ currentTime: video.currentTime, duration: video.duration });
    // The parent's onProgress belongs to one episode. When the next stream
    // replaces this one, the parent has already moved on, so this stream's
    // last report goes through the callback it started with.
    const reportOwn = callbacks.current.onProgress;
    const interval = setInterval(() => { if (!video.paused) report(); }, 5000);
    // Autoplay with sound can be refused (iOS needs a fresh tap): then start muted.
    const tryPlay = () => {
      void video.play().catch((error) => {
        if (cancelled || error?.name !== "NotAllowedError" || video.muted) return;
        video.muted = true;
        setMuted(true);
        setAutoMuted(true);
        void video.play().catch(() => {});
      });
    };
    const startPlayback = () => {
      if (startPaused) {
        setPaused(true);
        return;
      }
      tryPlay();
    };
    const playNatively = () => {
      native = true;
      video.src = src;
      startPlayback();
    };
    if (kind === "dash") {
      const reportError = (detail) => callbacks.current.onError?.(callbacks.current.t("player.streamError"), detail);
      if (!window.MediaSource && !window.ManagedMediaSource) {
        callbacks.current.onError?.(callbacks.current.t("player.dashUnsupported"));
      } else {
        import("dashjs").then(({ MediaPlayer }) => {
          if (cancelled) return;
          const player = MediaPlayer().create();
          dash.current = player;
          let firstPeriod = true;
          // Choose from the active track's playable representations.
          player.on(MediaPlayer.events.STREAM_ACTIVATED, () => {
            if (cancelled) return;
            const available = dashLevels(player.getRepresentationsByType("video"));
            const startHeight = firstPeriod
              ? preferredQualityHeight(storage.get(STORAGE_KEYS.PREFERRED_QUALITY)) : 0;
            const index = pickPreferredLevel(available, dashFixedHeight.current || startHeight);
            const fixed = dashFixedHeight.current > 0 && index !== -1;
            player.updateSettings({ streaming: { abr: { autoSwitchBitrate: { video: !fixed } } } });
            if (index !== -1) player.setRepresentationForTypeByIndex("video", available[index].index);
            setLevels(available);
            setQuality(fixed ? index : -1);
            firstPeriod = false;
          });
          player.on(MediaPlayer.events.TEXT_TRACKS_ADDED, ({ tracks }) => {
            if (cancelled) return;
            const native = Array.from(video.textTracks);
            const used = tracks.map(({ id, lang, kind }) => native.find((track) =>
              track.label === String(id ?? lang ?? "") && track.language === (lang ?? "") && track.kind === kind,
            ));
            setDashTracks(used);
            reuseTracks((track) => used.includes(track));
          });
          player.on(MediaPlayer.events.STREAM_INITIALIZED, () => {
            if (cancelled) return;
            startPlayback();
          });
          player.on(MediaPlayer.events.ERROR, ({ error }) => {
            if (!cancelled) reportError("dash.js: " + (error?.message || error?.code || error || "unknown error"));
          });
          video.disableRemotePlayback = true;
          player.initialize(video, src, false, resume.current > 0 ? resume.current : undefined);
        }).catch((error) => {
          if (!cancelled) reportError("dash.js: " + error.message);
        });
      }
    } else if (native) playNatively();
    else {
      import("hls.js").then(({ default: Hls }) => {
        if (cancelled) return;
        if (!Hls.isSupported()) {
          if (video.canPlayType("application/vnd.apple.mpegurl")) return playNatively();
          throw new Error("HLS is unavailable in this browser");
        }
        const lowEnd = isLowEndPlaybackDevice();
        // Start from this device's last measured bandwidth, not hls.js's
        // low default (which plays the first minutes at a low level).
        const instance = new Hls({
          startPosition: resume.current || -1,
          enableInterstitialPlayback: false,
          preserveManualLevelOnError: true,
          ...hlsBandwidthConfig(),
          ...hlsDeviceConfig(lowEnd),
        });
        hls.current = instance;
        instance.on(Hls.Events.MANIFEST_PARSED, () => {
          setLevels(instance.levels);
          const startHeight = preferredQualityHeight(storage.get(STORAGE_KEYS.PREFERRED_QUALITY));
          const start = pickPreferredLevel(instance.levels, startHeight);
          const fixed = start !== -1 && storage.get(STORAGE_KEYS.FIXED_QUALITY) === true;
          // Weak devices: automatic quality no higher than the screen shows
          // (a fixed quality still plays as chosen)
          const cap = lowEnd ? screenLevelCap(instance.levels, screenPixelHeight()) : -1;
          if (cap !== -1) instance.autoLevelCapping = cap;
          if (start !== -1) {
            instance.startLevel = fixed || cap === -1 ? start : Math.min(start, cap);
            if (fixed) {
              instance.loadLevel = start;
              setQuality(start);
            }
          }
          startPlayback();
        });
        // hls.js samples bandwidth as each main fragment is buffered: keep the
        // estimate for the next stream (the first sample, then at most every
        // 10 s). Nothing is saved on teardown: the estimate then mostly
        // reflects the last seconds, often a dip the user left over.
        let lastSaved = 0;
        instance.on(Hls.Events.FRAG_BUFFERED, (_event, { frag, stats: loadStats }) => {
          if (frag.type !== "main" || frag.sn === "initSegment") return;
          stats.chunk(loadStats, frag.duration);
          const now = Date.now();
          if (now - lastSaved < 10_000) return;
          lastSaved = now;
          saveBandwidthEstimate(instance.bandwidthEstimate);
        });
        const clock = () => formatTime(video.currentTime);
        instance.on(Hls.Events.LEVEL_SWITCHED, (_event, { level }) => {
          const height = instance.levels[level]?.height;
          stats.event(`${clock()} quality → ${height ? `${height}p` : `level ${level}`}`);
        });
        instance.on(Hls.Events.FPS_DROP_LEVEL_CAPPING, (_event, { droppedLevel }) => {
          stats.event(`${clock()} too many dropped frames at ${instance.levels[droppedLevel]?.height ?? droppedLevel}p, quality capped`);
        });
        instance.on(Hls.Events.ERROR, (_event, error) => {
          stats.event(`${clock()} ${error.fatal ? "fatal " : ""}${error.details}`);
          if (!error.fatal) return;
          const status = error.response?.code ? ` (HTTP ${error.response.code})` : "";
          callbacks.current.onError?.("The stream could not play. Try another source.", `hls.js: ${error.details}${status}`);
        });
        // Some streams start after 0: jump to the first buffered frame.
        function alignFirstBuffer() {
          if (!video.buffered.length) return;
          instance.off(Hls.Events.FRAG_BUFFERED, alignFirstBuffer);
          const start = video.buffered.start(0);
          if (!resume.current && video.currentTime === 0 && start > 0) {
            video.currentTime = Math.min(start + 0.1, (start + video.buffered.end(0)) / 2);
          }
        }
        instance.on(Hls.Events.FRAG_BUFFERED, alignFirstBuffer);
        instance.on(Hls.Events.SUBTITLE_TRACKS_UPDATED, (_, { subtitleTracks }) => {
          const same = (a, b) => (a || "").toLowerCase() === (b || "").toLowerCase();
          reuseTracks(({ label, language }) => subtitleTracks.some(({ name, lang }) => same(name, label) && same(lang, language)));
        });
        instance.loadSource(src);
        instance.attachMedia(video);
      }).catch((error) => { if (!cancelled) callbacks.current.onError?.(error.message); });
    }
    const onMetadata = () => {
      setDuration(Number.isFinite(video.duration) ? video.duration : 0);
      if (native && resume.current > 0 && Number.isFinite(video.duration)) {
        video.currentTime = Math.min(resume.current, Math.max(0, video.duration - 0.25));
      }
    };
    const ended = () => { report(); callbacks.current.onEnded?.(); };
    // Keep the seek bar's buffered ranges current as data arrives (and as the
    // engine drops old data behind the playhead). The interval also catches
    // buffers that grow while paused, which timeupdate alone would miss.
    const bufferEvents = ["progress", "timeupdate", "loadedmetadata", "durationchange", "emptied"];
    let lastBuffered = "";
    const updateBuffered = () => {
      const ranges = bufferedRanges(video.buffered, video.duration);
      const key = ranges.map(({ start, end }) => `${start}:${end}`).join(",");
      if (key === lastBuffered) return;
      lastBuffered = key;
      setBuffered(ranges);
    };
    for (const name of bufferEvents) video.addEventListener(name, updateBuffered);
    const bufferTimer = setInterval(updateBuffered, 1000);
    video.addEventListener("loadedmetadata", onMetadata);
    video.addEventListener("waiting", stallStarted);
    video.addEventListener("playing", stallEnded);
    video.addEventListener("pause", stallEnded);
    video.addEventListener("pause", report);
    video.addEventListener("ended", ended);
    return () => {
      cancelled = true;
      clearInterval(interval);
      clearInterval(bufferTimer);
      clearTimeout(hintTimer.current);
      for (const name of bufferEvents) video.removeEventListener(name, updateBuffered);
      video.removeEventListener("loadedmetadata", onMetadata);
      video.removeEventListener("waiting", stallStarted);
      video.removeEventListener("playing", stallEnded);
      video.removeEventListener("pause", stallEnded);
      video.removeEventListener("pause", report);
      video.removeEventListener("ended", ended);
      reportOwn?.({ currentTime: video.currentTime, duration: video.duration });
      hls.current?.destroy();
      hls.current = null;
      dash.current?.reset();
      dash.current = null;
      if (kind === "dash") video.disableRemotePlayback = false;
      video.removeAttribute("src");
      video.load();
    };
  }, [src, kind, streamId, reuseTracks, carActive]);

  // TV remote mode: when the next-episode prompt appears while the video has
  // focus, move focus to it so OK plays the next episode (Back returns to the
  // video, where OK pauses and Left/Right seek). Not with a mouse/keyboard:
  // Space should keep pausing.
  // Once per appearance: after Back to the video it stays there, even when a
  // hint hides and re-shows the prompt.
  const promptFocused = useRef(false);
  const takeFocus = nextPrompt && inNextWindow && !hint;
  useEffect(() => {
    if (!nextPrompt) promptFocused.current = false;
  }, [nextPrompt]);
  useEffect(() => {
    if (!takeFocus || promptFocused.current || !document.body.classList.contains("tv-remote")) return;
    const doc = container.current?.ownerDocument;
    if (doc?.activeElement !== container.current) return;
    promptFocused.current = true;
    nextButton.current?.focus();
  }, [takeFocus]);

  // Opening the panel or a submenu moves focus into it.
  useEffect(() => {
    if (!panel) return;
    const target = returnTo.current && panelRef.current?.querySelector(`[data-menu="${returnTo.current}"]`);
    returnTo.current = null;
    // The episode list starts at the episode playing (or season shown)
    const playing = inEpisodePanels && panelRef.current?.querySelector('[aria-checked="true"]');
    (target || playing || panelRef.current?.querySelector(FOCUSABLE))?.focus();
  }, [panel]);

  function togglePlay() {
    const video = videoRef.current;
    if (video.paused) void video.play().catch(() => {});
    else video.pause();
  }
  function seek(delta) {
    const video = videoRef.current;
    if (Number.isFinite(video.duration)) {
      video.currentTime = Math.min(video.duration, Math.max(0, video.currentTime + delta));
    }
  }
  function skipCurrentSegment() {
    const video = videoRef.current;
    const segment = activeSkipSegment(skipSegments, video.currentTime, video.duration);
    if (segment) {
      video.currentTime = segment.endTime;
      container.current.focus();
    }
  }
  function changeVolume(value) {
    const video = videoRef.current;
    // Choosing a volume is the user's own choice: no longer "auto-muted"
    setAutoMuted(false);
    video.volume = Math.max(0, Math.min(1, value));
    video.muted = video.volume === 0;
    setVolume(video.volume);
    setMuted(video.muted);
  }
  function toggleMute() {
    const video = videoRef.current;
    setAutoMuted(false);
    video.muted = !video.muted;
    if (!video.muted && video.volume === 0) changeVolume(0.5);
    setMuted(video.muted);
  }
  // The browser refused autoplay with sound (e.g. the next episode started in
  // picture-in-picture, where nothing had been clicked yet), so it plays
  // muted. Any real click on the player is a user gesture: use it to unmute.
  // It only unmutes; playing and pausing stay with whatever was clicked:
  // - controls do their own job (the mute buttons and volume slider, marked
  //   data-mute-toggle, handle sound themselves);
  // - a click on a playing picture doesn't also pause it; on a paused one,
  //   or with the Options panel open, the picture click works as usual.
  function unmuteOnClick(event) {
    const video = videoRef.current;
    if (!autoMuted || !video?.muted) return;
    // Programmatic clicks (gamepad A/B) aren't a gesture: unmuting then would
    // make the browser pause the video instead
    if (!event.nativeEvent?.isTrusted) return;
    if (event.target.closest?.("[data-mute-toggle]")) return;
    toggleMute();
    if (event.target === video && !video.paused && !panel) {
      event.preventDefault();
      event.stopPropagation();
      showControls();
    }
  }
  function setLevel(level) {
    const player = dash.current;
    if (player) {
      dashFixedHeight.current = level === -1 ? 0 : levels[level].height;
      player.updateSettings({ streaming: { abr: { autoSwitchBitrate: { video: level === -1 } } } });
      if (level !== -1) player.setRepresentationForTypeByIndex("video", levels[level].index);
    } else if (hls.current) {
      hls.current.currentLevel = level;
    }
    setQuality(level);
  }
  function chooseQuality(value) {
    const height = preferredQualityHeight(value);
    setPreferredQuality(value);
    storage.set(STORAGE_KEYS.PREFERRED_QUALITY, value);
    if (carActive) {
      carReloadPaused.current = videoRef.current?.paused ?? false;
      return;
    }
    if (!height) {
      setFixedQuality(false);
      storage.set(STORAGE_KEYS.FIXED_QUALITY, false);
      setLevel(-1);
      return;
    }
    // A quality picked in the player applies to this stream right away, and is
    // remembered as the starting quality for the next one. ABR keeps running
    // for new streams unless the user asks for a fixed quality.
    const fixed = storage.get(STORAGE_KEYS.FIXED_QUALITY) === true;
    dashFixedHeight.current = fixed ? height : 0;
    if (!levels.length) return;
    const index = pickPreferredLevel(levels, height);
    if (index !== -1) setLevel(index);
  }
  function chooseQualityFixed(value) {
    setFixedQuality(value);
    storage.set(STORAGE_KEYS.FIXED_QUALITY, value);
    const height = preferredQualityHeight(preferredQuality);
    if (!height) return;
    if (!value) {
      setLevel(-1);
      return;
    }
    dashFixedHeight.current = height;
    if (!levels.length) return;
    const index = pickPreferredLevel(levels, height);
    if (index !== -1) setLevel(index);
  }
  function setCarModeEnabled(enabled) {
    const next = !!enabled;
    const video = videoRef.current;
    if (carSrc && video && Number.isFinite(video.currentTime)) resumeFromToggle.current = video.currentTime;
    if (carSrc && video) resumePausedFromToggle.current = video.paused;
    setCarPlayback(next);
    saveCarPlayback(next);
    setCarError(null);
  }
  function toggleCarPlayback() {
    setCarModeEnabled(!carPlayback);
  }
  function toggleCarBoost() {
    const next = !carBoost;
    carBoostRef.current = next;
    carPlayerRef.current?.setBoost(next);
    setCarBoost(next);
    saveCarVolumeBoost(next);
  }
  function retryCarPlayback() {
    const video = videoRef.current;
    if (video && Number.isFinite(video.currentTime)) resumeFromToggle.current = video.currentTime;
    carReloadPaused.current = false;
    setCarError(null);
    setCarRetry((count) => count + 1);
  }
  function fullscreen() {
    if (pictureInPicture.floating) return;
    if (document.fullscreenElement) void document.exitFullscreen?.();
    else if (container.current.requestFullscreen) void container.current.requestFullscreen().catch(() => {});
    else videoRef.current.webkitEnterFullscreen?.();
  }
  async function togglePictureInPicture() {
    if (!await pictureInPicture.toggle() && videoRef.current) {
      showHint(t("player.pictureInPictureError"), 4000);
    }
  }
  function closePanel() {
    setPanel(null);
    (inEpisodePanels ? episodesButton : optionsButton).current?.focus();
  }
  // A click outside the open panel closes it, and the clicked control still
  // does its job. The panels' own buttons close or switch it themselves. A drag
  // that started in the panel (selecting text) isn't a click outside.
  function closePanelOnOutsideClick(target) {
    const dragged = pressedInPanel.current;
    pressedInPanel.current = false;
    if (!panel || dragged) return;
    if ([panelRef, optionsButton, episodesButton].some((ref) => ref.current?.contains(target))) return;
    // Unlike closePanel, leave the focus where the click put it. A click from
    // assistive technology may not move it out of the closing panel.
    if (panelRef.current?.contains(target.ownerDocument.activeElement)) container.current.focus();
    setPanel(null);
  }
  function handleClick({ target, detail }) {
    closePanelOnOutsideClick(target);
    // After a mouse click, Left/Right seek instead of moving between controls.
    // Clicks made with a key or a TV remote (detail 0) keep the focus, and so
    // do taps: a screen reader's look the same, and would lose its place.
    const { activeElement } = target.ownerDocument;
    if (detail > 0 && pressedWithMouse.current && !panelRef.current?.contains(activeElement)) {
      backLeavesControl.current = activeElement !== container.current;
      container.current.focus();
    }
    pressedWithMouse.current = false;
    // A click counts as activity, also when the mouse itself keeps still
    showControls();
  }
  function handlePointerDown({ target, pointerType: type }) {
    pointerType.current = type;
    pressedWithMouse.current = type === "mouse";
    pressedInPanel.current = !!panelRef.current?.contains(target);
  }
  function panelBack() {
    const target = panelBackTarget(panel, allMenus, episodePanels);
    if (!target) return closePanel();
    returnTo.current = panel;
    setPanel(target);
  }
  function chooseRow(menu) {
    if (hasSubmenu(menu)) {
      menu.onOpen?.();
      setPanel(menu.id);
    } else {
      menu.onSelect?.();
      closePanel();
    }
  }
  function chooseItem(item) {
    const { select, go } = itemOutcome(item);
    if (select) item.onSelect?.();
    if (go === "close") closePanel();
    else if (go !== "stay") {
      if (item.submenu) allMenus.find((menu) => menu.id === go)?.onOpen?.();
      else returnTo.current = panel;
      setPanel(go);
    }
  }
  // Stable handlers for the memoized panel, calling this render's functions
  const panelHandlers = useRef(null);
  panelHandlers.current = { chooseRow, chooseItem, panelBack };
  const onPanelRow = useCallback((menu) => panelHandlers.current.chooseRow(menu), []);
  const onPanelItem = useCallback((item) => panelHandlers.current.chooseItem(item), []);
  const onPanelBack = useCallback(() => panelHandlers.current.panelBack(), []);
  function openEpisodes() {
    const [first] = episodePanels;
    first.onOpen?.();
    setPanel(first.id);
  }

  const playerMenus = [];
  if (hasSkipMedia) {
    const items = [
      ["off", "settings.playback.introOff"],
      ["manual", "settings.playback.introManual"],
      ["auto", "settings.playback.introAuto"],
    ].map(([mode, labelKey]) => ({
      key: mode,
      label: t(labelKey),
      selected: skipMode === mode,
      onSelect: () => {
        setSkipMode(mode);
        storage.set(STORAGE_KEYS.INTRO_SKIP_MODE, mode);
      },
    }));
    playerMenus.push({
      id: "intro-skip",
      label: t("settings.playback.introWebTitle"),
      value: items.find((item) => item.selected)?.label,
      items,
    });
  }
  if (tracks.length) {
    playerMenus.push({
      id: "subtitles", label: "Subtitles",
      value: selected?.label || "Off",
      items: [
        { key: "off", label: "Off", selected: !selected, onSelect: () => selectTrack(null) },
        ...tracks.map((track) => ({
          key: track.key, label: track.label,
          selected: selected === track, onSelect: () => selectTrack(track.id),
        })),
      ],
    });
  }
  if (carActive || kind === "hls" || kind === "dash") {
    const preferredHeight = preferredQualityHeight(preferredQuality);
    if (carActive) {
      const heights = [...new Set([480, 720, 1080, carHeight])].sort((a, b) => b - a);
      playerMenus.push({
        id: "quality", label: t("player.quality"), value: `${carHeight}p`,
        items: heights.map((height) => ({
          key: String(height), label: `${height}p`, selected: carHeight === height,
          onSelect: () => chooseQuality(height),
        })),
      });
    } else {
      const heights = new Set([480, 720, 1080]);
      if (preferredHeight > 0) heights.add(preferredHeight);
      for (const level of levels) {
        const height = Number(level?.height);
        if (Number.isFinite(height) && height > 0) heights.add(Math.round(height));
      }
      const items = [
        {
          key: "auto", label: t("player.qualityAuto"), selected: preferredHeight === 0,
          onSelect: () => chooseQuality("auto"),
        },
        ...[...heights].sort((a, b) => b - a).map((height) => ({
          key: String(height), label: `${height}p`, selected: preferredHeight === height,
          onSelect: () => chooseQuality(height),
        })),
      ];
      if (preferredHeight > 0) {
        items.push({
          key: "fixed", label: t("player.qualityFixed"), detail: t("player.qualityFixedDesc"),
          selected: fixedQuality, toggle: true, keepOpen: true,
          onSelect: () => chooseQualityFixed(!fixedQuality),
        });
      }
      playerMenus.push({
        id: "quality", label: t("player.quality"),
        value: preferredHeight > 0 ? `${preferredHeight}p` : t("player.qualityAuto"),
        items,
      });
    }
  }
  const optionMenus = [...playerMenus, ...menus, {
    id: "car-playback", label: t("player.carPlayback"),
    value: t(carPlayback ? "player.on" : "player.off"),
    onSelect: toggleCarPlayback,
  }, ...(carActive ? [{
    id: "car-volume-boost", label: t("player.carVolumeBoost"),
    value: t(carBoost ? "player.on" : "player.off"),
    onSelect: toggleCarBoost,
  }] : []), {
    id: "playback-stats", label: t("player.playbackStats"),
    value: t(showStats ? "player.on" : "player.off"),
    onSelect: () => setShowStats((value) => !value),
  }];
  const allMenus = [...optionMenus, ...(episodePanels || [])];
  const inEpisodePanels = !!episodePanels?.some((menu) => menu.id === panel);
  const busy = !!allMenus.find((menu) => menu.id === panel)?.busy;
  menuBusy.current = busy;
  // Content that has just arrived gets the full time to be read
  useEffect(() => { if (panelRef.current) showControls(); }, [busy]);

  function handleKey(event) {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const { key, target } = event;
    if (!USED_KEYS.includes(key)) return;
    // Held keys count only while they seek or move the focus (handleFocus)
    if (!event.repeat) showControls();
    if (BACK_KEYS.includes(key) && Date.now() - menuTimedOutAt.current < LATE_BACK) {
      event.preventDefault();
      event.stopPropagation();
      menuTimedOutAt.current = 0;
      return;
    }
    if (key.toLowerCase() === "f" && target.tagName !== "INPUT") {
      event.preventDefault();
      fullscreen();
      return;
    }
    const isBack = BACK_KEYS.includes(key);
    const leavesControl = isBack && backLeavesControl.current && !isAndroidApp();
    if (isBack) backLeavesControl.current = false;
    // Focus on the video itself: remote shortcuts.
    if (target === container.current) {
      const mapped = mapPlayerKey(event, { lastDownAt: lastDown.current, now: Date.now() }, { downExits: !isAndroidApp() });
      lastDown.current = mapped.lastDownAt;
      if (!mapped.action) return;
      event.preventDefault();
      event.stopPropagation();
      if (mapped.action === "playPause") togglePlay();
      if (mapped.action === "seekBack") seekWithKey(-10);
      if (mapped.action === "seekForward") seekWithKey(10);
      if (mapped.action === "showControls") {
        // A hidden control can't take the focus
        flushSync(() => setControls(true));
        (skipButton.current || playButton.current)?.focus();
      }
      // The floating window has the focus from the start: Back there isn't
      // meant to end the video
      if (mapped.action === "exit" && !leavesControl && !(isBack && pictureInPicture.floating)) onClose();
      if (mapped.action === "hintExit") showHint("Press ↓ again to exit", 1900);
      return;
    }
    // Focus on a control or in the Options panel: arrows move, Back steps out.
    const inPanel = !!panelRef.current?.contains(target);
    if (isBack && !event.repeat) {
      event.preventDefault();
      event.stopPropagation();
      if (inPanel) panelBack();
      // The prompt took focus by itself: Back means "keep watching", never close
      else if (target === nextButton.current) container.current.focus();
      else if (isAndroidApp()) onClose();
      else container.current.focus();
      return;
    }
    const direction = DIRECTIONS[key];
    if (!direction) return;
    event.preventDefault();
    event.stopPropagation();
    if (target.dataset.seek !== undefined && (direction === "left" || direction === "right")) {
      seekWithKey(direction === "left" ? -10 : 10);
      return;
    }
    const scope = inPanel ? panelRef.current : container.current;
    // Show the control bar now, not on the next render: focus() does nothing
    // on a control that is still hidden (e.g. coming from the "Next episode"
    // prompt, which shows while the bar is hidden)
    if (!event.repeat) flushSync(() => setControls(true));
    const candidates = [...scope.querySelectorAll(FOCUSABLE)]
      .filter((element) => inPanel || !panelRef.current?.contains(element));
    const next = nextControl(target, candidates, direction);
    if (next) next.focus();
    else if (inPanel && direction === "left") panelBack();
    else if (!inPanel && direction === "down") container.current.focus();
  }

  function seekWithKey(seconds) {
    showControls();
    seek(seconds);
  }

  function handleVideoClick() {
    if (panel) return closePanel();
    const revealOnly = pointerType.current === "touch" && !controls && !paused;
    showControls();
    if (!revealOnly) togglePlay();
  }

  // "Skip ending" stays unless the ending runs to the end of the episode
  // (then "Next episode" does the same). If it ends earlier, e.g. before a
  // preview, both show, stacked.
  const endingRunsOut = skipSegment && skipSegment.kind !== "intro" && duration - skipSegment.endTime <= 1;
  const showSkip = skipMode === "manual" && !!skipSegment && !overlay && !hint && !panel &&
    !(nextPrompt && endingRunsOut);
  const visible = controls || paused || !!panel;
  // Subtitles sit near the bottom of the picture, above the controls while they show.
  const captionBottom = Math.max(picture.gap + picture.height * 0.06,
    visible ? (controlsRef.current?.offsetHeight || 0) + 12 : 16);
  const captionSize = Math.min(44, Math.max(15, (picture.height || 400) * 0.055));
  const playLabel = paused ? "Play" : "Pause";
  const muteLabel = muted ? "Unmute" : "Mute";
  const playedPercent = duration > 0 ? Math.min(100, Math.max(0, at / duration * 100)) : 0;
  const bufferedAmount = bufferedAhead(buffered, at);
  const shownCaption = carActive ? carCaption : caption;
  const fullscreenLabel = isFullscreen ? "Exit full screen" : "Full screen";
  const pictureInPictureLabel = pictureInPicture.active ? "Exit picture-in-picture" : "Picture-in-picture";

  return (
    <section ref={container} className="web-player" tabIndex={0} data-web-player
      data-floating={pictureInPicture.floating}
      data-idle={!visible} aria-label={title} style={accent ? { "--wp-accent": accent } : undefined}
      onKeyDown={handleKey} onPointerMove={handlePointerMove} onClickCapture={unmuteOnClick}
      onClick={handleClick} onPointerDown={handlePointerDown}
      onWheel={showControls} onTouchMove={showControls} onScrollCapture={showControls}
      onFocus={handleFocus}>
      <video ref={videoRef} playsInline preload="metadata" onClick={handleVideoClick}
        onTimeUpdate={updateAt} onDurationChange={() => {
          const next = videoRef.current.duration;
          if (Number.isFinite(next)) setDuration(next);
        }} onPlay={() => { setPaused(false); setStarted(true); showControls(); }} onPause={() => setPaused(true)}
        onError={() => {
          const error = videoRef.current.error;
          if (error) onError?.(error.code === 4
            ? "This video format cannot play in this browser." : "The video could not play.",
          `${hls.current ? "hls.js" : "built-in player"}: error ${error.code}${error.message ? ` (${error.message})` : ""}`);
        }}>
        {!carActive && subtitles.map((track, index) => (
          <track key={`${track.src}-${index}`} data-player-subtitle kind="subtitles" src={track.src}
            default={track.src === selected?.id}
            srcLang={trackLanguage(track.lang)} label={track.label || track.lang || "Subtitles"} />
        ))}
      </video>
      {carPlayback && <canvas ref={canvasRef} className="web-player-mirror" aria-hidden="true" />}
      {carActive && carLoading && (
        <div className="web-player-car-loading" role="status">
          <div className="spinner" />
          <span>{t("player.carPlaybackLoading")}</span>
        </div>
      )}
      {carActive && carError && (
        <div className="web-player-car-error" role="alert">
          <p className="web-player-car-error-message">{carError.message}</p>
          {carError.detail && <p className="web-player-car-error-detail">{carError.detail}</p>}
          <div className="web-player-car-error-actions">
            <button type="button" className="btn btn-primary" onClick={retryCarPlayback}>{t("player.retry")}</button>
            <button type="button" className="btn btn-secondary" onClick={() => setCarModeEnabled(false)}>
              {t("player.carPlaybackTurnOff")}
            </button>
          </div>
        </div>
      )}
      {selected && !pictureInPicture.native && shownCaption && <div className="web-player-caption" aria-live="polite"
        style={{ bottom: captionBottom, fontSize: captionSize }}><span>{shownCaption}</span></div>}
      {overlay}
      {showStats && <PlaybackStatsOverlay videoRef={videoRef} hlsRef={hls} statsRef={playbackStats} kind={kind}
        carPlayback={carPlayback} />}
      {hint && <div className="web-player-hint" role="status">{hint}</div>}
      {showSkip && (
        <button ref={attachSkipButton} className="btn btn-secondary web-player-skip" onClick={skipCurrentSegment}>
          {t(skipSegment.kind === "intro" ? "player.skipIntro" : "player.skipEnding")}
        </button>
      )}
      {nextPrompt && !hint && (
        <button ref={attachNextButton} onClick={onNext}
          className={`btn btn-primary web-player-skip web-player-next-prompt${showSkip ? " web-player-next-prompt--below" : ""}`}>
          <NextEpisodeIcon /><span>{t("player.nextEpisode")}</span>
        </button>
      )}
      {autoMuted && muted && <button className="web-player-unmute" data-mute-toggle onClick={toggleMute}>
        <MutedIcon /><span>Tap to unmute</span>
      </button>}
      {!started && paused && !panel && !carError && !(carActive && carLoading) && <button className="web-player-bigplay" onClick={togglePlay} aria-label="Play">
        <PlayIcon />
      </button>}
      <div className="web-player-top" data-visible={visible}>
        <h2 className="web-player-title">{title}</h2>
        <button className="web-player-icon" onClick={onClose} aria-label="Close player" title="Close" data-gamepad-close>
          <CloseIcon />
        </button>
      </div>
      <div ref={controlsRef} className="web-player-controls" data-visible={visible}>
        <div className="web-player-timeline">
          <span>{formatTime(at)}</span>
          <div className="web-player-seek">
            <div className="web-player-seek-track" aria-hidden="true">
              {duration > 0 && buffered.map((range, index) => (
                <span key={index} className="web-player-seek-buffered" style={{
                  left: `${range.start / duration * 100}%`,
                  width: `${(range.end - range.start) / duration * 100}%`,
                }} />
              ))}
              <div className="web-player-seek-played" style={{ width: `${playedPercent}%` }} />
              {sections.map(({ kind, startTime, endTime }) => (
                <span key={`${kind}-${startTime}`} className="web-player-seek-section" style={{
                  left: `${startTime / duration * 100}%`,
                  width: `${(endTime - startTime) / duration * 100}%`,
                }} />
              ))}
            </div>
            <div className="web-player-seek-labels" aria-hidden="true">
              {sections.filter(({ kind }, index) => sections.findIndex((other) => other.kind === kind) === index)
                .map(({ kind, startTime, endTime }) => (
                  // Grows towards the middle of the bar, so it never runs off the end
                  <span key={kind} className="web-player-seek-label" style={startTime + endTime < duration
                    ? { left: `${startTime / duration * 100}%` }
                    : { right: `${(duration - endTime) / duration * 100}%` }}>
                    {t(kind === "intro" ? "player.sectionIntro" : "player.sectionEnding")}
                  </span>
                ))}
            </div>
            <input type="range" aria-label="Seek" data-seek min="0" max={duration || 1} step="0.1"
              value={Math.min(at, duration)} disabled={!duration}
              onChange={(event) => {
                const next = Number(event.target.value);
                videoRef.current.currentTime = next;
                setAt(next);
              }} />
          </div>
          <span>{formatTime(duration)}</span>
        </div>
        <div className="web-player-buffered-amount">
          {bufferedAmount >= 1 && t("player.bufferedAhead", { time: formatTime(bufferedAmount) })}
        </div>
        <div className="web-player-bar">
          <div className="web-player-actions">
            <button ref={playButton} className="web-player-icon web-player-icon--main" onClick={togglePlay}
              aria-label={playLabel} title={playLabel}>
              {paused ? <PlayIcon /> : <PauseIcon />}
            </button>
            <button className="web-player-icon" onClick={() => seek(-10)} aria-label="Back 10 seconds" title="Back 10 seconds"><SeekBackIcon /></button>
            <button className="web-player-icon" onClick={() => seek(10)} aria-label="Forward 10 seconds" title="Forward 10 seconds"><SeekForwardIcon /></button>
            <div className="web-player-volume">
              <button className="web-player-icon" data-mute-toggle onClick={toggleMute} aria-label={muteLabel} title={muteLabel}>
                {muted ? <MutedIcon /> : <VolumeIcon />}
              </button>
              <input type="range" aria-label="Volume" data-mute-toggle tabIndex={-1} min="0" max="1" step="0.05"
                value={muted ? 0 : volume} onChange={(event) => changeVolume(Number(event.target.value))} />
            </div>
          </div>
          <div className="web-player-actions">
            {onNext && <button className="web-player-pill" onClick={onNext}
              aria-label={t("player.nextEpisode")} title={t("player.nextEpisode")}>
              <NextEpisodeIcon /><span>{t("player.nextEpisode")}</span>
            </button>}
            {!!episodePanels?.length && <button ref={episodesButton} className="web-player-icon"
              aria-label={episodePanels[0].label} title={episodePanels[0].label} aria-expanded={inEpisodePanels}
              onClick={() => (inEpisodePanels ? closePanel() : openEpisodes())}>
              <EpisodesIcon />
            </button>}
            {tracks.length > 0 && <button className="web-player-icon" onClick={toggleSubtitles}
              aria-label="Closed captions" aria-pressed={!!selected} title="Closed captions">
              <SubtitlesIcon aria-hidden="true" />
            </button>}
            {!!optionMenus.length && <button ref={optionsButton} className="web-player-icon" aria-label="Options" title="Options"
              aria-expanded={!!panel && !inEpisodePanels}
              onClick={() => (panel && !inEpisodePanels ? closePanel() : setPanel("main"))}>
              <SettingsIcon />
            </button>}
            {pictureInPicture.available && <button className="web-player-icon" onClick={togglePictureInPicture}
              aria-label="Picture-in-picture" aria-pressed={pictureInPicture.active} title={pictureInPictureLabel}>
              <PictureInPictureIcon />
            </button>}
            {!pictureInPicture.floating && <button className="web-player-icon" onClick={fullscreen} aria-label={fullscreenLabel} title={fullscreenLabel}>
              {isFullscreen ? <ExitFullscreenIcon /> : <FullscreenIcon />}
            </button>}
          </div>
        </div>
      </div>
      {panel && <OptionsPanel panelRef={panelRef} menus={inEpisodePanels ? episodePanels : optionMenus} open={panel}
        onRow={onPanelRow} onItem={onPanelItem} onBack={onPanelBack} />}
    </section>
  );
}
