import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { createPortal } from "react-dom";
import { cx } from "@/src/lib/cx.ts";
import { strings } from "@/src/lib/i18n.ts";
import { useView } from "@/src/state/store.ts";
import { IconButton } from "@/src/components/IconButton/IconButton.tsx";
import { ICONS } from "@/src/components/IconButton/icons.tsx";
import { Spinner } from "@/src/components/Spinner/Spinner.tsx";
import styles from "@/src/components/ImageViewer/ImageViewer.module.css";

/** Zoom limits, as multiples of the size at which the whole image fits the screen. */
const MIN_ZOOM = 1;
const MAX_ZOOM = 8;
/** Zoom applied by a double tap or double click on an unzoomed image, and the step of the zoom buttons and keys. */
const TAP_ZOOM = 2.5;
const STEP = 1.5;
/** Wheel zoom per pixel of scroll; trackpad pinches send much smaller deltas, so they get a larger rate. */
const WHEEL_RATE = 0.002;
const PINCH_WHEEL_RATE = 0.01;
/** Distance (px) the arrow keys move a zoomed image. */
const KEY_PAN = 60;
/** Space kept clear around the fitted image, in CSS pixels. */
const MARGIN = 16;
/** Pointer travel (px) beyond which a press counts as a drag, not a tap. */
const TAP_SLOP = 6;
/** Longest gap (ms) and distance (px) between two taps that make a double tap. */
const DOUBLE_TAP_MS = 300;
const DOUBLE_TAP_PX = 30;

/** Zoom factor and offset of the image centre from the viewer's centre, in CSS pixels. */
type View = { s: number; x: number; y: number };
type Point = { x: number; y: number };
type Size = { w: number; h: number };

const HOME: View = { s: 1, x: 0, y: 0 };
const CENTRE: Point = { x: 0, y: 0 };

/**
 * Limits the zoom to its range and the offset to what keeps the zoomed image over the viewer: along an axis
 * where the image overflows the viewer it can move until its edge meets the viewer's, otherwise it is centred.
 */
function clampView(next: View, fit: Size | null, area: Size): View {
  const s = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, next.s));
  if (!fit) return { s, x: 0, y: 0 };
  const maxX = Math.max(0, (fit.w * s - area.w) / 2);
  const maxY = Math.max(0, (fit.h * s - area.h) / 2);
  return { s, x: Math.min(maxX, Math.max(-maxX, next.x)), y: Math.min(maxY, Math.max(-maxY, next.y)) };
}

/**
 * A full-screen modal view of one image, rendered into `document.body` above the page.
 *
 * The image starts fitted to the screen. It can be zoomed (pinch, mouse wheel or trackpad pinch, double tap or
 * double click, the + and − buttons, or the + − 0 keys) and, once zoomed, dragged with one finger or the mouse
 * (or moved with the arrow keys). Zooming keeps the point under the fingers or cursor in place, and the offset
 * is clamped so a zoomed image always covers the viewer along each axis it overflows, and stays centred along
 * an axis it doesn't.
 *
 * It closes on the close button, Escape, or a tap or click on the backdrop outside the image; a drag or pinch
 * that ends on the backdrop doesn't close it. Focus moves to the close button on opening, stays within the
 * viewer's buttons while open, and returns to the element that had it on closing.
 *
 * Mount it only while open, so every opening starts unzoomed, and key it by `src` if one mounted viewer is
 * switched between images.
 */
