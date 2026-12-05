/**
 * Every element the "Light and shading" layer in styles.css paints a pointer highlight on.
 * A selector added there has to be covered here, or its highlight stays off screen.
 */
export const POINTER_HIGHLIGHT_TARGETS = "button[data-variant], .branch-pill, .file-row, .history-row, .commit-file-row, .quick-switcher-option";

/**
 * Report the pointer position to the element under it, so its highlight follows the pointer.
 * One passive listener, at most one write per frame, and only on the hovered targets.
 */
export function attachPointerHighlight(root: Document): () => void {
  const media = window.matchMedia?.("(hover: hover) and (pointer: fine)");
  if (!media) return () => undefined;
  let frame = 0;
  let pending: PointerEvent | null = null;
  const flush = (): void => {
    frame = 0;
    const event = pending;
    pending = null;
    if (!event || !(event.target instanceof Element)) return;
    // A row and a button inside it both follow the pointer.
    for (let target = event.target.closest<HTMLElement>(POINTER_HIGHLIGHT_TARGETS); target; target = target.parentElement?.closest<HTMLElement>(POINTER_HIGHLIGHT_TARGETS) ?? null) {
      const bounds = target.getBoundingClientRect();
      target.style.setProperty("--pointer-x", `${Math.round(event.clientX - bounds.left)}px`);
      target.style.setProperty("--pointer-y", `${Math.round(event.clientY - bounds.top)}px`);
    }
  };
  const move = (event: PointerEvent): void => {
    if (!media.matches || event.pointerType !== "mouse") return;
    pending = event;
    frame ||= requestAnimationFrame(flush);
  };

  root.addEventListener("pointermove", move, { passive: true });
  return () => {
    root.removeEventListener("pointermove", move);
    if (frame) cancelAnimationFrame(frame);
    frame = 0;
    pending = null;
  };
}
