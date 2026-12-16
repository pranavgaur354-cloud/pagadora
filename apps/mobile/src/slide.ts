import { h } from "./dom";

/**
 * Slide to approve: a payment needs a drag across the track, so a stray tap on a phone can
 * never start one. Keyboard users press Enter or Space on the knob, which is just as deliberate.
 */
export function slideToConfirm(label: string, onConfirm: () => void): HTMLElement & { reset: () => void } {
  const knob = h("button", { class: "slide-knob", type: "button", "aria-label": label });
  const track = h("div", { class: "slide" }, h("span", { class: "slide-label", "aria-hidden": "true" }, label), knob);

  let startX = 0, dx = 0, dragging = false;
  let lastX = 0, lastT = 0, speed = 0; // px/ms over the latest pointer moves
  const max = () => track.clientWidth - knob.offsetWidth - 12; // 6px inset on each side
  const place = (x: number) => { knob.style.transform = `translateX(${x}px)`; track.style.setProperty("--fill", String(x / Math.max(max(), 1))); };
  const reset = () => { track.classList.add("springing"); place(0); setTimeout(() => track.classList.remove("springing"), 250); };

  knob.addEventListener("pointerdown", (e) => {
    dragging = true; startX = lastX = e.clientX; lastT = performance.now(); dx = 0; speed = 0;
    knob.setPointerCapture(e.pointerId);
  });
  knob.addEventListener("pointermove", (e) => {
    if (!dragging) return;
    const now = performance.now();
    if (now > lastT) speed = 0.6 * ((e.clientX - lastX) / (now - lastT)) + 0.4 * speed; // smoothed, so one jittery event can't decide
    lastX = e.clientX; lastT = now;
    dx = Math.max(0, Math.min(max(), e.clientX - startX));
    place(dx);
  });
  const release = () => {
    if (!dragging) return;
    dragging = false;
    if (performance.now() - lastT > 100) speed = 0; // finger rested before lifting
    if (isDeliberateSlide(dx / Math.max(max(), 1), Math.abs(speed))) { place(max()); onConfirm(); }
    else { reset(); track.classList.add("nudge"); setTimeout(() => track.classList.remove("nudge"), 600); }
  };
  knob.addEventListener("pointerup", release);
  knob.addEventListener("pointercancel", () => { dragging = false; reset(); });
  knob.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); place(max()); onConfirm(); } });
  knob.addEventListener("click", (e) => e.preventDefault()); // a tap alone never confirms

  return Object.assign(track, { reset });
}

/** Below this release speed (px/ms, about 1,200 px/s) the finger was steering, not flicking. */
export const MAX_RELEASE_SPEED = 1.2;

/**
 * A finished drag means "I mean to pay" only if the knob went almost all the way AND the finger
 * had slowed down by the time it let go. A fling that overshoots the end, such as a phone brushed
 * in a pocket or a hurried swipe, springs back. Same feel as iOS "slide to power off".
 * @param progress how far the knob travelled, 0 (start) to 1 (end of the track)
 * @param releaseSpeed finger speed when it lifted, in px/ms (0 if it rested first)
 */
export function isDeliberateSlide(progress: number, releaseSpeed: number): boolean {
  return progress >= 0.9 && releaseSpeed <= MAX_RELEASE_SPEED;
}
