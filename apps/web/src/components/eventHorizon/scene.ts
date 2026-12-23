import { type BlackHoleRenderer, createBlackHoleRenderer, HOLE_CENTER } from "./blackHoleRenderer";
import { captureMessage, createFlight, type Flight, type SentMessage } from "./messageFlight";

const COMPOSER = '[data-slot="composer-host"]';
const EDITOR = ".composer-tiptap";
const SUBMIT = '[data-chat-composer-form] button[type="submit"]';
const CONVERSATION = "[data-timeline-row-kind]";
const WORKING =
  '[data-timeline-row-kind="working"],[data-chat-composer-form] button[aria-label^="Stop"]:not([aria-label*="voice"])';
const LIT_PANELS =
  '[data-app-sidebar] [data-slot="sidebar-inner"],[data-thread-details-card],[data-slot="composer-host"]';

const IDLE_FPS = 20;
const WORKING_FPS = 30;
const EFFECT_FPS = 60;
const PROBE_MS = 200;
const SEND_CONFIRM_MS = 600;
const PANEL_LIGHT_REACH = 240;

const clamp = (value: number, low = 0, high = 1) => Math.min(high, Math.max(low, value));
const smooth = (from: number, to: number, value: number) => {
  const x = clamp((value - from) / (to - from));
  return x * x * (3 - 2 * x);
};
const easeOut = (value: number) => 1 - (1 - clamp(value)) ** 2.4;

/**
 * Runs the live black hole and its reactions: a sent message falls in, a finished run sends out a
 * wave, a thread change stirs the disk, and nearby panels catch the pointer's light.
 *
 * It reads the page instead of hooking into chat state, so nothing here runs for other themes.
 */
