import { describe, expect, it } from "vite-plus/test";

import { startPauseUnfocusedMotion } from "./pauseUnfocusedMotion";

function fakeWindow(initiallyFocused: boolean) {
  const attributes = new Set<string>();
  let focused = initiallyFocused;
  const target = Object.assign(new EventTarget(), {
    document: {
      hasFocus: () => focused,
      documentElement: {
        toggleAttribute: (name: string, force: boolean) =>
          force ? attributes.add(name) : attributes.delete(name),
        removeAttribute: (name: string) => attributes.delete(name),
      },
    },
  });
  return {
    window: target as unknown as Window,
    paused: () => attributes.has("data-window-unfocused"),
    setFocus: (next: boolean) => {
      focused = next;
      target.dispatchEvent(new Event(next ? "focus" : "blur"));
    },
  };
}

describe("startPauseUnfocusedMotion", () => {
  it("follows window focus and stops when disposed", () => {
    const fake = fakeWindow(true);
    const stop = startPauseUnfocusedMotion(fake.window);
    expect(fake.paused()).toBe(false);
    fake.setFocus(false);
    expect(fake.paused()).toBe(true);
    fake.setFocus(true);
    expect(fake.paused()).toBe(false);
    fake.setFocus(false);
    stop();
    expect(fake.paused()).toBe(false);
    fake.setFocus(false);
    expect(fake.paused()).toBe(false);
  });

  it("starts paused in a window opened behind another", () => {
    const fake = fakeWindow(false);
    startPauseUnfocusedMotion(fake.window);
    expect(fake.paused()).toBe(true);
  });
});
