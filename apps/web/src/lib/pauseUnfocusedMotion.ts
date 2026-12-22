/**
 * Marks the document while its window is unfocused, so index.css can hold looping indicators.
 * One-off animations keep running: dialogs and toasts wait for them to end.
 */
export function startPauseUnfocusedMotion(targetWindow: Window = window): () => void {
  const root = targetWindow.document.documentElement;
  const update = () => {
    root.toggleAttribute("data-window-unfocused", !targetWindow.document.hasFocus());
  };
  update();
  targetWindow.addEventListener("focus", update);
  targetWindow.addEventListener("blur", update);
  return () => {
    targetWindow.removeEventListener("focus", update);
    targetWindow.removeEventListener("blur", update);
    root.removeAttribute("data-window-unfocused");
  };
}
