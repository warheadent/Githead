// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react";
import type { CSSProperties } from "react";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { VisualEffectsProvider, useVisualEffects } from "./VisualEffects";

function Probe() {
  const { reduceMotion } = useVisualEffects();
  return <output>{String(reduceMotion)}</output>;
}

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it("follows system changes and keeps Always reduced when the system allows motion", () => {
  const target = new EventTarget();
  const media = { matches: false, addEventListener: target.addEventListener.bind(target), removeEventListener: target.removeEventListener.bind(target) };
  vi.stubGlobal("matchMedia", () => media);
  const view = render(<VisualEffectsProvider effects="standard" motionPreference="system"><Probe /></VisualEffectsProvider>);
  expect(view.getByRole("status").textContent).toBe("false");
  act(() => { media.matches = true; target.dispatchEvent(new Event("change")); });
  expect(document.documentElement.dataset.reduceMotion).toBe("true");
  expect(view.getByRole("status").textContent).toBe("true");
  view.rerender(<VisualEffectsProvider effects="off" motionPreference="always"><Probe /></VisualEffectsProvider>);
  act(() => { media.matches = false; target.dispatchEvent(new Event("change")); });
  expect(document.documentElement.dataset.reduceMotion).toBe("true");
  expect(document.documentElement.dataset.visualEffects).toBe("off");
  view.rerender(<VisualEffectsProvider effects="full" motionPreference="system"><Probe /></VisualEffectsProvider>);
  expect(document.documentElement.dataset.reduceMotion).toBe("false");
});

it("follows the pointer only while effects are on", () => {
  vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener: () => undefined, removeEventListener: () => undefined }));
  const frames: FrameRequestCallback[] = [];
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => frames.push(callback));
  // styles.css marks lit elements with --pointer-light: 1; the inline marker stands in for it.
  const lit = { "--pointer-light": 1 } as CSSProperties;
  const view = render(<VisualEffectsProvider effects="standard" motionPreference="system"><button data-variant="ghost" style={lit}>Fetch</button></VisualEffectsProvider>);
  const button = view.getByRole("button");
  const move = () => {
    const event = new MouseEvent("pointermove", { bubbles: true, clientX: 12, clientY: 8 });
    Object.defineProperty(event, "pointerType", { value: "mouse" });
    button.dispatchEvent(event);
    for (const frame of frames.splice(0)) frame(0);
  };
  move();
  expect(button.style.getPropertyValue("--pointer-x")).toBe("12px");
  button.style.removeProperty("--pointer-x");
  view.rerender(<VisualEffectsProvider effects="off" motionPreference="system"><button data-variant="ghost" style={lit}>Fetch</button></VisualEffectsProvider>);
  move();
  expect(button.style.getPropertyValue("--pointer-x")).toBe("");
});
