import type { ComponentType, FormEvent, ReactNode, SVGProps } from "react";
import { CircleAlert, Loader2, Save } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { MotionSwap } from "./motion";

export interface SettingsCategoryDefinition<T extends string> {
  id: T;
  label: string;
  icon: ComponentType<SVGProps<SVGSVGElement>>;
  dividerBefore?: boolean;
}

export interface SettingsDialogStatus {
  key: string;
  content: ReactNode;
}

/** The shared Settings and Repository settings frame: header, category body, status line and Cancel/Save. */
export function SettingsDialogFrame({
  open,
  busy,
  title,
  repoPath,
  status,
  saving,
  saveDisabled,
  cancelsOperation = false,
  cancelDisabled = false,
  onRequestClose,
  onSubmit,
  children
}: {
  open: boolean;
  busy: boolean;
  title: string;
  repoPath?: string;
  status: SettingsDialogStatus;
  saving: boolean;
  saveDisabled: boolean;
  /** While true, Cancel stops the running operation and is labelled as such. */
  cancelsOperation?: boolean;
  cancelDisabled?: boolean;
  onRequestClose: () => void;
  onSubmit: (event: FormEvent<HTMLFormElement>) => void;
  children: ReactNode;
}): ReactNode {
  return <Dialog open={open} onOpenChange={(nextOpen) => { if (!nextOpen) onRequestClose(); }}>
    <DialogContent
      className="settings-dialog h-[736px] w-[calc(100%-2rem)] overflow-clip p-0 sm:max-w-[880px]"
      aria-busy={busy}
    >
      <form className="settings-dialog-form grid min-h-0 min-w-0 grid-rows-[auto_minmax(0,1fr)_auto]" onSubmit={onSubmit}>
        <DialogHeader className="settings-dialog-header min-w-0 flex-row items-center gap-4 border-b px-6 py-4 pr-14">
          <DialogTitle className="shrink-0">{title}</DialogTitle>
          {repoPath ? (
            <DialogDescription className="selectable-text min-w-0 truncate font-mono" title={repoPath}>{repoPath}</DialogDescription>
          ) : (
            <DialogDescription className="sr-only">Default settings for Githead and your repositories.</DialogDescription>
          )}
        </DialogHeader>

        {children}

        <div className="settings-dialog-footer flex items-center justify-between gap-3 border-t px-6 py-3">
          <MotionSwap
            item={status}
            className="relative max-h-[25vh] min-h-5 min-w-0 overflow-y-auto wrap-anywhere text-sm"
            presenceClassName=""
            initialY={-2}
          />
          <DialogFooter className="shrink-0 flex-row">
            <Button type="button" variant="outline" disabled={cancelDisabled} onClick={onRequestClose}>{cancelsOperation ? "Cancel operation" : "Cancel"}</Button>
            <Button type="submit" disabled={saveDisabled}>{saving ? <Loader2 className="animate-spin" /> : <Save />}{saving ? "Saving…" : "Save"}</Button>
          </DialogFooter>
        </div>
      </form>
    </DialogContent>
  </Dialog>;
}

export function SettingsCategoryLayout<T extends string>({
  activeCategory,
  categories,
  disabled,
  dirtyCategories = {},
  errorCategories = {},
  onCategoryChange,
  children
}: {
  activeCategory: T;
  categories: readonly SettingsCategoryDefinition<T>[];
  disabled: boolean;
  dirtyCategories?: Partial<Record<T, boolean>>;
  errorCategories?: Partial<Record<T, boolean>>;
  onCategoryChange: (category: T) => void;
  children: ReactNode;
}): ReactNode {
  return <Tabs
    value={activeCategory}
    orientation="vertical"
    onValueChange={(value) => onCategoryChange(value as T)}
    className="settings-category-layout grid min-h-0 grid-rows-[auto_minmax(0,1fr)] gap-0 md:grid-cols-[200px_minmax(0,1fr)] md:grid-rows-1"
  >
    <div className="settings-category-nav min-h-0 overflow-y-auto border-b bg-background px-3 py-2 md:border-r md:py-4 md:border-b-0">
      <Label htmlFor="settings-category" className="sr-only">Settings category</Label>
      <select
        id="settings-category"
        className="form-select md:hidden"
        value={activeCategory}
        disabled={disabled}
        onChange={(event) => onCategoryChange(event.target.value as T)}
      >
        {categories.map(({ id, label }) => (
          <option key={id} value={id}>
            {label}{errorCategories[id] ? " (Error)" : dirtyCategories[id] ? " (Unsaved)" : ""}
          </option>
        ))}
      </select>
      <TabsList aria-label="Settings categories" className="hidden h-auto w-full flex-col items-stretch gap-0.5 bg-transparent p-0 md:flex">
        {categories.map(({ id, label, icon: Icon, dividerBefore }) => (
          <TabsTrigger
            key={id}
            value={id}
            disabled={disabled}
            aria-label={label}
            title={errorCategories[id] ? "Error" : dirtyCategories[id] ? "Unsaved changes" : undefined}
            data-divider={dividerBefore || undefined}
            className="group h-9 w-full flex-none justify-start gap-2 rounded-md px-2.5 text-left font-normal text-foreground hover:bg-hover focus-visible:-outline-offset-2 data-[state=active]:bg-selected data-[state=active]:font-medium data-[state=active]:shadow-none"
          >
            <Icon className="size-4 shrink-0 text-muted-foreground group-data-[state=active]:text-primary" aria-hidden="true" />
            <span className="flex-1 truncate">{label}</span>
            {errorCategories[id] ? <CircleAlert className="size-4 text-destructive" aria-hidden="true" />
              : dirtyCategories[id] ? <span className="size-1.5 shrink-0 rounded-full bg-primary" aria-hidden="true" /> : null}
          </TabsTrigger>
        ))}
      </TabsList>
    </div>
    <div className="settings-category-panels min-h-0 min-w-0 overflow-hidden bg-surface">{children}</div>
  </Tabs>;
}

export function SettingsPanel<T extends string>({
  value,
  title,
  description,
  children
}: {
  value: T;
  title: string;
  description?: string;
  children: ReactNode;
}): ReactNode {
  return <TabsContent value={value} className="settings-panel m-0 h-full min-h-0 overflow-y-auto">
    <section className="grid min-w-0 gap-4 p-4 sm:px-6 sm:py-5">
      <header className={description ? undefined : "max-md:sr-only"}>
        <h2 className="text-title max-md:sr-only">{title}</h2>
        {description ? <p className="text-sm text-muted-foreground md:mt-1">{description}</p> : null}
      </header>
      {children}
    </section>
  </TabsContent>;
}

export function SettingsCard({
  title,
  description,
  children
}: {
  title: string;
  description?: string;
  children: ReactNode;
}): ReactNode {
  return <section className="settings-card grid min-w-0 gap-3">
    <div className="settings-card-heading"><h3 className="text-heading">{title}</h3>{description ? <p className="text-sm text-muted-foreground">{description}</p> : null}</div>
    {children}
  </section>;
}
