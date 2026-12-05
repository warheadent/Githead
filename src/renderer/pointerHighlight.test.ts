// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { attachPointerHighlight } from "./pointerHighlight";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

function setup() {
  document.body.innerHTML = `<div class="file-row"><button class="file-row-main"><span class="name">File</span></button><button data-variant="ghost" class="stage">Stage</button></div><p class="plain">Text</p>`;
  const row = document.querySelector<HTMLElement>(".file-row")!;
  const stage = document.querySelector<HTMLElement>(".stage")!;
  row.getBoundingClientRect = () => new DOMRect(10, 100, 300, 32);
  stage.getBoundingClientRect = () => new DOMRect(280, 104, 24, 24);
  const media = Object.assign(new EventTarget(), { matches: true });
  vi.stubGlobal("matchMedia", () => media);
  const frames: FrameRequestCallback[] = [];
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => frames.push(callback));
  const cancelled = vi.fn();
  vi.stubGlobal("cancelAnimationFrame", cancelled);
  const dispose = attachPointerHighlight(document);
  cleanups.push(dispose);
  const move = (selector: string, clientX: number, clientY: number, pointerType = "mouse") => {
    const event = new MouseEvent("pointermove", { bubbles: true, clientX, clientY });
    Object.defineProperty(event, "pointerType", { value: pointerType });
    document.querySelector(selector)!.dispatchEvent(event);
  };
  const flush = () => { for (const frame of frames.splice(0)) frame(0); };
  const position = (element: HTMLElement) => [element.style.getPropertyValue("--pointer-x"), element.style.getPropertyValue("--pointer-y")];
  return { row, stage, media, frames, cancelled, dispose, move, flush, position };
}

describe("pointer highlight", () => {
  it("reports the pointer to the hovered target relative to its own box", () => {
    const h = setup();
    h.move(".name", 60, 116);
    expect(h.position(h.row)).toEqual(["", ""]);
    h.flush();
    expect(h.position(h.row)).toEqual(["50px", "16px"]);
    expect(h.position(h.stage)).toEqual(["", ""]);
  });

  it("updates a button and the row around it together", () => {
    const h = setup();
    h.move(".stage", 290, 110);
    h.flush();
    expect(h.position(h.stage)).toEqual(["10px", "6px"]);
    expect(h.position(h.row)).toEqual(["280px", "10px"]);
  });

  it("writes once per frame with the latest position", () => {
    const h = setup();
    h.move(".name", 20, 110);
    h.move(".name", 40, 120);
    h.move(".name", 110, 130);
    expect(h.frames).toHaveLength(1);
    h.flush();
    expect(h.position(h.row)).toEqual(["100px", "30px"]);
  });

  it("ignores touch, coarse pointers, and elements outside the target list", () => {
    const h = setup();
    h.move(".name", 60, 116, "touch");
    h.media.matches = false;
    h.move(".name", 60, 116);
    expect(h.frames).toHaveLength(0);
    h.media.matches = true;
    h.move(".plain", 60, 116);
    h.flush();
    expect(h.position(h.row)).toEqual(["", ""]);
  });

  it("stops reporting after cleanup and cancels the pending frame", () => {
    const h = setup();
    h.move(".name", 60, 116);
    h.dispose();
    expect(h.cancelled).toHaveBeenCalledTimes(1);
    h.flush();
    h.move(".name", 60, 116);
    expect(h.frames).toHaveLength(0);
  });
});
