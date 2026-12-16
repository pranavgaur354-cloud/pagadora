import { h } from "./dom";

/**
 * Slide to approve: a payment needs a drag across the track, so a stray tap on a phone can
 * never start one. Keyboard users press Enter or Space on the knob, which is just as deliberate.
 */
export function slideToConfirm(label: string, onConfirm: () => void): HTMLElement & { reset: () => void } {
  const knob = h("button", { class: "slide-knob", type: "button", "aria-label": label });
  const track = h("div", { class: "slide" }, h("span", { class: "slide-label", "aria-hidden": "true" }, label), knob);

  let startX = 0, startT = 0, dx = 0, dragging = false;
  const max = () => track.clientWidth - knob.offsetWidth - 12; // 6px inset on each side
  const place = (x: number) => { knob.style.transform = `translateX(${x}px)`; track.style.setProperty("--fill", String(x / Math.max(max(), 1))); };
  const reset = () => { track.classList.add("springing"); place(0); setTimeout(() => track.classList.remove("springing"), 250); };

  knob.addEventListener("pointerdown", (e) => {
    dragging = true; startX = e.clientX; startT = performance.now(); dx = 0;
    knob.setPointerCapture(e.pointerId);
  });
  knob.addEventListener("pointermove", (e) => {
    if (!dragging) return;
    dx = Math.max(0, Math.min(max(), e.clientX - startX));
    place(dx);
  });
  const release = () => {
    if (!dragging) return;
    dragging = false;
    if (isDeliberateSlide(dx / Math.max(max(), 1), performance.now() - startT)) { place(max()); onConfirm(); }
    else { reset(); track.classList.add("nudge"); setTimeout(() => track.classList.remove("nudge"), 600); }
  };
  knob.addEventListener("pointerup", release);
  knob.addEventListener("pointercancel", () => { dragging = false; reset(); });
  knob.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); place(max()); onConfirm(); } });
  knob.addEventListener("click", (e) => e.preventDefault()); // a tap alone never confirms

  return Object.assign(track, { reset });
}

/**
 * Decides whether a finished drag counts as "I mean to pay".
 * @param progress how far the knob travelled, 0 (start) to 1 (end of the track)
 * @param durationMs how long the finger was down
 */
export function isDeliberateSlide(progress: number, durationMs: number): boolean {
  // TODO(you): choose the rule. Temporary: most of the way across.
  void durationMs;
  return progress >= 0.9;
}
