import { useEffect, useRef, useState } from "react";
import { BTN, useGamepadLoop } from "./gamepad";
import {
  moveGamepadFocus,
  confirmGamepadFocus,
  dismissActiveOverlay,
  ensureInitialFocus,
  clearGamepadFocus,
  hasActiveOverlay,
  setGamepadFocus,
} from "./gamepadSpatialNav";
import { isPlayerGamepadActive } from "./gamepadPlayerState";

const DIRECTION_KEYS = { up: "ArrowUp", down: "ArrowDown", left: "ArrowLeft", right: "ArrowRight" };

// The browser player moves the focus itself, as for a TV remote: with its bars
// hidden, spatial navigation would find only the page behind it. False when no
// player is open, or a dialog is open over it.
export function sendKeyToPlayer(key, repeat = false) {
  const player = document.querySelector("[data-web-player]");
  if (!player || hasActiveOverlay()) return false;
  const focused = () => (player.contains(document.activeElement) ? document.activeElement : player);
  const target = focused();
  if (key === "Enter" && target !== player) target.click();
  else target.dispatchEvent(new KeyboardEvent("keydown", { key, repeat, bubbles: true, cancelable: true }));
  const next = focused();
  if (next === player) clearGamepadFocus();
  else setGamepadFocus(next);
  return true;
}

/**
 * App-wide gamepad → UI navigation. Mount once near the root (App.jsx).
 *
 *  D-pad / left stick  → move focus between cards, buttons, links
 *  A (Xbox) / Cross    → activate the focused element
 *  B (Xbox) / Circle   → close the open modal, else navigate back
 *  Start                → open search
 *
 * Automatically no-ops whenever a video is playing, since the webview
 * takes over gamepad input for playback controls at that point. When
 * `enabled` is false (the "controller support" setting is off), no
 * requestAnimationFrame poll loop runs at all.
 */
export function useGamepadNav({ enabled, onBack, onOpenSearch }) {
  const [connected, setConnected] = useState(false);

  const onBackRef = useRef(onBack);
  onBackRef.current = onBack;
  const onOpenSearchRef = useRef(onOpenSearch);
  onOpenSearchRef.current = onOpenSearch;

  useGamepadLoop(
    {
      onConnectionChange: setConnected,
      onDirection: (dir, held) => {
        if (sendKeyToPlayer(DIRECTION_KEYS[dir], held)) return;
        ensureInitialFocus();
        moveGamepadFocus(dir);
      },
      onButtonDown: (i) => {
        if (i === BTN.A) {
          if (sendKeyToPlayer("Enter")) return;
          ensureInitialFocus();
          confirmGamepadFocus();
        } else if (i === BTN.B) {
          if (sendKeyToPlayer("Escape")) return;
          if (!dismissActiveOverlay()) onBackRef.current?.();
        } else if (i === BTN.START) {
          onOpenSearchRef.current?.();
        }
      },
    },
    () => !isPlayerGamepadActive(),
    enabled, // gate the whole requestAnimationFrame poll loop, not just dispatch
  );

  useEffect(() => {
    if (!enabled) {
      clearGamepadFocus();
      setConnected(false);
    }
  }, [enabled]);

  return { connected };
}
