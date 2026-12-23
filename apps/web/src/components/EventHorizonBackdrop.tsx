import { useSyncExternalStore } from "react";
import { createPortal } from "react-dom";

import { useStableCallback } from "../hooks/useStableCallback";

import { startEventHorizon } from "./eventHorizon/scene";

const EVENT_HORIZON_THEME_ID = "event-horizon";
const INSET = '[data-slot="sidebar-inset"]';

function subscribeThemeId(onChange: () => void) {
  const observer = new MutationObserver(onChange);
  observer.observe(document.documentElement, { attributeFilter: ["data-theme-id"] });
  return () => observer.disconnect();
}

function isEventHorizonActive() {
  return document.documentElement.dataset.themeId === EVENT_HORIZON_THEME_ID;
}

function subscribeInset(onChange: () => void) {
  const observer = new MutationObserver(onChange);
  observer.observe(document.body, { childList: true, subtree: true });
  return () => observer.disconnect();
}

function getInset() {
  return document.querySelector<HTMLElement>(INSET);
}

/** Live scene for the Event Horizon theme, whose CSS places it. Without WebGL only that CSS paints. */
export function EventHorizonBackdrop() {
  const active = useSyncExternalStore(subscribeThemeId, isEventHorizonActive, () => false);
  return active ? <EventHorizonStage /> : null;
}

function EventHorizonStage() {
  // The scene shares the picture's box inside the main inset, so it must live
  // exactly where the theme's CSS already positions the fallback picture.
  const host = useSyncExternalStore(subscribeInset, getInset, () => null);

  const bindSceneRef = useStableCallback((scene: HTMLCanvasElement | null) => {
    if (!scene) return;
    const flight = document.querySelector<HTMLCanvasElement>("[data-event-horizon-flight]");
    if (!flight) return;
    return startEventHorizon(scene, flight);
  });

  return (
    <>
      <canvas
        data-event-horizon-flight=""
        className="pointer-events-none fixed inset-0 z-50 hidden size-full"
      />
      {host
        ? createPortal(
            <canvas
              ref={bindSceneRef}
              data-event-horizon-scene=""
              className="pointer-events-none absolute -z-10 opacity-0"
            />,
            host,
          )
        : null}
    </>
  );
}
