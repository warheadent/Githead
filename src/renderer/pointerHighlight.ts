/**
 * The "Light and shading" layer in styles.css sets `--pointer-light: 1` on every element it lights, so that
 * block stays the only list of lit elements. The property does not inherit, so only those elements report 1.
 */
const LIT_PROPERTY = "--pointer-light";

type PendingPoint = { x: number; y: number; target: Element | null };

/**
 * Report the pointer position to the lit elements under it, so their light follows the pointer.
 * Passive listeners only, at most one pass per frame, and only the lit elements under the pointer are written.
 * Scrolling under a still pointer moves the light onto whatever is now under it.
 */
export function attachPointerHighlight(root: Document): () => void {
  const view = root.defaultView;
  const media = view?.matchMedia?.("(hover: hover) and (pointer: fine)");
  if (!view || !media) return () => undefined;
  let frame = 0;
  // The last mouse position, kept so a scroll can re-hit-test it. Cleared when the pointer leaves the window.
  let point: PendingPoint | null = null;

  const isLit = (element: Element): element is HTMLElement =>
    element instanceof view.HTMLElement && view.getComputedStyle(element).getPropertyValue(LIT_PROPERTY).trim() === "1";

  const flush = (): void => {
    frame = 0;
    if (!point) return;
    const start = point.target?.isConnected ? point.target : root.elementFromPoint(point.x, point.y);
    const { x, y } = point;
    // A later frame without a move (a scroll) hit-tests again, since the content under the pointer moved.
    point.target = null;
    // A row and a button inside it both follow the pointer. Read every box before writing any position,
    // so the writes cannot force a second layout inside the frame.
    const targets: HTMLElement[] = [];
    for (let element = start; element; element = element.parentElement) {
      if (isLit(element)) targets.push(element);
    }
    const boxes = targets.map((target) => target.getBoundingClientRect());
    // --pointer-x-end measures from the right edge, for overlays anchored there, such as a file row's actions.
    targets.forEach((target, index) => {
      const box = boxes[index]!;
      target.style.setProperty("--pointer-x", `${Math.round(x - box.left)}px`);
      target.style.setProperty("--pointer-x-end", `${Math.round(box.right - x)}px`);
      target.style.setProperty("--pointer-y", `${Math.round(y - box.top)}px`);
    });
  };
  const schedule = (): void => {
    frame ||= view.requestAnimationFrame(flush);
  };
  const move = (event: PointerEvent): void => {
    if (!media.matches || event.pointerType !== "mouse") return;
    point = { x: event.clientX, y: event.clientY, target: event.target instanceof Element ? event.target : null };
    schedule();
  };
  const scroll = (): void => {
    if (point) schedule();
  };
  const leave = (event: PointerEvent): void => {
    if (event.relatedTarget === null) point = null;
  };

  root.addEventListener("pointermove", move, { passive: true });
  root.addEventListener("pointerout", leave, { passive: true });
  root.addEventListener("scroll", scroll, { capture: true, passive: true });
  return () => {
    root.removeEventListener("pointermove", move);
    root.removeEventListener("pointerout", leave);
    root.removeEventListener("scroll", scroll, { capture: true });
    if (frame) view.cancelAnimationFrame(frame);
    frame = 0;
    point = null;
  };
}
