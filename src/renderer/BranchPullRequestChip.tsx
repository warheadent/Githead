import { ExternalLink, GitMerge, GitPullRequest, GitPullRequestClosed, GitPullRequestDraft, type LucideIcon } from "lucide-react";
import type { ComponentProps, ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { TooltipTarget } from "@/components/ui/tooltip";
import type { GitHubPullRequestAssociation } from "../shared/types";
import { getPullRequestVisualState, type PullRequestVisualState } from "./branchPullRequests";

const PULL_REQUEST_ICONS: Readonly<Record<PullRequestVisualState, LucideIcon>> = {
  open: GitPullRequest,
  draft: GitPullRequestDraft,
  merged: GitMerge,
  closed: GitPullRequestClosed
};

export function describePullRequest(pullRequest: GitHubPullRequestAssociation): string {
  return `pull request #${pullRequest.number} ${getPullRequestVisualState(pullRequest)}`;
}

/** Opens the pull request without choosing the branch row, which also receives clicks from the portaled tooltip. */
function PullRequestLink({ url, onOpenExternalUrl, ...props }: Omit<ComponentProps<"a">, "href" | "onClick" | "tabIndex"> & {
  url: string;
  onOpenExternalUrl: (url: string) => void;
}): ReactNode {
  return (
    <a
      {...props}
      href={url}
      tabIndex={-1}
      onClick={(event) => {
        event.preventDefault();
        event.stopPropagation();
        onOpenExternalUrl(url);
      }}
    />
  );
}

/** Links the most relevant pull request and counts the others. The tooltip links all of them with their titles. */
export function BranchPullRequestChip({ pullRequests, onOpenExternalUrl }: {
  pullRequests: readonly GitHubPullRequestAssociation[];
  onOpenExternalUrl: (url: string) => void;
}): ReactNode {
  const [pullRequest] = pullRequests;
  if (!pullRequest) return null;
  const state = getPullRequestVisualState(pullRequest);
  const Icon = PULL_REQUEST_ICONS[state];
  return (
    <TooltipTarget content={<PullRequestTooltip pullRequests={pullRequests} onOpenExternalUrl={onOpenExternalUrl} />}>
      <span className="branch-pr" aria-hidden="true">
        <PullRequestLink className="branch-pr-state" data-pr-state={state} url={pullRequest.url} onOpenExternalUrl={onOpenExternalUrl}><Icon />#{pullRequest.number}</PullRequestLink>
        {pullRequests.length > 1 ? <span className="branch-pr-more">+{pullRequests.length - 1}</span> : null}
      </span>
    </TooltipTarget>
  );
}

/** The chip as a button, for lists whose rows are not options. It opens the pull request, or a menu to choose from when the branch has several. */
export function BranchPullRequestButton({ branchName, pullRequests, onOpenExternalUrl }: {
  branchName: string;
  pullRequests: readonly GitHubPullRequestAssociation[];
  onOpenExternalUrl: (url: string) => void;
}): ReactNode {
  const [pullRequest] = pullRequests;
  if (!pullRequest) return null;
  if (pullRequests.length === 1) {
    return (
      <TooltipTarget content={<PullRequestTooltip pullRequests={pullRequests} onOpenExternalUrl={onOpenExternalUrl} />}>
        <Button type="button" variant="ghost" size="sm" className="branch-pr" aria-label={`Open ${describePullRequest(pullRequest)}`} onClick={() => onOpenExternalUrl(pullRequest.url)}>
          <ChipContent pullRequests={pullRequests} />
        </Button>
      </TooltipTarget>
    );
  }
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button type="button" variant="ghost" size="sm" className="branch-pr" aria-label={`${pullRequests.length} pull requests for ${branchName}`}>
          <ChipContent pullRequests={pullRequests} />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="max-w-96">
        {pullRequests.map((item) => (
          <DropdownMenuItem key={item.number} onSelect={() => onOpenExternalUrl(item.url)}>
            <PullRequestReference pullRequest={item} />
            <span className="min-w-0 flex-1 truncate">{item.title}</span>
            <span className="text-muted-foreground">{getPullRequestVisualState(item)}</span>
            <ExternalLink aria-hidden="true" />
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function ChipContent({ pullRequests }: { pullRequests: readonly GitHubPullRequestAssociation[] }): ReactNode {
  const [pullRequest] = pullRequests;
  if (!pullRequest) return null;
  return <>
    <PullRequestReference pullRequest={pullRequest} />
    {pullRequests.length > 1 ? <span className="branch-pr-more">+{pullRequests.length - 1}</span> : null}
  </>;
}

function PullRequestReference({ pullRequest }: { pullRequest: GitHubPullRequestAssociation }): ReactNode {
  const state = getPullRequestVisualState(pullRequest);
  const Icon = PULL_REQUEST_ICONS[state];
  return <span className="branch-pr-state" data-pr-state={state}><Icon aria-hidden="true" />#{pullRequest.number}</span>;
}

function PullRequestTooltip({ pullRequests, onOpenExternalUrl }: {
  pullRequests: readonly GitHubPullRequestAssociation[];
  onOpenExternalUrl: (url: string) => void;
}): ReactNode {
  return (
    <span className="branch-pr-tooltip">
      {pullRequests.map((pullRequest) => (
        <PullRequestLink key={pullRequest.number} className="branch-pr-tooltip-row" url={pullRequest.url} onOpenExternalUrl={onOpenExternalUrl}>
          <PullRequestReference pullRequest={pullRequest} />
          <span>{pullRequest.title} <span className="branch-pr-tooltip-state">{getPullRequestVisualState(pullRequest)}</span></span>
        </PullRequestLink>
      ))}
    </span>
  );
}
