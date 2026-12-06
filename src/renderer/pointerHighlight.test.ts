// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { attachPointerHighlight } from "./pointerHighlight";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

// styles.css marks lit elements with --pointer-light: 1. Inline markers stand in for it here.
function setup() {
  document.body.innerHTML = `
    <div class="list">
      <div class="file-row" style="--pointer-light: 1"><button class="file-row-main"><span class="name">File</span></button><button class="stage" style="--pointer-light: 1">Stage</button></div>
      <div class="file-row second" style="--pointer-light: 1"><span class="name">Other</span></div>
    </div>
    <p class="plain">Text</p>`;
  const row = document.querySelector<HTMLElement>(".file-row")!;
  const stage = document.querySelector<HTMLElement>(".stage")!;
  const second = document.querySelector<HTMLElement>(".second")!;
  const list = document.querySelector<HTMLElement>(".list")!;
  row.getBoundingClientRect = () => new DOMRect(10, 100, 300, 32);
  stage.getBoundingClientRect = () => new DOMRect(280, 104, 24, 24);
  second.getBoundingClientRect = () => new DOMRect(10, 132, 300, 32);
  const media = Object.assign(new EventTarget(), { matches: true });
  vi.stubGlobal("matchMedia", () => media);
  const frames: FrameRequestCallback[] = [];
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => frames.push(callback));
  const cancelled = vi.fn();
  vi.stubGlobal("cancelAnimationFrame", cancelled);
  const hit = { element: null as Element | null };
  document.elementFromPoint = () => hit.element;
  const dispose = attachPointerHighlight(document);
  cleanups.push(dispose);
  const move = (selector: string, clientX: number, clientY: number, pointerType = "mouse") => {
    const event = new MouseEvent("pointermove", { bubbles: true, clientX, clientY });
    Object.defineProperty(event, "pointerType", { value: pointerType });
    document.querySelector(selector)!.dispatchEvent(event);
  };
  const flush = () => { for (const frame of frames.splice(0)) frame(0); };
  const position = (element: HTMLElement) => [element.style.getPropertyValue("--pointer-x"), element.style.getPropertyValue("--pointer-y")];
  return { row, stage, second, list, media, frames, cancelled, dispose, hit, move, flush, position };
}

describe("pointer highlight", () => {
  it("reports the pointer to the lit element under it, relative to its own box", () => {
    const h = setup();
    h.move(".name", 60, 116);
    expect(h.position(h.row)).toEqual(["", ""]);
    h.flush();
    expect(h.position(h.row)).toEqual(["50px", "16px"]);
    expect(h.row.style.getPropertyValue("--pointer-x-end")).toBe("250px");
    expect(h.position(h.stage)).toEqual(["", ""]);
    expect(h.position(h.second)).toEqual(["", ""]);
  });

  it("updates a button and the row around it together", () => {
    const h = setup();
    h.move(".stage", 290, 110);
    h.flush();
    expect(h.position(h.stage)).toEqual(["10px", "6px"]);
    expect(h.position(h.row)).toEqual(["280px", "10px"]);
  });

  it("reads every box before it writes a position", () => {
    const h = setup();
    const calls: string[] = [];
    for (const element of [h.row, h.stage]) {
      const measure = element.getBoundingClientRect.bind(element);
      element.getBoundingClientRect = () => { calls.push("read"); return measure(); };
      const write = element.style.setProperty.bind(element.style);
      element.style.setProperty = (name: string, value: string | null) => { calls.push("write"); write(name, value); };
    }
    h.move(".stage", 290, 110);
    h.flush();
    expect(calls).toEqual(["read", "read", "write", "write", "write", "write", "write", "write"]);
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

  it("moves the light to whatever scrolls under a still pointer", () => {
    const h = setup();
    h.move(".name", 60, 140);
    h.flush();
    h.hit.element = h.second.querySelector(".name");
    h.list.dispatchEvent(new Event("scroll"));
    expect(h.frames).toHaveLength(1);
    h.flush();
    expect(h.position(h.second)).toEqual(["50px", "8px"]);
  });

  it("forgets the pointer once it leaves the window", () => {
    const h = setup();
    h.move(".name", 60, 116);
    h.flush();
    const leave = new MouseEvent("pointerout", { bubbles: true, relatedTarget: null });
    h.row.dispatchEvent(leave);
    h.list.dispatchEvent(new Event("scroll"));
    expect(h.frames).toHaveLength(0);
  });

  it("skips a target that left the document before the frame", () => {
    const h = setup();
    h.move(".name", 60, 116);
    h.row.remove();
    h.hit.element = document.querySelector(".plain");
    h.flush();
    expect(h.position(h.row)).toEqual(["", ""]);
  });

  it("ignores touch, coarse pointers, and unlit elements", () => {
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
    h.list.dispatchEvent(new Event("scroll"));
    expect(h.frames).toHaveLength(0);
  });
});