export function ImageViewer({ src, alt, onClose }: { src: string; alt: string; onClose: () => void }) {
  const { settings } = useView();
  const t = strings(settings.lang);
  const [view, setView] = useState<View>(HOME);
  // Transitions are used for button, key and double-tap zooms, but not while a finger or the wheel drives the
  // view, where an eased transform would lag behind the input.
  const [animate, setAnimate] = useState(false);
  // The size at which the whole image fits the viewer, known once the image has loaded.
  const [fit, setFit] = useState<Size | null>(null);
  const [failed, setFailed] = useState(false);
  const dialogRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const imgRef = useRef<HTMLImageElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);

  // The latest view and fit, kept in step with every update (not after the render), so several events in one
  // frame (fast wheel ticks, a second finger landing mid-drag) each build on the one before.
  const viewRef = useRef(view);
  const fitRef = useRef(fit);

  // The pointers currently pressed on the stage, and the state each gesture is measured from. The gesture is
  // re-based whenever a pointer is added or lifted, so going from two fingers to one continues as a drag.
  const pointers = useRef(new Map<number, Point>());
  const gesture = useRef<{ view: View; points: Point[]; moved: boolean; onImage: boolean }>({
    view: HOME,
    points: [],
    moved: false,
    onImage: false,
  });
  const lastTap = useRef<{ time: number; at: Point } | null>(null);
  // Set when a still tap on the backdrop ends; the click that follows it closes the viewer. Closing on the
  // click rather than the pointerup keeps the viewer mounted until the click is delivered, so a touch
  // browser's click doesn't land on whatever is under the finger behind it (such as the cover that opened it).
  const closeOnClick = useRef(false);

  /** The viewer's size: the stage box, which on phones can differ from the window while toolbars move. */
  const area = (): Size => {
    const stage = stageRef.current;
    return stage?.clientWidth
      ? { w: stage.clientWidth, h: stage.clientHeight }
      : { w: window.innerWidth, h: window.innerHeight };
  };

  /** Converts client coordinates to coordinates relative to the viewer's centre, where the image is centred. */
  const fromCentre = (clientX: number, clientY: number): Point => {
    const box = stageRef.current?.getBoundingClientRect();
    const size = area();
    return { x: clientX - (box?.left ?? 0) - size.w / 2, y: clientY - (box?.top ?? 0) - size.h / 2 };
  };

  const clamp = (next: View) => clampView(next, fitRef.current, area());

  /** Zooms `from` to `s`, keeping the point `at` (relative to the viewer's centre) over the same spot. */
  const zoomAt = (from: View, s: number, at: Point): View => {
    const target = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, s));
    const k = target / from.s;
    return clamp({ s: target, x: at.x - (at.x - from.x) * k, y: at.y - (at.y - from.y) * k });
  };

  const show = (next: View, eased: boolean) => {
    viewRef.current = next;
    setAnimate(eased);
    setView(next);
  };

  // The handlers registered in effects below call the latest render's functions through this ref, so they
  // are registered once and never see an earlier render's closures.
  const handlers = useRef<{ wheel: (e: WheelEvent) => void; key: (e: KeyboardEvent) => void }>({
    wheel: () => undefined,
    key: () => undefined,
  });

  /** Fits the loaded image to the viewer, scaling small images up and large ones down. */
  const measure = useCallback(() => {
    const img = imgRef.current;
    const stage = stageRef.current;
    if (!img?.naturalWidth || !img.naturalHeight) return;
    const size = stage?.clientWidth
      ? { w: stage.clientWidth, h: stage.clientHeight }
      : { w: window.innerWidth, h: window.innerHeight };
    const scale = Math.min(
      (size.w - 2 * MARGIN) / img.naturalWidth,
      (size.h - 2 * MARGIN) / img.naturalHeight,
    );
    const next = { w: img.naturalWidth * scale, h: img.naturalHeight * scale };
    fitRef.current = next;
    setFit(next);
    // The view is re-clamped to the new size, so a zoomed image stays over the viewer after a rotation.
    viewRef.current = clampView(viewRef.current, next, size);
    setView(viewRef.current);
  }, []);

  useEffect(() => {
    handlers.current = {
      wheel: (e) => {
        e.preventDefault();
        const lines = e.deltaMode === WheelEvent.DOM_DELTA_LINE ? 16 : 1;
        const pages = e.deltaMode === WheelEvent.DOM_DELTA_PAGE ? area().h : 1;
        const rate = e.ctrlKey ? PINCH_WHEEL_RATE : WHEEL_RATE;
        const from = viewRef.current;
        const s = from.s * Math.exp(-e.deltaY * lines * pages * rate);
        show(zoomAt(from, s, fromCentre(e.clientX, e.clientY)), false);
      },
      key: (e) => {
        if (e.key === "Escape") {
          onClose();
          return;
        }
        if (e.key === "Tab") {
          wrapFocus(e);
          return;
        }
        // Browser shortcuts (Ctrl/Cmd with + − 0 for page zoom, Alt+arrows for history) are left alone.
        if (e.ctrlKey || e.metaKey || e.altKey) return;
        const from = viewRef.current;
        // Arrow keys move the view, so the image moves the opposite way.
        const next: Partial<Record<string, View>> = {
          "+": zoomAt(from, from.s * STEP, CENTRE),
          "=": zoomAt(from, from.s * STEP, CENTRE),
          "-": zoomAt(from, from.s / STEP, CENTRE),
          "0": HOME,
          ArrowLeft: clamp({ ...from, x: from.x + KEY_PAN }),
          ArrowRight: clamp({ ...from, x: from.x - KEY_PAN }),
          ArrowUp: clamp({ ...from, y: from.y + KEY_PAN }),
          ArrowDown: clamp({ ...from, y: from.y - KEY_PAN }),
        };
        const target = next[e.key];
        if (!target) return;
        e.preventDefault();
        show(target, true);
      },
    };
  });

  // Focus moves into the viewer on opening and back to the opener on closing. Where a click doesn't focus
  // the button it pressed (Safari), there is no opener and the caller restores focus itself.
  useEffect(() => {
    const active = document.activeElement;
    const opener = active instanceof HTMLElement && active !== document.body ? active : null;
    closeRef.current?.focus();
    return () => {
      opener?.focus({ preventScroll: true });
    };
  }, []);

  // Refits the image when the window resizes or the phone rotates.
  useEffect(() => {
    window.addEventListener("resize", measure);
    return () => {
      window.removeEventListener("resize", measure);
    };
  }, [measure]);

  // The wheel zooms around the cursor anywhere in the viewer, including over its buttons, and the page behind
  // must not scroll; React's wheel listeners are passive, so this one is registered directly. Trackpad pinches
  // arrive as wheel events with ctrlKey set. Safari's own pinch gestures, which would zoom the whole page, are
  // cancelled too.
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    const onWheel = (e: WheelEvent) => {
      handlers.current.wheel(e);
    };
    const onGesture = (e: Event) => {
      e.preventDefault();
    };
    const onKey = (e: KeyboardEvent) => {
      handlers.current.key(e);
    };
    dialog.addEventListener("wheel", onWheel, { passive: false });
    dialog.addEventListener("gesturestart", onGesture);
    dialog.addEventListener("gesturechange", onGesture);
    document.addEventListener("keydown", onKey);
    return () => {
      dialog.removeEventListener("wheel", onWheel);
      dialog.removeEventListener("gesturestart", onGesture);
      dialog.removeEventListener("gesturechange", onGesture);
      document.removeEventListener("keydown", onKey);
    };
  }, []);

  /** Starts a new gesture from the current view and pointers. */
  const rebase = (moved: boolean, onImage: boolean) => {
    gesture.current = { view: viewRef.current, points: [...pointers.current.values()], moved, onImage };
  };

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    const first = pointers.current.size === 0;
    if (first) closeOnClick.current = false;
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    rebase(!first, first ? e.target === imgRef.current : gesture.current.onImage);
  };

  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!pointers.current.has(e.pointerId)) return;
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const g = gesture.current;
    const [a, b] = pointers.current.values();
    const [a0, b0] = g.points;
    if (!a || !a0) return;
    if (b && b0) {
      // Pinch: the zoom follows the change in finger spread, and the point under the starting midpoint
      // follows the midpoint, so the fingers can zoom and drag at once.
      const spread = Math.hypot(b.x - a.x, b.y - a.y);
      const spread0 = Math.hypot(b0.x - a0.x, b0.y - a0.y) || 1;
      const mid = fromCentre((a.x + b.x) / 2, (a.y + b.y) / 2);
      const mid0 = fromCentre((a0.x + b0.x) / 2, (a0.y + b0.y) / 2);
      const s = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, (g.view.s * spread) / spread0));
      const k = s / g.view.s;
      g.moved = true;
      show(clamp({ s, x: mid.x - (mid0.x - g.view.x) * k, y: mid.y - (mid0.y - g.view.y) * k }), false);
      return;
    }
    const dx = a.x - a0.x;
    const dy = a.y - a0.y;
    if (!g.moved && Math.hypot(dx, dy) < TAP_SLOP) return;
    g.moved = true;
    show(clamp({ ...g.view, x: g.view.x + dx, y: g.view.y + dy }), false);
  };

  // Ends a pointer on pointerup, pointercancel or a lost capture (which also follows every pointerup, and
  // then finds the pointer already gone), so no pointer is left behind to turn the next touch into a pinch.
  const onPointerEnd = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!pointers.current.delete(e.pointerId)) return;
    if (pointers.current.size > 0) {
      rebase(true, gesture.current.onImage);
      return;
    }
    const g = gesture.current;
    if (g.moved || e.type !== "pointerup") return;
    // A tap or click that didn't move: outside the image it closes the viewer (on the click that follows); on
    // the image, a second one in quick succession toggles between fitted and zoomed in on that point.
    if (!g.onImage) {
      closeOnClick.current = true;
      return;
    }
    const at = { x: e.clientX, y: e.clientY };
    const prev = lastTap.current;
    if (
      prev &&
      e.timeStamp - prev.time < DOUBLE_TAP_MS &&
      Math.hypot(at.x - prev.at.x, at.y - prev.at.y) < DOUBLE_TAP_PX
    ) {
      lastTap.current = null;
      const from = viewRef.current;
      show(from.s > MIN_ZOOM ? HOME : zoomAt(from, TAP_ZOOM, fromCentre(at.x, at.y)), true);
    } else {
      lastTap.current = { time: e.timeStamp, at };
    }
  };

  const zoomBy = (factor: number) => {
    const from = viewRef.current;
    show(zoomAt(from, from.s * factor, CENTRE), true);
  };

  return createPortal(
    <div ref={dialogRef} className={styles.viewer} role="dialog" aria-modal="true" aria-label={alt}>
      <div
        ref={stageRef}
        className={styles.stage}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerEnd}
        onPointerCancel={onPointerEnd}
        onLostPointerCapture={onPointerEnd}
        onClick={() => {
          if (closeOnClick.current) onClose();
        }}
      >
        {failed ? (
          <p className={styles.status}>{t.imageError}</p>
        ) : (
          <>
            {!fit && (
              <p className={cx(styles.status, styles.pending)} aria-live="polite">
                <Spinner label={t.loading} className={styles.spinner} />
              </p>
            )}
            <img
              ref={imgRef}
              className={cx(
                styles.img,
                animate && styles.animate,
                view.s > MIN_ZOOM && styles.zoomed,
                !fit && styles.loading,
              )}
              src={src}
              alt={alt}
              draggable={false}
              onLoad={measure}
              onError={() => {
                setFailed(true);
              }}
              style={{
                width: fit?.w,
                height: fit?.h,
                transform: `translate(${String(view.x)}px, ${String(view.y)}px) scale(${String(view.s)})`,
              }}
            />
          </>
        )}
      </div>
      <IconButton
        ref={closeRef}
        className={styles.close}
        icon={ICONS.close}
        label={t.closeImage}
        onClick={onClose}
      />
      {!failed && (
        <div className={styles.zoom}>
          <IconButton
            icon={ICONS.minus}
            label={t.zoomOut}
            onClick={() => {
              zoomBy(1 / STEP);
            }}
          />
          <IconButton
            icon={ICONS.plus}
            label={t.zoomIn}
            onClick={() => {
              zoomBy(STEP);
            }}
          />
        </div>
      )}
    </div>,
    document.body,
  );

  // Keeps Tab and Shift+Tab on the viewer's buttons, wrapping between the first and last.
  function wrapFocus(e: KeyboardEvent) {
    const buttons = [...(dialogRef.current?.querySelectorAll<HTMLElement>("button:not([disabled])") ?? [])];
    const first = buttons[0];
    const last = buttons[buttons.length - 1];
    if (!first || !last) return;
    const inside = dialogRef.current?.contains(document.activeElement) ?? false;
    if (e.shiftKey && (document.activeElement === first || !inside)) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && (document.activeElement === last || !inside)) {
      e.preventDefault();
      first.focus();
    }
  }
}
