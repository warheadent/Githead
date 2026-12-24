"use client"

import * as React from "react"
import { XIcon } from "lucide-react"
import { Dialog as DialogPrimitive } from "radix-ui"

import { cn } from "@/lib/utils"
import { Button } from "@/components/ui/button"

interface DialogPresenceValue {
  open: boolean
  /** Called while a dialog's content is mounted. Returns the matching unmount callback. */
  trackContent: () => () => void
}

const DialogPresenceContext = React.createContext<DialogPresenceValue | null>(null)
const DialogClosingContext = React.createContext(false)

/**
 * Lets a conditionally mounted dialog play its exit animation. Pass the dialog or null, as in
 * `<DialogPresence>{target ? <TargetDialog /> : null}</DialogPresence>`. The last dialog stays mounted, closed, until
 * Radix removes its content. Each opening mounts a fresh dialog, so no state carries over.
 */
function DialogPresence({ children }: { children: React.ReactElement | null | undefined | false }) {
  const open = Boolean(children)
  const [presence, setPresence] = React.useState({ open, exiting: false, session: 0 })
  if (presence.open !== open) {
    setPresence({ open, exiting: !open, session: presence.session + (open ? 1 : 0) })
  }

  const openRef = React.useRef(open)
  const lastChildren = React.useRef(children)
  const contentCount = React.useRef(0)
  const finishExit = React.useCallback(() => {
    setPresence((current) => current.exiting ? { ...current, exiting: false } : current)
  }, [])

  React.useLayoutEffect(() => {
    openRef.current = open
    if (open) lastChildren.current = children
    // Nothing to animate, for example when the dialog closes before its code has loaded.
    else if (contentCount.current === 0) finishExit()
  }, [children, finishExit, open])

  const trackContent = React.useCallback(() => {
    contentCount.current += 1
    return () => {
      contentCount.current -= 1
      if (contentCount.current === 0 && !openRef.current) finishExit()
    }
  }, [finishExit])
  const value = React.useMemo(() => ({ open, trackContent }), [open, trackContent])

  return (
    <DialogPresenceContext value={value}>
      <React.Fragment key={presence.session}>
        {open ? children : presence.exiting ? lastChildren.current : null}
      </React.Fragment>
    </DialogPresenceContext>
  )
}

function Dialog({
  open,
  onOpenChange,
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Root>) {
  const presence = React.useContext(DialogPresenceContext)
  const removed = presence !== null && !presence.open
  const resolvedOpen = removed ? false : open
  return (
    <DialogClosingContext value={resolvedOpen === false}>
      <DialogPrimitive.Root
        data-slot="dialog"
        {...(resolvedOpen === undefined ? {} : { open: resolvedOpen })}
        {...(onOpenChange && !removed ? { onOpenChange } : {})}
        {...props}
      />
    </DialogClosingContext>
  )
}

function DialogContentTracker() {
  const trackContent = React.useContext(DialogPresenceContext)?.trackContent
  React.useLayoutEffect(() => trackContent?.(), [trackContent])
  return null
}

/** Callers often clear a dialog's data as they close it, so a closing dialog keeps its last open content. */
const DialogFrozenContent = React.memo(
  function DialogFrozenContent({ children }: { closing: boolean; children: React.ReactNode }) {
    return children
  },
  (_previous, next) => next.closing
)

function DialogPortal({
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Portal>) {
  return <DialogPrimitive.Portal data-slot="dialog-portal" {...props} />
}

function DialogTrigger(props: React.ComponentProps<typeof DialogPrimitive.Trigger>) {
  return <DialogPrimitive.Trigger data-slot="dialog-trigger" {...props} />
}

function DialogOverlay({
  className,
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Overlay>) {
  return (
    <DialogPrimitive.Overlay
      data-slot="dialog-overlay"
      className={cn(
        "fixed inset-0 z-50 bg-[rgb(15_23_42/0.18)] duration-[180ms] ease-(--ease-out) data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:animate-in data-[state=open]:fade-in-0 dark:bg-black/50",
        className
      )}
      {...props}
    />
  )
}

function DialogContent({
  className,
  children,
  showCloseButton = true,
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Content> & {
  showCloseButton?: boolean
}) {
  const closing = React.useContext(DialogClosingContext)
  return (
    <DialogPortal data-slot="dialog-portal">
      <DialogOverlay />
      <DialogPrimitive.Content
        data-slot="dialog-content"
        className={cn(
          "fixed top-[50%] left-[50%] z-50 grid max-h-[calc(100vh-2rem)] w-full max-w-[calc(100%-2rem)] translate-x-[-50%] translate-y-[-50%] select-none gap-4 overflow-y-auto rounded-xl bg-popover p-6 text-popover-foreground shadow-(--shadow-overlay) duration-[180ms] ease-(--ease-out) outline-none data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95 data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95 sm:max-w-lg",
          className
        )}
        // The frozen actions of a closing dialog must not run again.
        inert={closing}
        {...props}
      >
        <DialogContentTracker />
        <DialogFrozenContent closing={closing}>{children}</DialogFrozenContent>
        {showCloseButton && (
          <DialogPrimitive.Close
            data-slot="dialog-close"
            className="absolute top-5 right-5 inline-flex size-6 items-center justify-center rounded-md text-muted-foreground outline-none transition-colors duration-[120ms] ease-(--ease-out) hover:bg-hover hover:text-foreground focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:pointer-events-none [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4"
          >
            <XIcon />
            <span className="sr-only">Close</span>
          </DialogPrimitive.Close>
        )}
      </DialogPrimitive.Content>
    </DialogPortal>
  )
}

function DialogHeader({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="dialog-header"
      className={cn("flex flex-col gap-1.5 text-left", className)}
      {...props}
    />
  )
}

function DialogFooter({
  className,
  showCloseButton = false,
  children,
  ...props
}: React.ComponentProps<"div"> & {
  showCloseButton?: boolean
}) {
  return (
    <div
      data-slot="dialog-footer"
      className={cn(
        "flex flex-col-reverse gap-2 sm:flex-row sm:justify-end",
        className
      )}
      {...props}
    >
      {children}
      {showCloseButton && (
        <DialogPrimitive.Close asChild>
          <Button variant="outline">Close</Button>
        </DialogPrimitive.Close>
      )}
    </div>
  )
}

function DialogTitle({
  className,
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Title>) {
  return (
    <DialogPrimitive.Title
      data-slot="dialog-title"
      className={cn("text-title wrap-anywhere", className)}
      {...props}
    />
  )
}

function DialogDescription({
  className,
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Description>) {
  return (
    <DialogPrimitive.Description
      data-slot="dialog-description"
      className={cn("text-xs leading-4 text-muted-foreground", className)}
      {...props}
    />
  )
}

export {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogOverlay,
  DialogPortal,
  DialogPresence,
  DialogTitle,
  DialogTrigger,
}
