import { ChevronDown, ChevronRight, ExternalLink } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import { Badge } from "@/components/ui/badge";
import { Button, TooltipButton } from "@/components/ui/button";
import type { AppRelease } from "../shared/types";
import { ReleaseNotesBody } from "./AppUpdateControl";
import { LoadingState } from "./LoadingState";
import { SettingsCard } from "./SettingsCategoryLayout";

const releaseDate = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" });

export function ReleaseHistory(): ReactNode {
  const [releases, setReleases] = useState<AppRelease[]>([]);
  const [nextPage, setNextPage] = useState<number | null>(1);
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");

  useEffect(() => {
    if (status !== "loading" || nextPage === null) return;
    let current = true;
    // Avoid a second GitHub request when StrictMode replays the mount.
    queueMicrotask(async () => {
      if (!current) return;
      try {
        const result = await window.githead.getReleaseHistory(nextPage);
        if (!current) return;
        // A release published between page requests can shift an entry onto the next page.
        setReleases((previous) => {
          const versions = new Map(previous.map((release) => [release.version, release]));
          for (const release of result.releases) versions.set(release.version, release);
          return [...versions.values()].sort((a, b) => Date.parse(b.publishedAt) - Date.parse(a.publishedAt));
        });
        setNextPage(result.hasMore ? nextPage + 1 : null);
        setStatus("ready");
      } catch {
        if (current) setStatus("error");
      }
    });
    return () => { current = false; };
  }, [nextPage, status]);

  return (
    <SettingsCard title="Release history">
      {releases.length > 0 ? (
        <ol className="min-w-0 divide-y rounded-lg border">
          {releases.map((release, index) => (
            <ReleaseRow key={release.version} release={release} initiallyOpen={index === 0} />
          ))}
        </ol>
      ) : null}
      {status === "loading" ? (
        <LoadingState label="Loading release history" />
      ) : status === "error" ? (
        <div className="flex items-center justify-between gap-3">
          <p role="alert" className="text-sm text-muted-foreground">Could not load release history from GitHub.</p>
          <Button type="button" variant="outline" size="sm" onClick={() => setStatus("loading")}>Retry</Button>
        </div>
      ) : nextPage !== null ? (
        <Button type="button" className="justify-self-center" variant="outline" onClick={() => setStatus("loading")}>
          Load older releases
        </Button>
      ) : releases.length === 0 ? (
        <p className="text-sm text-muted-foreground">No releases have been published yet.</p>
      ) : null}
    </SettingsCard>
  );
}

function ReleaseRow({ release, initiallyOpen }: { release: AppRelease; initiallyOpen: boolean }): ReactNode {
  const [open, setOpen] = useState(initiallyOpen);
  const installed = release.version === __APP_VERSION__;
  const date = releaseDate.format(new Date(release.publishedAt));
  const linkLabel = `Open v${release.version} on GitHub`;
  return (
    <li>
      <div className="flex items-center gap-1 p-1">
        <Button
          type="button"
          variant="ghost"
          className="h-auto min-h-9 min-w-0 flex-1 flex-wrap justify-start gap-2 py-1.5"
          aria-label={`v${release.version}${installed ? ", Installed" : ""}, ${date}`}
          aria-expanded={open}
          onClick={() => setOpen(!open)}
        >
          {open ? <ChevronDown /> : <ChevronRight />}
          <span className="font-semibold text-foreground tabular-nums">v{release.version}</span>
          {installed ? <Badge variant="secondary">Installed</Badge> : null}
          <time className="ml-auto text-xs font-normal tabular-nums" dateTime={release.publishedAt}>
            {date}
          </time>
        </Button>
        <TooltipButton
          type="button"
          size="icon"
          variant="ghost"
          aria-label={linkLabel}
          tooltip={linkLabel}
          onClick={() => { void window.githead.openExternalUrl({ url: release.url }); }}
        >
          <ExternalLink />
        </TooltipButton>
      </div>
      {open ? <ReleaseNotesBody body={release.body} /> : null}
    </li>
  );
}
