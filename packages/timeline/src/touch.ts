import type { Listen } from "./dom.ts";
import { pinchAt } from "./geometry.ts";
import type { Viewport } from "./geometry.ts";

export interface TouchPanOptions {
  readonly surface: HTMLElement;
  /** The element that scrolls the track rows. */
  readonly scroll: HTMLElement;
  readonly listen: Listen;
  readonly getView: () => Viewport;
  /** The surface's width in CSS pixels and the ticks the view spans. */
  readonly size: () => { readonly width: number; readonly duration: number };
  readonly moveTo: (view: Viewport, scrollTop: number) => void;
}

/** Panning and pinching with fingers, on what a finger does not drag. */
export interface TouchPan {
  /** Whether fingers hold the view. */
  readonly active: boolean;
  /**
   * Takes a finger that landed where nothing is dragged, or joins it to the
   * fingers already down. `tap` runs if it lifts again without moving.
   */
  add(event: PointerEvent, tap?: (event: PointerEvent) => void): void;
}

interface Finger {
  x: number;
  y: number;
}

/** Under this distance in CSS pixels a finger is still tapping. */
const slop = 4;
/** Fingers closer than this, in CSS pixels, count as this far apart, so a pinch stays steady. */
const leastSpread = 16;

/**
 * One finger pans time and tracks together; two also zoom about the point
 * between them. The style sheet leaves vertical touches to the browser
 * (`touch-action: pan-y`), and the first move decides who takes a gesture: a
 * mostly vertical one the track list cannot follow goes to the page, so the
 * timeline never traps the page's scroll.
 */
export function createTouchPan(options: TouchPanOptions): TouchPan {
  const { surface, scroll, listen, getView, size, moveTo } = options;
  const fingers = new Map<number, Finger>();
  let tap: ((event: PointerEvent) => void) | undefined;
  // Who takes the gesture, once a finger has moved past the slop.
  let owner: "view" | "page" | null = null;
  // Where the gesture stood when a finger last came or went. Every move is
  // measured from here, so rounding never adds up.
  let base = { view: getView(), scrollTop: 0, x: 0, y: 0, spread: 1 };

  function pose(): { x: number; y: number; spread: number } {
    const [a, b] = [...fingers.values()];
    if (!a) return { x: 0, y: 0, spread: 1 };
    if (!b) return { x: a.x, y: a.y, spread: 1 };
    return {
      x: (a.x + b.x) / 2,
      y: (a.y + b.y) / 2,
      spread: Math.max(leastSpread, Math.hypot(a.x - b.x, a.y - b.y)),
    };
  }
  const anchor = (): void => {
    base = { view: getView(), scrollTop: scroll.scrollTop, ...pose() };
  };
  // Who a first move by `dx`, `dy` belongs to.
  function ownerOf(dx: number, dy: number): "view" | "page" {
    if (Math.abs(dx) >= Math.abs(dy)) return "view";
    const room =
      dy < 0
        ? scroll.scrollTop + scroll.clientHeight < scroll.scrollHeight - 1
        : scroll.scrollTop > 0;
    return room ? "view" : "page";
  }
  function end(event: PointerEvent): void {
    if (!fingers.delete(event.pointerId)) return;
    if (fingers.size) return anchor();
    const tapped = owner === null && event.type === "pointerup" ? tap : undefined;
    owner = null;
    tap = undefined;
    tapped?.(event);
  }

  listen(surface, "pointermove", (e) => {
    const finger = fingers.get(e.pointerId);
    if (!finger) return;
    if (!owner) {
      const dx = e.clientX - finger.x,
        dy = e.clientY - finger.y;
      if (Math.hypot(dx, dy) < slop) return;
      owner = ownerOf(dx, dy);
    }
    if (owner !== "view") return;
    finger.x = e.clientX;
    finger.y = e.clientY;
    const { x, y, spread } = pose();
    const left = surface.getBoundingClientRect().left;
    const { width, duration } = size();
    moveTo(
      pinchAt(base.view, base.x - left, x - left, spread / base.spread, width, duration),
      base.scrollTop + base.y - y,
    );
  });
  for (const type of ["pointerup", "pointercancel"] as const) listen(surface, type, end);
  // Keeps the browser from scrolling with a gesture the view took.
  listen(
    surface,
    "touchmove",
    (e) => {
      if (!fingers.size) return;
      const touch = e.targetTouches[0];
      const [finger] = fingers.values();
      // A browser may ask before the finger has left the slop.
      const taker =
        owner ??
        (touch && finger ? ownerOf(touch.clientX - finger.x, touch.clientY - finger.y) : null);
      if (taker === "view" && e.cancelable) e.preventDefault();
    },
    { passive: false },
  );
  return {
    get active() {
      return fingers.size > 0;
    },
    add(event, onTap) {
      // A third finger changes nothing.
      if (fingers.size > 1) return;
      // A press on a clip that became a pinch let its finger go.
      if (!surface.hasPointerCapture(event.pointerId)) surface.setPointerCapture(event.pointerId);
      fingers.set(event.pointerId, { x: event.clientX, y: event.clientY });
      if (fingers.size > 1) owner = "view";
      else tap = onTap;
      anchor();
    },
  };
}
