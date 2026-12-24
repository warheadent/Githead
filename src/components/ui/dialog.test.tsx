// @vitest-environment jsdom

import { act, cleanup, render, screen } from "@testing-library/react"
import { useState, type ReactNode } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test"

import { Dialog, DialogContent, DialogDescription, DialogPresence, DialogTitle } from "./dialog"

// Radix waits for an exit animation only when the computed style names one.
let style: HTMLStyleElement
beforeEach(() => {
  style = document.createElement("style")
  style.textContent = '[data-state="open"] { animation-name: enter; } [data-state="closed"] { animation-name: exit; }'
  document.head.append(style)
})
afterEach(() => {
  cleanup()
  style.remove()
})

const content = () => document.querySelector<HTMLElement>('[data-slot="dialog-content"]')

function finishExit(): void {
  act(() => {
    for (const element of document.querySelectorAll('[data-slot^="dialog-"][data-state="closed"]')) {
      element.dispatchEvent(Object.assign(new Event("animationend", { bubbles: true }), { animationName: "exit" }))
    }
  })
}

function TargetDialog({ target, onClose }: { target: string; onClose: () => void }): ReactNode {
  const [count, setCount] = useState(0)
  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose() }}>
      <DialogContent>
        <DialogTitle>{target}</DialogTitle>
        <DialogDescription>Count {count}</DialogDescription>
        <button type="button" onClick={() => setCount(count + 1)}>Add</button>
      </DialogContent>
    </Dialog>
  )
}

describe("DialogPresence", () => {
  const view = (target: string | null, onClose = vi.fn()) => (
    <DialogPresence>{target ? <TargetDialog target={target} onClose={onClose} /> : null}</DialogPresence>
  )

  it("keeps a removed dialog mounted and inert until its exit animation ends", () => {
    const { rerender } = render(view("First"))
    expect(content()?.hasAttribute("inert")).toBe(false)

    rerender(view(null))
    expect(content()?.dataset.state).toBe("closed")
    expect(content()?.textContent).toContain("First")
    expect(content()?.hasAttribute("inert")).toBe(true)

    finishExit()
    expect(content()).toBeNull()
  })

  it("mounts a fresh dialog when it opens again, even during the exit", () => {
    const { rerender } = render(view("First"))
    act(() => screen.getByRole("button", { name: "Add" }).click())
    expect(content()?.textContent).toContain("Count 1")

    rerender(view(null))
    rerender(view("Second"))
    expect(document.querySelectorAll('[data-slot="dialog-content"]')).toHaveLength(1)
    expect(content()?.dataset.state).toBe("open")
    expect(content()?.textContent).toContain("Second")
    expect(content()?.textContent).toContain("Count 0")
  })

  it("removes a child that never showed a dialog at once", () => {
    const loading = (present: boolean) => <DialogPresence>{present ? <p>Loading</p> : null}</DialogPresence>
    const { rerender } = render(loading(true))
    rerender(loading(false))
    expect(screen.queryByText("Loading")).toBeNull()
  })
})

describe("Dialog", () => {
  it("keeps its last open content when the caller clears the data as it closes", () => {
    const view = (target: string | null) => (
      <Dialog open={target !== null}>
        <DialogContent><DialogTitle>Remove {target}?</DialogTitle><DialogDescription>Details</DialogDescription></DialogContent>
      </Dialog>
    )
    const { rerender } = render(view("origin"))
    rerender(view(null))
    expect(content()?.textContent).toContain("Remove origin?")
    finishExit()
    expect(content()).toBeNull()

    rerender(view("upstream"))
    expect(content()?.textContent).toContain("Remove upstream?")
  })
})