export function startEventHorizon(canvas: HTMLCanvasElement, overlay: HTMLCanvasElement) {
  const root = document.documentElement;
  const abort = new AbortController();
  const { signal } = abort;
  const still = window.matchMedia("(prefers-reduced-motion: reduce)");

  let renderer: BlackHoleRenderer;
  try {
    renderer = createBlackHoleRenderer(canvas);
  } catch (error) {
    console.warn(error);
    return () => {};
  }

  let ready = false;
  let timer = 0;
  let raf = 0;
  let last = performance.now();
  let time = 0;
  let phase = 0.2;
  let conversation = false;
  let working = false;
  let shade = 0;
  let work = 0;
  let sentAt = -Infinity;
  let doneAt = -Infinity;
  let turnedAt = -Infinity;
  let path = window.location.pathname;
  let flight: Flight | null = null;
  let glowBox = { x: 0.5, bottom: 0.9, halfWidth: 0.25 };
  let panels: HTMLElement[] = [];

  const visible = () => document.visibilityState === "visible";
  const reacting = (now: number) =>
    now - sentAt < 2200 || now - doneAt < 2400 || now - turnedAt < 900 || flight !== null;
  const settling = () =>
    Math.abs(shade - (conversation ? 1 : 0)) > 0.01 || Math.abs(work - (working ? 1 : 0)) > 0.01;

  const fail = (error: unknown) => {
    console.warn(error);
    delete root.dataset.eventHorizonLive;
    stop();
  };

  const draw = (now: number) => {
    const dt = Math.min((now - last) / 1000, 0.1);
    last = now;
    time += dt;
    const ease = 1 - Math.exp(-dt * 3);
    shade += ((conversation ? 1 : 0) - shade) * ease;
    work += ((working ? 1 : 0) - work) * ease;

    const sent = (now - sentAt) / 1000;
    const done = (now - doneAt) / 1000;
    const turned = (now - turnedAt) / 1000;
    const hit = smooth(0.35, 0.62, sent) * (1 - smooth(0.7, 1.9, sent));
    const finish = smooth(0, 0.2, done) * (1 - smooth(0.4, 1.8, done));
    const stir = smooth(0, 0.1, turned) * (1 - smooth(0.15, 0.85, turned));
    phase += (dt / 7) * (1 + work * 0.7 + hit * 2.5 + stir * 3.5);

    const sendWave = clamp((sent - 0.6) / 1.2);
    const doneWave = clamp(done / 1.9);
    const waving = done < 1.9 && done >= 0 ? doneWave : sendWave;
    const waveScale = done < 1.9 && done >= 0 ? 1 : 0.6;

    renderer.draw({
      time,
      phase,
      flare: hit * 0.7 + finish * 0.5 + stir * 0.22,
      infall: clamp((sent - 0.45) / 0.8),
      infallStrength: 2.6 * smooth(0.4, 0.55, sent) * (1 - smooth(1.05, 1.35, sent)),
      waveRadius: 0.12 + easeOut(waving) * 1.7,
      waveStrength: waving > 0 && waving < 1 ? waveScale * (1 - waving) ** 1.4 : 0,
      glow: smooth(0, 0.16, sent) * (1 - smooth(0.45, 1.7, sent)),
      glowBox,
      shade: shade * (1 - 0.6 * Math.max(hit, finish * 0.6)),
      exposure: 1 + 0.55 * work * shade,
      work,
    });

    if (flight) {
      const rect = canvas.getBoundingClientRect();
      const target = {
        x: rect.left + rect.width * HOLE_CENTER.x,
        y: rect.top + rect.height * HOLE_CENTER.y,
        scale: rect.height,
      };
      if (!flight.draw(now, target)) flight = null;
    }
  };

  const schedule = () => {
    window.clearTimeout(timer);
    cancelAnimationFrame(raf);
    if (signal.aborted || !visible()) return;
    const now = performance.now();
    const active = reacting(now);
    if (ready && !active && !settling() && (still.matches || !document.hasFocus())) return;
    const fps = !ready || active ? EFFECT_FPS : working ? WORKING_FPS : IDLE_FPS;
    // A timer paces frames, so a 240 Hz screen does not wake the page 240 times a second.
    timer = window.setTimeout(
      () => {
        raf = requestAnimationFrame((at) => {
          try {
            if (ready) draw(at);
            else if (renderer.prepare()) {
              ready = true;
              last = at;
              draw(at);
              root.dataset.eventHorizonLive = "";
            }
          } catch (error) {
            fail(error);
            return;
          }
          schedule();
        });
      },
      Math.max(0, 1000 / fps - (now - last) - 2),
    );
  };

  const wake = () => {
    if (performance.now() - last > 400) last = performance.now();
    schedule();
  };

  const probe = () => {
    if (!visible()) return;
    const nextConversation = document.querySelector(CONVERSATION) !== null;
    const nextWorking = document.querySelector(WORKING) !== null;
    const moved = window.location.pathname !== path;
    const changed = nextConversation !== conversation || nextWorking !== working || moved;
    if (moved) {
      path = window.location.pathname;
      if (!still.matches && performance.now() - sentAt > 1500) turnedAt = performance.now();
    } else if (working && !nextWorking && !still.matches) {
      doneAt = performance.now();
      root.dataset.eventHorizonPulse = "done";
      window.setTimeout(() => delete root.dataset.eventHorizonPulse, 1600);
    }
    conversation = nextConversation;
    working = nextWorking;
    panels = [...document.querySelectorAll<HTMLElement>(LIT_PANELS)];
    if (changed) wake();
  };
  const probing = window.setInterval(probe, PROBE_MS);

  const launch = (message: SentMessage) => {
    sentAt = performance.now();
    const rect = canvas.getBoundingClientRect();
    glowBox = {
      x: (message.box.left + message.box.width / 2 - rect.left) / rect.width,
      bottom: (message.box.bottom - rect.top) / rect.height,
      halfWidth: message.box.width / 2 / rect.width,
    };
    flight = createFlight(overlay, message);
    root.dataset.eventHorizonPulse = "sent";
    window.setTimeout(() => delete root.dataset.eventHorizonPulse, 1100);
    wake();
  };

  /** Enter can also pick a menu entry, so the send counts only once the composer has emptied. */
  const watchSend = () => {
    if (still.matches || !ready) return;
    const editor = document.querySelector<HTMLElement>(EDITOR);
    const composer = document.querySelector<HTMLElement>(COMPOSER);
    const message = editor && composer ? captureMessage(editor, composer) : null;
    if (!message) return;
    const startedAt = performance.now();
    const check = () => {
      if (signal.aborted) return;
      const current = document.querySelector<HTMLElement>(EDITOR);
      if (current && current.innerText.trim() === "") launch(message);
      else if (performance.now() - startedAt < SEND_CONFIRM_MS) window.setTimeout(check, 32);
    };
    window.setTimeout(check, 16);
  };
  document.addEventListener(
    "keydown",
    (event) => {
      if (event.key !== "Enter" || event.shiftKey || event.isComposing) return;
      if (event.target instanceof Element && event.target.closest(EDITOR)) watchSend();
    },
    { capture: true, signal },
  );
  document.addEventListener(
    "click",
    (event) => {
      if (event.target instanceof Element && event.target.closest(SUBMIT)) watchSend();
    },
    { capture: true, signal },
  );

  let pointerFrame = 0;
  let pointerAt = 0;
  const lightPanels = (x: number, y: number) => {
    for (const panel of panels) {
      const box = panel.getBoundingClientRect();
      const dx = Math.max(box.left - x, 0, x - box.right);
      const dy = Math.max(box.top - y, 0, y - box.bottom);
      const near = 1 - clamp(Math.hypot(dx, dy) / PANEL_LIGHT_REACH);
      if (near === 0 && panel.dataset.ehNear === undefined) continue;
      if (near === 0) delete panel.dataset.ehNear;
      else panel.dataset.ehNear = "";
      panel.style.setProperty("--eh-near", near.toFixed(2));
      panel.style.setProperty("--eh-mx", `${Math.round(x - box.left)}px`);
      panel.style.setProperty("--eh-my", `${Math.round(y - box.top)}px`);
    }
  };
  document.addEventListener(
    "pointermove",
    (event) => {
      if (still.matches || pointerFrame !== 0 || event.timeStamp - pointerAt < 15) return;
      pointerAt = event.timeStamp;
      pointerFrame = requestAnimationFrame(() => {
        pointerFrame = 0;
        lightPanels(event.clientX, event.clientY);
      });
    },
    { passive: true, signal },
  );

  window.addEventListener("focus", wake, { signal });
  document.addEventListener("visibilitychange", wake, { signal });
  canvas.addEventListener(
    "webglcontextlost",
    () => fail(new Error("Event Horizon lost its WebGL context.")),
    { signal },
  );

  function stop() {
    abort.abort();
    window.clearInterval(probing);
    window.clearTimeout(timer);
    cancelAnimationFrame(raf);
    cancelAnimationFrame(pointerFrame);
    flight?.cancel();
    renderer.dispose();
    delete root.dataset.eventHorizonLive;
    delete root.dataset.eventHorizonPulse;
    for (const panel of panels) {
      delete panel.dataset.ehNear;
      for (const name of ["--eh-near", "--eh-mx", "--eh-my"]) panel.style.removeProperty(name);
    }
  }

  probe();
  schedule();
  return stop;
}
