import type { GitConfigRequest, GitConfigSaveRequest, GitIgnoreFileSaveRequest, GitSigningTestRequest } from "../shared/gitConfig";
import { GitConfigService } from "./gitConfigService";
import { GitIndexLockService } from "./gitIndexLockService";
import { getAppIconPath } from "./appIcon";
import type { GitTagListRequest, GitTagCheckoutRequest } from "../shared/types";
import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, nativeTheme, protocol, safeStorage, screen, shell } from "electron";
import fs from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { IPC_CHANNELS } from "../shared/ipc";
import { isLoreSource, parseRepositorySource } from "../shared/repositorySource";
import { inspectCloneDestination } from "./cloneValidation";
import { GitHubRepositoryDiscoveryService } from "./githubRepositoryDiscovery";
import { cloneRepositoryWithSource } from "./repositoryClone";
import { DEFAULT_REMOTE_CHECK_LEASE_SECONDS, PERFORMANCE_REFRESH_KINDS, requiresUpToDateUpstreamBeforeCommit } from "../shared/types";
import type {
  GitIndexLockRemoveRequest,
  AiSettingsSaveRequest,
  RepositoryAiSettingsRequest,
  RepositoryAiSettingsSaveRequest,
  RepositorySyncSettingsRequest,
  RepositorySyncSettingsSaveRequest,
  RepositoryAnalyticsRequest,
  RepositoryAnalyticsSettings,
  GitHubWorkflowAnalyticsRequest,
  GetAiReasoningCapabilitiesRequest,
  AppSettingsSaveRequest,
  AppSettings,
  ClipboardTextRequest,
  CancelRepositoryReadRequest,
  CancelGitOperationRequest,
  GetGitOperationStatesRequest,
  CoordinatedRequest,
  CancelGitHubRequest,
  CreateIssueRequest,
  CreatePullRequestRequest,
  ExternalUrlRequest,
  GeneratePrDescriptionRequest,
  GeneratePrTitleRequest,
  FileSystemPathListRequest,
  FileSystemPathRequest,
  GitBranchRequest,
  GitRemoteBranchCheckoutRequest,
  GitHubPullRequestCheckoutRequest,
  GitRenameBranchRequest,
  GitDeleteBranchRequest,
  GitDeleteRemoteBranchesRequest,
  GitAddRemoteRequest,
  GitAmendExecuteRequest,
  GitAmendPreviewRequest,
  GitAmendRestoreRequest,
  GitAmendRestoreResult,
  GitAmendResult,
  GitCloneRequest,
  GitConfiguredActionRunRequest,
  GitConfiguredActionSaveRequest,
  GitConfiguredActionScriptInspectRequest,
  GitConflictResolutionRequest,
  GitConflictResolutionSaveRequest,
  GitConflictResolutionSaveResult,
  GitCommitDetailsRequest,
  GitCommitFileDiffRequest,
  GitCommitFileResetRequest,
  GitCommitFileVersionRequest,
  GitCommitHashRequest,
  GitCommitHistoryRequest,
  GitCommitHistoryPageRequest,
  GenerateCommitMessageRequest,
  GenerateCommitPlanRequest,
  GenerateCommitPlanResult,
  CommitPlanValidationRequest,
  GitCommitRequest,
  GitCommitAndPushResult,
  GitCommitWithRemoteCheckResult,
  GitUndoCommitRequest,
  GitQuickCommitRequest,
  GitCreateTagRequest,
  GitDeleteTagRequest,
  GitFileChangesRequest,
  GenerateAndCommitRequest,
  GitDiscardSnapshotRequest,
  GitFileDiffRequest,
  GitFileHistoryRequest,
  GitForceWithLeaseRequest,
  GitFileBlameRequest,
  GitFilePreviewRequest,
  GitHunkRequest,
  GitLfsImageFetchRequest,
  GitLfsVideoFetchRequest,
  GitHubWorkflowRunRequest,
  GitHubWorkflowRunsRequest,
  GitHubFailure,
  GitHubOperationResult,
  GitHubPullRequestDetailRequest,
  GitHubImageRequest,
  GitHubIssueDetailRequest,
  GitHubPullRequestReviewRequest,
  GitHubItemCommentRequest,
  GitHubPullRequestMergeRequest,
  GitHubPullRequestsRequest,
  GitHubIssuesRequest,
  GitHubBranchPullRequestsRequest,
  GitHubHistoryInsightsRequest,
  GitHubConnectionRequest,
  GitHubDeviceFlowPollRequest,
  GitHubRepositoryRequest,
  GitIdentitySaveRequest,
  GitIgnorePathRequest,
  GitIntegrationExecuteRequest,
  GitIntegrationPreviewRequest,
  GitIntegrationResult,
  GitOperationResult,
  GitRepositoryOperationActionRequest,
  GitRepositoryOperationActionResult,
  GitOutputEvent,
  GitPathRequest,
  GitPublishBranchRequest,
  GitPullRecoveryRequest,
  GitPushCommitCountRequest,
  GitRemoveRemoteRequest,
  GitRenameRemoteRequest,
  GitRepositoryAccessCheckRequest,
  RepositoryGroupsRequest,
  RepositoryRecentReplacementRequest,
  RepositoryRecentSelectionRequest,
  GitResetCommitRequest,
  RepoTrustRequest,
  RepoSummaryReadRequest,
  RepoSectionRequest,
  PerformanceRefreshRecord,
  GitRunRequest,
  GitRunResult,
  GitSafeDirectoryRequest,
  GitStashBranchRequest,
  GitStashCreateRequest,
  GitStashDetailsRequest,
  GitStashFileDiffRequest,
  GitStashListRequest,
  GitStashRefRequest,
  GitSetRemoteUrlRequest,
  GitSubmoduleRequest,
  GitUpstreamRequest,
  GitWorktreeCreateRequest,
  GitWorktreeRemoveRequest,
  GitWorktreeRequest
} from "../shared/types";
import { AiCliStatusService } from "./aiCliStatusService";
import { AiSettingsService } from "./aiSettingsService";
import { AiReasoningCapabilityService } from "./aiReasoningCapabilityService";
import { AppSettingsService, normalizeZoomFactorForSave } from "./appSettingsService";
import { CommitMessageService } from "./commitMessageService";
import { QuickCommitService, type QuickCommitPhase } from "./quickCommitService";
import { CommitPlanService } from "./commitPlanService";
import { CancellableProcessRunner } from "./cancellableProcessRunner";
import {
  runCoordinatedRepositoryOperation,
  runCoordinatedRepositoryOperationAfterPreflight
} from "./coordinatedRepositoryOperation";
import { deleteFiles, getStats, resolveRepoFilePath, showRepositoryInExplorer } from "./fileOperationService";
import { GitExecutableService } from "./gitExecutableService";
import { GitIdentityService } from "./gitIdentityService";
import { GitOutputBatcher, runWithRepositoryGitOutput } from "./gitOutputBatcher";
import { snapshotGitPushExecutionOptions } from "./gitPushBehavior";
import { GitService } from "./gitService";
import { HistoryCommitGraphSidecar } from "./gitHistoryCommitGraph";
import { DefaultGitHubClient, type GitHubClient } from "./githubClient";
import { GitHubAuthService } from "./githubAuthService";
import { forgetUnpublishedHistoryAfterPush, GitHubService } from "./githubService";
import { reportGitHubFailure } from "./githubOperationReporter";
import { RequestRegistry } from "./requestRegistry";
import { MissingLfsVideo, type GitLfsPointer } from "./gitLfs";
import { VIDEO_SCHEME, videoResponse, type VideoFile } from "./videoPreview";
import { LoreService } from "./loreService";
import { InstrumentedProcessRunner } from "./instrumentedProcessRunner";
import { LaneProcessRunner } from "./laneProcessRunner";
import {
  reportOperationalFailure,
  reportUnexpectedError
} from "./operationalErrorReporter";
import {
  CONFIGURED_ACTION_TIMEOUT_MS,
  LOCAL_OPERATION_TIMEOUT_MS,
  NETWORK_OPERATION_TIMEOUT_MS
} from "./operationTimeouts";
import {
  PerformanceDiagnostics,
  PerformanceDiagnosticsSessionRegistry
} from "./performanceDiagnostics";
import { NodeProcessRunner } from "./processRunner";
import { PrDescriptionService } from "./prDescriptionService";
import { getOpenRepositoryFileError } from "./openFilePolicy";
import { RepoRecentsService } from "./repoRecentsService";
import { RepositorySyncSettingsService } from "./repositorySyncSettingsService";
import { RepositoryAnalyticsService } from "./repositoryAnalyticsService";
import { RepositoryAnalyticsSettingsService } from "./repositoryAnalyticsSettingsService";
import { RepoTrustService } from "./repoTrustService";
import { RepoWatchService, type RepoWatchTarget } from "./repoWatchService";
import { isAllowedRendererNavigation } from "./rendererNavigation";
import {
  RepositoryOperationCoordinator,
  repositoryOperationOwnerId,
  type RepositoryOperationOptions
} from "./repositoryOperationCoordinator";
import { AppUpdateService } from "./updateService";
import { createUtilityProcessHostFactory, UtilityProcessRunner } from "./utilityProcessRunner";
import { GitIndexRefreshScheduler } from "./gitIndexRefresh";
import { VcsRouter } from "./vcsRouter";
import { MIN_WINDOW_BOUNDS, WindowStateService } from "./windowStateService";
import { initializeSentry, setSentryTelemetryEnabled } from "./sentry";
import { showWorkspaceTrustDialog } from "./workspaceTrustDialog";

initializeSentry();

const performanceDiagnostics = new PerformanceDiagnostics({ appMetricsSource: app });
const performanceDiagnosticsSessions = new PerformanceDiagnosticsSessionRegistry(performanceDiagnostics);
// Child processes start in a utility process. On Windows, starting a process
// blocks the starting thread, and on this thread that stalls window dragging,
// resizing, and input while a burst of Git commands starts.
const hostedProcessRunner = new UtilityProcessRunner(
  createUtilityProcessHostFactory(path.join(__dirname, "process-host.js")),
  new NodeProcessRunner()
);
// Background probes across all recent repositories run in a second host, so a
// stalled process start there never delays interactive reads. If that host
// cannot start, they share the foreground host rather than this thread.
const backgroundHostedProcessRunner = new UtilityProcessRunner(
  createUtilityProcessHostFactory(path.join(__dirname, "process-host.js"), "Githead Background Process Host"),
  hostedProcessRunner
);
const processLanes = new LaneProcessRunner(hostedProcessRunner, backgroundHostedProcessRunner);
const instrumentedProcessRunner = new InstrumentedProcessRunner(processLanes, performanceDiagnostics);
const processRunner = new CancellableProcessRunner(instrumentedProcessRunner);
const gitIndexRefresh = new GitIndexRefreshScheduler({ refresh: refreshRepositoryIndex });
const gitService = new GitService(processRunner, undefined, {
  indexRefresh: gitIndexRefresh,
  // History reads stream with a commit-graph. For repositories without one,
  // a graph is kept under user data so the repository itself never changes.
  historyCommitGraph: new HistoryCommitGraphSidecar({
    rootDir: path.join(app.getPath("userData"), "history-commit-graphs"),
    // Below the cancellable layer: cancelling the history read that
    // scheduled a background write must not kill the write.
    runner: instrumentedProcessRunner,
    runInBackground: (operation) => processLanes.runInBackground(operation)
  })
});
const gitIndexLockService = new GitIndexLockService(processRunner);
const gitConfigService = new GitConfigService(processRunner);
const gitExecutableService = new GitExecutableService(processRunner);
const loreService = new LoreService(processRunner);
const vcsRouter = new VcsRouter(gitService, loreService);
const repositoryOperations = new RepositoryOperationCoordinator();
// File events for a write can arrive a little after Git exits.
const APP_WRITE_SETTLE_MS = 1_000;
let indexRefreshesRunning = 0;
let indexRefreshFinishedAt = Number.NEGATIVE_INFINITY;
const gitOutputBatcher = new GitOutputBatcher({
  getBroadcastTargets: () => BrowserWindow.getAllWindows().map((window) => window.webContents)
});

let mainWindow: BrowserWindow | null = null;
let aiCliStatusService: AiCliStatusService | null = null;
let aiSettingsService: AiSettingsService | null = null;
let aiReasoningCapabilityService: AiReasoningCapabilityService | null = null;
let appSettingsService: AppSettingsService | null = null;
let gitIdentityService: GitIdentityService | null = null;
let commitMessageService: CommitMessageService | null = null;
let commitPlanService: CommitPlanService | null = null;
let prDescriptionService: PrDescriptionService | null = null;
let githubService: GitHubService | null = null;
let githubClient: GitHubClient | null = null;
let githubAuthService: GitHubAuthService | null = null;
const readRequests = new RequestRegistry<number>();
const videos = new Map<string, VideoFile>();
const missingVideos = new Map<string, { owner: number; repoPath: string; path: string; pointer: GitLfsPointer }>();
const closingVideos = new Set<Promise<void>>();
protocol.registerSchemesAsPrivileged([{ scheme: VIDEO_SCHEME, privileges: { standard: true, secure: true, stream: true } }]);
const readRequestOwners = new Set<number>();
const repositoryOperationOwnerSessions = new WeakMap<Electron.WebContents, Set<string>>();
let repoRecentsService: RepoRecentsService | null = null;
let repositorySyncSettingsService: RepositorySyncSettingsService | null = null;
let repositoryAnalyticsSettingsService: RepositoryAnalyticsSettingsService | null = null;
let repositoryAnalyticsService: RepositoryAnalyticsService | null = null;
let repoTrustService: RepoTrustService | null = null;
let repoWatchService: RepoWatchService | null = null;
let appUpdateService: AppUpdateService | null = null;
let windowStateService: WindowStateService | null = null;

const remoteDebuggingPort = process.env.GITHEAD_REMOTE_DEBUGGING_PORT;
if (remoteDebuggingPort) {
  app.commandLine.appendSwitch("remote-debugging-port", remoteDebuggingPort);
}

async function createWindow(): Promise<void> {
  const restoredWindowState = await getWindowStateService().getWindowState(getDisplayWorkAreas());

  mainWindow = new BrowserWindow({
    ...restoredWindowState.bounds,
    frame: false,
    autoHideMenuBar: true,
    minWidth: MIN_WINDOW_BOUNDS.width,
    minHeight: MIN_WINDOW_BOUNDS.height,
    title: "Githead",
    icon: getAppIconPath(),
    backgroundColor: getWindowBackgroundColor(),
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  });
  const { zoomFactor } = await getAppSettingsService().getSettings();
  mainWindow.webContents.setZoomFactor(zoomFactor);
  watchRepositoryOperationOwner(mainWindow.webContents);
  getWindowStateService().watchWindow(mainWindow);
  Menu.setApplicationMenu(null);
  mainWindow.on("maximize", () => {
    sendWindowState(mainWindow);
  });
  mainWindow.on("unmaximize", () => {
    sendWindowState(mainWindow);
  });
  const outputWindow = mainWindow;
  outputWindow.on("app-command", (_event, command) => {
    const history = outputWindow.webContents.navigationHistory;
    if (command === "browser-backward" && history.canGoBack()) history.goBack();
    if (command === "browser-forward" && history.canGoForward()) history.goForward();
  });
  outputWindow.on("close", () => {
    gitOutputBatcher.flushTarget(outputWindow.webContents);
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    const parsed = normalizeExternalUrl(url);
    if ("url" in parsed) {
      void shell.openExternal(parsed.url);
    }

    return {
      action: "deny"
    };
  });

  const rendererEntryUrl = process.env.VITE_DEV_SERVER_URL
    ?? pathToFileURL(path.join(__dirname, "..", "..", "renderer", "index.html")).href;
  mainWindow.webContents.on("will-navigate", (event, url) => {
    if (isAllowedRendererNavigation(url, rendererEntryUrl)) return;
    event.preventDefault();
    const parsed = normalizeExternalUrl(url);
    if ("url" in parsed) void shell.openExternal(parsed.url);
  });

  if (process.env.VITE_DEV_SERVER_URL) {
    void mainWindow.loadURL(rendererEntryUrl);
  } else {
    void mainWindow.loadFile(path.join(__dirname, "..", "..", "renderer", "index.html"));
  }

  if (restoredWindowState.isMaximized) {
    mainWindow.maximize();
  }
}

function watchRepositoryOperationOwner(webContents: Electron.WebContents): Set<string> {
  const existingOwnerSessions = repositoryOperationOwnerSessions.get(webContents);
  if (existingOwnerSessions) {
    return existingOwnerSessions;
  }

  const ownerSessions = new Set<string>();
  repositoryOperationOwnerSessions.set(webContents, ownerSessions);
  const cancelOwnedOperations = () => {
    readRequests.cancelAll(webContents.id);
    gitOutputBatcher.flushTarget(webContents);
    performanceDiagnosticsSessions.stop(webContents);
    for (const ownerId of ownerSessions) {
      repositoryOperations.cancelAll(ownerId);
    }
    ownerSessions.clear();
  };
  const handleNavigation = (details: Electron.Event<Electron.WebContentsDidStartNavigationEventParams>) => {
    if (details.isMainFrame && !details.isSameDocument) {
      cancelOwnedOperations();
    }
  };
  const handleDestroyed = () => {
    cancelOwnedOperations();
    repositoryOperationOwnerSessions.delete(webContents);
    webContents.off("did-start-navigation", handleNavigation);
    webContents.off("render-process-gone", cancelOwnedOperations);
  };

  // These listeners are registered once per WebContents, rather than once per
  // operation. Main-frame navigation includes reload, where the WebContents ID
  // remains stable even though the renderer document that owns the work is gone.
  webContents.on("did-start-navigation", handleNavigation);
  webContents.on("render-process-gone", cancelOwnedOperations);
  webContents.once("destroyed", handleDestroyed);
  return ownerSessions;
}

function getWindowBackgroundColor(): string {
  return nativeTheme.shouldUseDarkColors ? "#12161b" : "#f4f5f7";
}

function getDisplayWorkAreas(): Electron.Rectangle[] {
  const primaryDisplay = screen.getPrimaryDisplay();
  const primaryWorkArea = primaryDisplay.workArea;
  const otherWorkAreas = screen
    .getAllDisplays()
    .filter((display) => display.id !== primaryDisplay.id)
    .map((display) => display.workArea);

  return [
    primaryWorkArea,
    ...otherWorkAreas
  ];
}

app.whenReady().then(async () => {
  protocol.handle(VIDEO_SCHEME, (request) => {
    const video = videos.get(request.url);
    return video ? videoResponse(request, video) : new Response(null, { status: 404 });
  });
  app.setAppUserModelId("com.githead.gui");
  hostedProcessRunner.start();
  backgroundHostedProcessRunner.start();
  const appSettings = await getAppSettingsService().getSettings();
  setSentryTelemetryEnabled(appSettings.privacy.shareAnonymousDiagnostics);
  await createWindow();
  void getAppUpdateService().configure();

  nativeTheme.on("updated", () => {
    mainWindow?.setBackgroundColor(getWindowBackgroundColor());
  });

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      void createWindow();
    }
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    app.quit();
  }
});

// Window destruction cancels the reads. Let pending exports close and remove
// their temporary files before Electron stops servicing filesystem callbacks.
app.on("will-quit", (event) => {
  if (!closingVideos.size) return;
  event.preventDefault();
  void Promise.allSettled(closingVideos).then(() => app.quit());
});

app.on("before-quit", () => {
  gitIndexRefresh.stop();
  gitOutputBatcher.flushAll();
  performanceDiagnosticsSessions.stopAll();
  appUpdateService?.stop();
  repoWatchService?.stopWatching();
});

ipcMain.handle(IPC_CHANNELS.getGitExecutableStatus, async () => {
  return gitExecutableService.getStatus();
});

ipcMain.handle(IPC_CHANNELS.chooseRepo, async (_event, defaultPath?: string) => {
  const inputPath = defaultPath?.trim();
  const normalizedDefaultPath = inputPath?.replace(/^~(?=[\\/])/, app.getPath("home"));
  const options: Electron.OpenDialogOptions = {
    title: "Select Git Repository",
    ...(normalizedDefaultPath ? { defaultPath: normalizedDefaultPath } : {}),
    properties: [
      "openDirectory"
    ]
  };

  const result = mainWindow
    ? await dialog.showOpenDialog(mainWindow, options)
    : await dialog.showOpenDialog(options);

  if (result.canceled) {
    return null;
  }

  return result.filePaths[0] ?? null;
});

ipcMain.handle(IPC_CHANNELS.chooseCloneParent, async (_event, defaultPath?: string) => {
  const options: Electron.OpenDialogOptions = {
    title: "Select Clone Destination Folder",
    defaultPath: defaultPath?.trim() || (await getAppSettingsService().getSettings()).cloneParentPath || app.getPath("documents"),
    properties: [
      "openDirectory"
    ]
  };

  const result = mainWindow
    ? await dialog.showOpenDialog(mainWindow, options)
    : await dialog.showOpenDialog(options);

  if (result.canceled) {
    return null;
  }

  const parentPath = result.filePaths[0] ?? null;
  if (parentPath) await getAppSettingsService().rememberCloneParent(parentPath);
  return parentPath;
});

ipcMain.handle(IPC_CHANNELS.chooseWorktreeParent, async (_event, defaultPath?: string) => {
  const options: Electron.OpenDialogOptions = {
    title: "Select Worktree Parent Folder",
    defaultPath: defaultPath?.trim() || app.getPath("documents"),
    properties: ["openDirectory"]
  };
  const result = mainWindow ? await dialog.showOpenDialog(mainWindow, options) : await dialog.showOpenDialog(options);
  return result.canceled ? null : result.filePaths[0] ?? null;
});

ipcMain.handle(IPC_CHANNELS.getRepoSummary, (event, request: RepoSummaryReadRequest) =>
  handleRead(event, request, async (signal) =>
    processRunner.runWithSignal(signal, async () => {
      await assertTrustedRepo(request.repoPath);
      const service = await vcsRouter.serviceForRepo(request.repoPath);
      return getRepoWatchService().trackStatusRead(request.repoPath, () => service.getRepoSummary(request.repoPath));
    })));

ipcMain.handle(IPC_CHANNELS.getRepoIdentity, (event, request: RepoSectionRequest) =>
  handleRead(event, request, (signal) => processRunner.runWithSignal(signal, async () =>
    (await vcsRouter.serviceForRepo(request.repoPath)).getRepoIdentity(request))));
ipcMain.handle(IPC_CHANNELS.getRepoStatus, (event, request: RepoSectionRequest) =>
  handleRead(event, request, (signal) => processRunner.runWithSignal(signal, async () => {
    await assertTrustedRepo(request.repoPath);
    const service = await vcsRouter.serviceForRepo(request.repoPath);
    return getRepoWatchService().trackStatusRead(request.repoPath, () => service.getRepoStatus(request));
  })));
ipcMain.handle(IPC_CHANNELS.getRepoMetadata, (event, request: RepoSectionRequest) =>
  handleRead(event, request, (signal) => processRunner.runWithSignal(signal, async () => {
    await assertTrustedRepo(request.repoPath);
    return (await vcsRouter.serviceForRepo(request.repoPath)).getRepoMetadata(request);
  })));

ipcMain.handle(IPC_CHANNELS.getRepositoryOperationState, async (_event, repoPath: string) => {
  return (await vcsRouter.serviceForRepo(repoPath)).getRepositoryOperationState(repoPath);
});

ipcMain.handle(IPC_CHANNELS.getConflictResolution, (event, request: GitConflictResolutionRequest) =>
  handleRead(event, request, async (signal) =>
    processRunner.runWithSignal(signal, async () =>
      (await vcsRouter.serviceForRepo(request.repoPath)).getConflictResolution(request))));

ipcMain.handle(IPC_CHANNELS.cancelRepositoryRead, (event, request: CancelRepositoryReadRequest) => {
  readRequests.cancel(event.sender.id, request.requestId);
});

ipcMain.handle(IPC_CHANNELS.getGitOperationStates, (event, request: GetGitOperationStatesRequest) => {
  return repositoryOperations.getStates(request.operationIds, getRepositoryOperationOwnerId(event));
});

ipcMain.handle(IPC_CHANNELS.cancelGitOperation, (event, request: CancelGitOperationRequest) => {
  gitOutputBatcher.flushTarget(event.sender);
  return repositoryOperations.cancel(request.operationId, getRepositoryOperationOwnerId(event));
});

// The latest watch request; an older request that resolves later, or one
// cancelled by an unwatch, must not replace it.
let pendingRepoWatchRequest: { repoPath: string } | null = null;

ipcMain.handle(IPC_CHANNELS.watchRepoChanges, async (_event, repoPath: string) => {
  const request = { repoPath };
  pendingRepoWatchRequest = request;
  const targets: RepoWatchTarget[] = [{ path: repoPath, recursive: true, kind: "content" }];
  let resolveIgnoredDirectories: (() => Promise<readonly string[]>) | undefined;
  let resolveIgnoredDirectoryCandidates: ((candidates: readonly string[]) => Promise<readonly string[]>) | undefined;
  if (await isTrustedRepo(repoPath) && await vcsRouter.resolveKind(repoPath) === "git") {
    // Ignored directories are not walked or watched; Lore and untrusted
    // repositories only skip VCS internals.
    resolveIgnoredDirectories = () => gitService.getIgnoredDirectories(repoPath);
    resolveIgnoredDirectoryCandidates = (candidates) => gitService.filterIgnoredDirectories(repoPath, candidates);
    try {
      const admin = await gitService.getWorktreeAdminPaths(repoPath);
      // Metadata watchers are the only source of `.git` changes: the content
      // watcher skips `.git` so staging does not refresh repository metadata.
      targets.push({ path: admin.gitDir, recursive: false, kind: "metadata", ownGitDir: true });
      targets.push({ path: admin.commonDir, recursive: false, kind: "metadata" });
      for (const [metadataPath, recursive] of [
        [path.join(admin.commonDir, "refs"), true],
        [path.join(admin.commonDir, "worktrees"), true],
        [path.join(admin.commonDir, "info"), false]
      ] as const) {
        try {
          if ((await fs.stat(metadataPath)).isDirectory()) targets.push({ path: metadataPath, recursive, kind: "metadata" });
        } catch { /* optional metadata directory */ }
      }
    } catch { /* content watching still provides focus-refresh fallback */ }
  }
  if (pendingRepoWatchRequest !== request) return;
  pendingRepoWatchRequest = null;
  // Returns before the content watcher walks the tree; see RepoWatchService.
  getRepoWatchService().watchRepo(
    repoPath,
    targets,
    resolveIgnoredDirectories
      ? { resolveIgnoredDirectories, ...(resolveIgnoredDirectoryCandidates ? { resolveIgnoredDirectoryCandidates } : {}) }
      : {}
  );
});

ipcMain.handle(IPC_CHANNELS.unwatchRepoChanges, async (_event, repoPath?: string) => {
  if (
    pendingRepoWatchRequest &&
    (!repoPath || path.resolve(pendingRepoWatchRequest.repoPath).toLocaleLowerCase() === path.resolve(repoPath).toLocaleLowerCase())
  ) {
    pendingRepoWatchRequest = null;
  }
  getRepoWatchService().stopWatching(repoPath);
});

ipcMain.handle(IPC_CHANNELS.getRepoRecents, async () => {
  return getRepoRecentsService().getRecents();
});

// Multi-repository probes run in the background process lane.
ipcMain.handle(IPC_CHANNELS.getRepoSyncStatuses, (_event, repoPaths: string[]) => processLanes.runInBackground(async () => {
  const trusted = await Promise.all(repoPaths.map((repoPath) => isTrustedRepo(repoPath)));
  return vcsRouter.getRepoSyncStatuses(repoPaths.filter((_repoPath, index) => trusted[index]));
}));

ipcMain.handle(IPC_CHANNELS.addRepoRecent, async (_event, request: RepositoryRecentSelectionRequest) => {
  let anchorPath = request.anchorPath;
  if (!anchorPath) {
    const [group] = await vcsRouter.getRepositoryGroups([request.repoPath], isTrustedRepo);
    anchorPath = group?.anchorPath ?? request.repoPath;
  }
  return getRepoRecentsService().addRecent(anchorPath, request.repoPath);
});

ipcMain.handle(IPC_CHANNELS.replaceRepoRecent, async (_event, request: RepositoryRecentReplacementRequest) => {
  const [replacementStatus] = await vcsRouter.getRepoSyncStatuses([request.replacementRepoPath]);
  if (!replacementStatus?.isValid) {
    throw new Error(replacementStatus?.error || "The selected folder is not a valid repository.");
  }
  const [group] = await vcsRouter.getRepositoryGroups([request.replacementRepoPath]);
  const replacementAnchorPath = group?.anchorPath ?? request.replacementRepoPath;
  return getRepoRecentsService().replaceRecent(
    request.repoPath,
    replacementAnchorPath,
    request.replacementRepoPath
  );
});

ipcMain.handle(IPC_CHANNELS.removeRepoRecent, async (_event, repoPath: string) => {
  return getRepoRecentsService().removeRecent(repoPath);
});

ipcMain.handle(IPC_CHANNELS.reorderRepoRecents, async (_event, repoPaths: string[]) => {
  return getRepoRecentsService().reorderRecents(repoPaths);
});

ipcMain.handle(IPC_CHANNELS.getRepositoryGroups, (_event, request: RepositoryGroupsRequest) => processLanes.runInBackground(async () => {
  const groups = await vcsRouter.getRepositoryGroups(request.repoPaths, isTrustedRepo);
  return getRepoRecentsService().reconcileGroups(groups, request.activeRepoPath);
}));

ipcMain.handle(IPC_CHANNELS.getRepoTrust, async (_event, request: RepoTrustRequest) => {
  const trustPath = await vcsRouter.resolveTrustPath(request.repoPath);
  return {
    trusted: await getRepoTrustService().isTrusted(trustPath)
  };
});

ipcMain.handle(IPC_CHANNELS.addRepoTrust, async (_event, request: RepoTrustRequest) => {
  const trustPath = await vcsRouter.resolveTrustPath(request.repoPath);
  if (await getRepoTrustService().isTrusted(trustPath)) return { trusted: true };
  const settings = await getAppSettingsService().getSettings();
  const trusted = await showWorkspaceTrustDialog({
    parent: mainWindow,
    context: {
      repoPath: trustPath,
      appearanceMode: settings.appearanceMode,
      colorTheme: settings.colorTheme,
      uiFont: settings.uiFont,
      codeFont: settings.codeFont,
      zoomFactor: settings.zoomFactor
    },
    ...(process.env.VITE_DEV_SERVER_URL ? { devServerUrl: process.env.VITE_DEV_SERVER_URL } : {})
  });
  if (!trusted) return { trusted: false };
  return {
    trusted: await getRepoTrustService().trustRepo(trustPath)
  };
});

ipcMain.handle(IPC_CHANNELS.addSafeDirectory, async (event, request: CoordinatedRequest<GitSafeDirectoryRequest>) => {
  return runExclusiveGitOperation(
    async () => (await vcsRouter.serviceForRepo(request.repoPath)).addSafeDirectory(request),
    repositoryOperationOptions(event, request.operationId, request.repoPath)
  );
});

function handleRead<T>(event: Electron.IpcMainInvokeEvent, request: { requestId?: string }, operation: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const ownerId = event.sender.id;
  const requestId = request.requestId ?? crypto.randomUUID();
  const registration = readRequests.register(ownerId, requestId);
  if (!readRequestOwners.has(ownerId)) {
    readRequestOwners.add(ownerId);
    event.sender.once("destroyed", () => {
      readRequests.cancelAll(ownerId);
      readRequestOwners.delete(ownerId);
    });
  }
  return operation(registration.signal).finally(registration.complete);
}

function handleGitHubRead<T>(event: Electron.IpcMainInvokeEvent, request: GitHubRepositoryRequest, operation: (signal: AbortSignal) => Promise<T>): Promise<T> {
  return handleRead(event, request, operation);
}

function handleGitHubMutation<TRequest extends GitHubRepositoryRequest, TResult>(
  event: Electron.IpcMainInvokeEvent,
  request: CoordinatedRequest<TRequest>,
  operation: (signal: AbortSignal) => Promise<GitHubOperationResult<TResult>>
): Promise<GitHubOperationResult<TResult>> {
  return runExclusiveRepositoryOperation(
    { ...repositoryOperationOptions(event, request.operationId, request.repoPath, NETWORK_OPERATION_TIMEOUT_MS), writesRepository: false },
    operation,
    () => createGitHubMutationFailure<TResult>(
      "unexpected",
      "Another operation is already running for this repository.",
      false
    )
  ).catch((error: unknown) => {
    if (isAbortError(error)) return createGitHubMutationFailure<TResult>("cancelled", getErrorMessage(error), true);
    if (isTimeoutError(error)) return createGitHubMutationFailure<TResult>("timeout", getErrorMessage(error), true);
    throw error;
  });
}

ipcMain.handle(IPC_CHANNELS.cancelGitHubRequest, (event, request: CancelGitHubRequest) => {
  readRequests.cancel(event.sender.id, request.requestId);
});
ipcMain.handle(IPC_CHANNELS.getGitHubConnection, async (_event, request: GitHubConnectionRequest) => {
  const repository = request.repoPath ? await gitService.getGitHubRepository(request.repoPath) : null;
  return getGitHubClient().getConnectionStatus(repository);
});
const githubDeviceFlowOwners = new Set<number>();

ipcMain.handle(IPC_CHANNELS.beginGitHubDeviceFlow, (event) => {
  const ownerId = event.sender.id;
  if (!githubDeviceFlowOwners.has(ownerId)) {
    githubDeviceFlowOwners.add(ownerId);
    event.sender.once("destroyed", () => {
      getGitHubAuthService().cancelDeviceFlowsForOwner(ownerId);
      githubDeviceFlowOwners.delete(ownerId);
    });
  }
  return getGitHubAuthService().beginDeviceFlow(ownerId);
});
ipcMain.handle(IPC_CHANNELS.pollGitHubDeviceFlow, async (event, request: GitHubDeviceFlowPollRequest) => {
  const flowId = typeof request?.flowId === "string" ? request.flowId : "";
  const result = await getGitHubAuthService().pollDeviceFlow(event.sender.id, flowId);
  if (result.state === "connected") getGitHubClient().resetAuthentication();
  return result;
});
ipcMain.handle(IPC_CHANNELS.disconnectGitHub, async () => {
  try {
    await getGitHubAuthService().disconnect();
  } finally {
    // The account is signed out in memory even when its file could not be deleted.
    getGitHubClient().resetAuthentication();
  }
  return getGitHubClient().getConnectionStatus();
});
ipcMain.handle(IPC_CHANNELS.getGitHubWorkflowRuns, (event, request: GitHubWorkflowRunsRequest) =>
  handleGitHubRead(event, request, (signal) => getGitHubService().getWorkflowRuns(request, signal)));
ipcMain.handle(IPC_CHANNELS.getGitHubWorkflowRunDetail, (event, request: GitHubWorkflowRunRequest) =>
  handleGitHubRead(event, request, (signal) => getGitHubService().getWorkflowRunDetail(request, signal)));
ipcMain.handle(IPC_CHANNELS.getGitHubViewer, (event, request: GitHubRepositoryRequest) =>
  handleGitHubRead(event, request, (signal) => getGitHubService().getViewer(request, signal)));
ipcMain.handle(IPC_CHANNELS.getGitHubOpenCounts, (event, request: GitHubRepositoryRequest) =>
  handleGitHubRead(event, request, (signal) => getGitHubService().getOpenCounts(request, signal)));
ipcMain.handle(IPC_CHANNELS.getGitHubIssues, (event, request: GitHubIssuesRequest) =>
  handleGitHubRead(event, request, (signal) => getGitHubService().getIssues(request, signal)));
ipcMain.handle(IPC_CHANNELS.getGitHubIssueTemplates, (event, request: GitHubRepositoryRequest) =>
  handleGitHubRead(event, request, (signal) => getGitHubService().getIssueTemplates(request, signal)));
ipcMain.handle(IPC_CHANNELS.getGitHubPullRequestTemplates, (event, request: GitHubRepositoryRequest) =>
  handleGitHubRead(event, request, (signal) => getGitHubService().getPullRequestTemplates(request, signal)));
ipcMain.handle(IPC_CHANNELS.getGitHubPullRequests, (event, request: GitHubPullRequestsRequest) =>
  handleGitHubRead(event, request, (signal) => getGitHubService().getPullRequests(request, signal)));
ipcMain.handle(IPC_CHANNELS.getGitHubPullRequestDetail, (event, request: GitHubPullRequestDetailRequest) =>
  handleGitHubRead(event, request, (signal) => getGitHubService().getPullRequestDetail(request, signal)));
ipcMain.handle(IPC_CHANNELS.getGitHubIssueDetail, (event, request: GitHubIssueDetailRequest) =>
  handleGitHubRead(event, request, (signal) => getGitHubService().getIssueDetail(request, signal)));
ipcMain.handle(IPC_CHANNELS.getGitHubImage, (event, request: GitHubImageRequest) =>
  handleGitHubRead(event, request, (signal) => getGitHubService().getImage(request, signal)));
ipcMain.handle(IPC_CHANNELS.getGitHubBranchPullRequests, (event, request: GitHubBranchPullRequestsRequest) =>
  handleGitHubRead(event, request, (signal) => getGitHubService().getBranchPullRequests(request, signal)));
ipcMain.handle(IPC_CHANNELS.getGitHubHistoryInsights, (event, request: GitHubHistoryInsightsRequest) =>
  handleGitHubRead(event, request, (signal) => getGitHubService().getHistoryInsights(request, signal)));
ipcMain.handle(IPC_CHANNELS.getGitHubWorkflowAnalytics, (event, request: GitHubWorkflowAnalyticsRequest) =>
  handleGitHubRead(event, request, (signal) => getGitHubService().getWorkflowAnalytics(request, signal)));

ipcMain.handle(IPC_CHANNELS.createGitHubPullRequest, (event, request: CoordinatedRequest<CreatePullRequestRequest>) =>
  handleGitHubMutation(event, request, (signal) => getGitHubService().createPullRequest(request, signal)));
ipcMain.handle(IPC_CHANNELS.createGitHubIssue, (event, request: CoordinatedRequest<CreateIssueRequest>) =>
  handleGitHubMutation(event, request, (signal) => getGitHubService().createIssue(request, signal)));
ipcMain.handle(IPC_CHANNELS.rerunGitHubWorkflowRun, (event, request: CoordinatedRequest<GitHubWorkflowRunRequest>) =>
  handleGitHubMutation(event, request, (signal) => getGitHubService().rerunWorkflowRun(request, signal)));
ipcMain.handle(IPC_CHANNELS.cancelGitHubWorkflowRun, (event, request: CoordinatedRequest<GitHubWorkflowRunRequest>) =>
  handleGitHubMutation(event, request, (signal) => getGitHubService().cancelWorkflowRun(request, signal)));
ipcMain.handle(IPC_CHANNELS.approveGitHubPullRequest, (event, request: CoordinatedRequest<GitHubPullRequestReviewRequest>) =>
  handleGitHubMutation(event, request, (signal) => getGitHubService().approvePullRequest(request, signal)));
ipcMain.handle(IPC_CHANNELS.commentOnGitHubItem, (event, request: CoordinatedRequest<GitHubItemCommentRequest>) =>
  handleGitHubMutation(event, request, (signal) => getGitHubService().commentOnItem(request, signal)));
ipcMain.handle(IPC_CHANNELS.mergeGitHubPullRequest, (event, request: CoordinatedRequest<GitHubPullRequestMergeRequest>) =>
  handleGitHubMutation(event, request, (signal) => getGitHubService().mergePullRequest(request, signal)));

ipcMain.handle(IPC_CHANNELS.getCommitHistory, (event, request: GitCommitHistoryRequest) =>
  handleRead(event, request, async (signal) =>
    processRunner.runWithSignal(signal, async () => {
      await assertTrustedRepo(request.repoPath);
      return (await vcsRouter.serviceForRepo(request.repoPath)).getCommitHistory(request);
    })));

ipcMain.handle(IPC_CHANNELS.getCommitHistoryPage, (event, request: GitCommitHistoryPageRequest) =>
  handleRead(event, request, async (signal) =>
    processRunner.runWithSignal(signal, async () => {
      await assertTrustedRepo(request.repoPath);
      return (await vcsRouter.serviceForRepo(request.repoPath)).getCommitHistoryPage(request);
    })));

ipcMain.handle(IPC_CHANNELS.getCommitDetails, (event, request: GitCommitDetailsRequest) =>
  handleRead(event, request, async (signal) =>
    processRunner.runWithSignal(signal, async () =>
      (await vcsRouter.serviceForRepo(request.repoPath)).getCommitDetails(request))));

ipcMain.handle(IPC_CHANNELS.getCommitFileDiff, (event, request: GitCommitFileDiffRequest) =>
  handleRead(event, request, async (signal) =>
    processRunner.runWithSignal(signal, async () =>
      (await vcsRouter.serviceForRepo(request.repoPath)).getCommitFileDiff(request))));

ipcMain.handle(IPC_CHANNELS.getFileHistory, (event, request: GitFileHistoryRequest) =>
  handleRead(event, request, async (signal) =>
    processRunner.runWithSignal(signal, async () =>
      (await vcsRouter.serviceForRepo(request.repoPath)).getFileHistory(request))));

ipcMain.handle(IPC_CHANNELS.getFileBlame, (event, request: GitFileBlameRequest) =>
  handleRead(event, request, async (signal) =>
    processRunner.runWithSignal(signal, async () =>
      (await vcsRouter.serviceForRepo(request.repoPath)).getFileBlame(request))));

ipcMain.handle(IPC_CHANNELS.getRepositoryAnalytics, (event, request: RepositoryAnalyticsRequest) =>
  handleRead(event, request, async (signal) =>
    processRunner.runWithSignal(signal, async () => {
      await assertTrustedRepo(request.repoPath);
      if (await vcsRouter.resolveKind(request.repoPath) !== "git") throw new Error("Analytics is available for Git repositories.");
      const settings = await getRepositoryAnalyticsSettingsService().getSettings(request.repoPath);
      const requestId = request.requestId;
      return getRepositoryAnalyticsService().getAnalytics({
        repoPath: request.repoPath,
        ...(request.knownInputKey !== undefined ? { knownInputKey: request.knownInputKey } : {}),
        excludePaths: request.excludePaths === true,
        excludedPathPatterns: settings.excludedPaths
      }, (progress) => {
        if (requestId && !event.sender.isDestroyed()) event.sender.send(IPC_CHANNELS.repositoryAnalyticsProgress, { requestId, ...progress });
      });
    })));

ipcMain.handle(IPC_CHANNELS.getFileDiff, (event, request: GitFileDiffRequest) =>
  handleRead(event, request, async (signal) =>
    processRunner.runWithSignal(signal, async () =>
      (await vcsRouter.serviceForRepo(request.repoPath)).getFileDiff(request))));

ipcMain.handle(IPC_CHANNELS.getFileDiffFingerprint, (event, request: GitFileDiffRequest) =>
  handleRead(event, request, async (signal) =>
    processRunner.runWithSignal(signal, async () =>
      (await vcsRouter.serviceForRepo(request.repoPath)).getFileDiffFingerprint(request))));

ipcMain.handle(IPC_CHANNELS.getStashes, (event, request: GitStashListRequest) =>
  handleRead(event, request, async (signal) =>
    processRunner.runWithSignal(signal, async () =>
      (await vcsRouter.serviceForRepo(request.repoPath)).getStashes(request))));

ipcMain.handle(IPC_CHANNELS.getStashDetails, (event, request: GitStashDetailsRequest) =>
  handleRead(event, request, async (signal) =>
    processRunner.runWithSignal(signal, async () =>
      (await vcsRouter.serviceForRepo(request.repoPath)).getStashDetails(request))));

ipcMain.handle(IPC_CHANNELS.getStashFileDiff, (event, request: GitStashFileDiffRequest) =>
  handleRead(event, request, async (signal) =>
    processRunner.runWithSignal(signal, async () =>
      (await vcsRouter.serviceForRepo(request.repoPath)).getStashFileDiff(request))));

ipcMain.handle(IPC_CHANNELS.getFilePreview, (event, request: GitFilePreviewRequest) =>
  handleRead(event, request, async (signal) =>
    processRunner.runWithSignal(signal, async () =>
      (await vcsRouter.serviceForRepo(request.repoPath)).getFilePreview(request))));

ipcMain.handle(IPC_CHANNELS.getFilePreviewImage, (event, request: GitFilePreviewRequest) =>
  handleRead(event, request, async (signal) =>
    processRunner.runWithSignal(signal, async () =>
      (await vcsRouter.serviceForRepo(request.repoPath)).getFilePreviewImage(request))));

// The read stays registered for the lifetime of the player, including seeks.
ipcMain.handle(IPC_CHANNELS.getFilePreviewVideo, async (event, request: GitFilePreviewRequest) => {
  if (!request.requestId) throw new Error("A video preview requires a request ID.");
  const { signal, complete } = readRequests.register(event.sender.id, request.requestId);
  const id = randomUUID();
  const url = `${VIDEO_SCHEME}://preview/${id}.mp4`;
  const opening = processRunner.runWithSignal(signal, async () =>
    (await vcsRouter.serviceForRepo(request.repoPath)).getFilePreviewVideo(request, signal));
  signal.addEventListener("abort", () => {
    videos.delete(url);
    missingVideos.delete(id);
    const closing = opening.then((video) => video.close()).catch(() => undefined).finally(() => {
      closingVideos.delete(closing);
      complete();
    });
    closingVideos.add(closing);
  }, { once: true });
  try {
    const video = await opening;
    if (signal.aborted) return null;
    videos.set(url, video);
    return { status: "available", url };
  } catch (error) {
    if (signal.aborted) return null;
    if (error instanceof MissingLfsVideo) {
      // Only the owner of this active preview can request its validated pointer.
      missingVideos.set(id, { owner: event.sender.id, repoPath: request.repoPath, path: request.path, pointer: error.pointer });
      return { status: "lfs-missing", downloadId: id, byteLength: error.pointer.size };
    }
    complete();
    throw error;
  }
});

ipcMain.handle(IPC_CHANNELS.fetchLfsVideo, (event, request: CoordinatedRequest<GitLfsVideoFetchRequest>) =>
  runTrustedExclusiveGitOperation(async () => {
    const preview = missingVideos.get(request.downloadId);
    if (!preview || preview.owner !== event.sender.id || preview.repoPath !== request.repoPath) {
      return createOperationFailure(request.repoPath, "This video preview has expired. Open it again to download the video.");
    }
    return gitService.fetchLfsVideo(preview.repoPath, preview.path, preview.pointer);
  }, repositoryOperationOptions(event, request.operationId, request.repoPath, NETWORK_OPERATION_TIMEOUT_MS)));

ipcMain.handle(IPC_CHANNELS.fetchLfsImageVersions, async (event, request: CoordinatedRequest<GitLfsImageFetchRequest>) => {
  return runTrustedExclusiveGitOperation(
    async () => withOwnedGitOutput(event, request.repoPath, async (onOutput) =>
      (await vcsRouter.serviceForRepo(request.repoPath)).fetchLfsImageVersions(request, onOutput)),
    repositoryOperationOptions(event, request.operationId, request.repoPath, NETWORK_OPERATION_TIMEOUT_MS)
  );
});

ipcMain.handle(IPC_CHANNELS.resetFilesToCommit, async (event, request: CoordinatedRequest<GitCommitFileResetRequest>) => {
  return runTrustedExclusiveGitOperation(
    async () => (await vcsRouter.serviceForRepo(request.repoPath)).resetFilesToCommit(request),
    repositoryOperationOptions(event, request.operationId, request.repoPath)
  );
});

ipcMain.handle(IPC_CHANNELS.openCommitFileVersion, async (event, request: CoordinatedRequest<GitCommitFileVersionRequest>) => {
  const prepared = await runExclusiveRepositoryOperation<PreparedCommitFileVersion>(
    { ...repositoryOperationOptions(event, request.operationId, request.repoPath), access: "read" },
    () => prepareCommitFileVersion(request),
    () => ({
      result: createOperationFailure(request.repoPath, "Another git command is already running for this repository.")
    })
  );

  if (!prepared.tempDir || !prepared.tempPath) {
    return prepared.result;
  }

  await fs.chmod(prepared.tempPath, 0o444).catch(() => undefined);
  const error = await shell.openPath(prepared.tempPath);
  if (error) {
    await fs.rm(prepared.tempDir, { recursive: true, force: true }).catch(() => undefined);
    return createOperationFailure(request.repoPath, error);
  }

  return createOperationSuccess(request.repoPath, "Selected file version opened.");
});

ipcMain.handle(IPC_CHANNELS.inspectGitIndexLock, (event, request: CoordinatedRequest<{ repoPath: string }>) =>
  runExclusiveRepositoryOperation(
    { ...repositoryOperationOptions(event, request.operationId, request.repoPath), access: "read" },
    (signal) => gitIndexLockService.inspect(request.repoPath, signal),
    () => createOperationFailure(request.repoPath, "Another Githead operation is running. Wait for it to finish, then check again.")
  )
);

ipcMain.handle(IPC_CHANNELS.removeGitIndexLock, (event, request: CoordinatedRequest<GitIndexLockRemoveRequest>) =>
  runExclusiveGitOperation(
    (signal) => gitIndexLockService.remove(request, signal),
    repositoryOperationOptions(event, request.operationId, request.repoPath)
  )
);

ipcMain.handle(IPC_CHANNELS.stageFiles, async (event, request: CoordinatedRequest<GitPathRequest>) => {
  return runExclusiveGitOperation(
    async () => (await vcsRouter.serviceForRepo(request.repoPath)).stageFiles(request),
    indexOperationOptions(event, request.operationId, request.repoPath)
  );
});

ipcMain.handle(IPC_CHANNELS.unstageFiles, async (event, request: CoordinatedRequest<GitPathRequest>) => {
  return runExclusiveGitOperation(
    async () => (await vcsRouter.serviceForRepo(request.repoPath)).unstageFiles(request),
    indexOperationOptions(event, request.operationId, request.repoPath)
  );
});

ipcMain.handle(IPC_CHANNELS.discardHunk, async (event, request: CoordinatedRequest<GitHunkRequest>) => {
  return runExclusiveGitOperation(
    async () => {
      if ((await vcsRouter.resolveKind(request.repoPath)) !== "git") {
        return createOperationFailure(request.repoPath, "Revert Hunk is available only for Git repositories.");
      }
      return gitService.discardHunk(request);
    },
    repositoryOperationOptions(event, request.operationId, request.repoPath)
  );
});

ipcMain.handle(IPC_CHANNELS.stageHunk, async (event, request: CoordinatedRequest<GitHunkRequest>) => {
  return runExclusiveGitOperation(
    async () => (await vcsRouter.serviceForRepo(request.repoPath)).stageHunk(request),
    repositoryOperationOptions(event, request.operationId, request.repoPath)
  );
});

ipcMain.handle(IPC_CHANNELS.unstageHunk, async (event, request: CoordinatedRequest<GitHunkRequest>) => {
  return runExclusiveGitOperation(
    async () => (await vcsRouter.serviceForRepo(request.repoPath)).unstageHunk(request),
    repositoryOperationOptions(event, request.operationId, request.repoPath)
  );
});

ipcMain.handle(IPC_CHANNELS.commitChanges, async (event, request: CoordinatedRequest<GitCommitRequest>) => {
  return runTrustedExclusiveGitOperation(
    async () => (await vcsRouter.serviceForRepo(request.repoPath)).commitChanges(request),
    // A commit can exist although it was cancelled in a late hook. The result says so.
    repositoryOperationOptions(event, request.operationId, request.repoPath, LOCAL_OPERATION_TIMEOUT_MS, true)
  );
});

ipcMain.handle(IPC_CHANNELS.commitWithRemoteCheck, async (event, request: CoordinatedRequest<GitCommitRequest>) => {
  return runTrustedExclusiveRepositoryOperation(
    async () => withOwnedGitOutput(event, request.repoPath, async (onOutput) => {
      const settings = await getAppSettingsService().getSettings();
      return gitService.commitWithRemoteCheck(request, onOutput, remoteCheckLeaseDurationMs(settings));
    }),
    repositoryOperationOptions(event, request.operationId, request.repoPath, NETWORK_OPERATION_TIMEOUT_MS, true),
    (failure): GitCommitWithRemoteCheckResult => ({
      ...failure,
      outcome: "preflight-failed",
      commitCreated: false,
      branchName: null,
      ahead: null,
      behind: null
    }),
    (): GitCommitWithRemoteCheckResult => ({
      repoPath: request.repoPath,
      exitCode: -1,
      stdout: "",
      stderr: "Another git command is already running for this repository.",
      outcome: "preflight-failed",
      commitCreated: false,
      branchName: null,
      ahead: null,
      behind: null
    })
  );
});

// Read access never blocks or fails an operation the user starts meanwhile. The
// check is only a head start, so an untrusted repository, a cancellation, or a
// failure ends it quietly and the commit checks the remote itself.
ipcMain.handle(IPC_CHANNELS.prepareRemoteCheck, async (event, request: CoordinatedRequest<{ repoPath: string }>): Promise<void> => {
  const { resolveScopePath: _scope, ...options } = repositoryOperationOptions(event, request.operationId, request.repoPath);
  await runCoordinatedRepositoryOperation(
    repositoryOperations,
    processRunner,
    { ...options, access: "read" },
    (signal) => processLanes.runInBackground(async () => {
      const settings = await getAppSettingsService().getSettings();
      if (!requiresUpToDateUpstreamBeforeCommit(settings.gitBehaviors)) return;
      if (await vcsRouter.resolveKind(request.repoPath) !== "git" || !await isTrustedRepo(request.repoPath)) return;
      signal.throwIfAborted();
      await gitService.prepareRemoteCheck(request.repoPath, remoteCheckLeaseDurationMs(settings));
    }),
    () => undefined
  ).catch(() => undefined);
});

ipcMain.handle(IPC_CHANNELS.commitAndPush, async (event, request: CoordinatedRequest<GitCommitRequest>) => {
  // Only an already-created GitHub service can hold cached History insights.
  return forgetUnpublishedHistoryAfterPush(githubService, request.repoPath, runTrustedExclusiveRepositoryOperation(
    async (signal) => withOwnedGitOutput(event, request.repoPath, async (onOutput) => {
      const settings = await getAppSettingsService().getSettings();
      const pushOptions = {
        ...await snapshotGitPushExecutionOptions(() => Promise.resolve(settings), signal),
        remoteCheckLeaseDurationMs: remoteCheckLeaseDurationMs(settings)
      };
      return gitService.commitAndPush(request, onOutput, pushOptions);
    }),
    repositoryOperationOptions(event, request.operationId, request.repoPath, NETWORK_OPERATION_TIMEOUT_MS, true),
    (failure): GitCommitAndPushResult => ({
      ...failure,
      outcome: "preflight-failed",
      commitCreated: false,
      branchName: null,
      ahead: null,
      behind: null,
      previousHeadOid: null,
      headOid: null,
      canUndoCommit: false
    }),
    (): GitCommitAndPushResult => ({
      repoPath: request.repoPath,
      exitCode: -1,
      stdout: "",
      stderr: "Another git command is already running for this repository.",
      outcome: "preflight-failed",
      commitCreated: false,
      branchName: null,
      ahead: null,
      behind: null,
      previousHeadOid: null,
      headOid: null,
      canUndoCommit: false
    })
  ));
});

ipcMain.handle(IPC_CHANNELS.undoCommitAndKeepStaged, async (event, request: CoordinatedRequest<GitUndoCommitRequest>) => {
  return runTrustedExclusiveGitOperation(
    () => gitService.undoCommitAndKeepStaged(request),
    repositoryOperationOptions(event, request.operationId, request.repoPath)
  );
});

ipcMain.handle(IPC_CHANNELS.getAmendPreview, async (_event, request: GitAmendPreviewRequest) => {
  return gitService.getAmendPreview(request);
});

ipcMain.handle(IPC_CHANNELS.amendLastCommit, async (event, request: CoordinatedRequest<GitAmendExecuteRequest>) => {
  return runTrustedExclusiveRepositoryOperation(
    async () => withOwnedGitOutput(event, request.repoPath, (onOutput) => gitService.amendLastCommit(request, onOutput)),
    repositoryOperationOptions(event, request.operationId, request.repoPath, LOCAL_OPERATION_TIMEOUT_MS, true),
    (failure): GitAmendResult => ({
      ...failure,
      outcome: "failed",
      message: failure.stderr,
      previousHeadOid: null,
      headOid: null,
      recoveryRef: null
    }),
    (): GitAmendResult => ({
      repoPath: request.repoPath,
      exitCode: -1,
      stdout: "",
      stderr: "Another Git command is already running for this repository or a linked worktree.",
      outcome: "failed",
      message: "Another Git command is already running for this repository or a linked worktree.",
      previousHeadOid: null,
      headOid: null,
      recoveryRef: null
    })
  );
});

ipcMain.handle(IPC_CHANNELS.restoreAmendRecovery, async (event, request: CoordinatedRequest<GitAmendRestoreRequest>) => {
  return runTrustedExclusiveRepositoryOperation(
    async () => withOwnedGitOutput(event, request.repoPath, (onOutput) => gitService.restoreAmendRecovery(request, onOutput)),
    repositoryOperationOptions(event, request.operationId, request.repoPath, LOCAL_OPERATION_TIMEOUT_MS, true),
    (failure): GitAmendRestoreResult => ({
      ...failure,
      outcome: "failed",
      message: failure.stderr,
      previousHeadOid: null,
      headOid: null,
      recoveryRef: null
    }),
    (): GitAmendRestoreResult => ({
      repoPath: request.repoPath,
      exitCode: -1,
      stdout: "",
      stderr: "Another Git command is already running for this repository or a linked worktree.",
      outcome: "failed",
      message: "Another Git command is already running for this repository or a linked worktree.",
      previousHeadOid: null,
      headOid: null,
      recoveryRef: null
    })
  );
});

ipcMain.handle(IPC_CHANNELS.copyCommitShaToClipboard, async (_event, request: GitCommitHashRequest) => {
  clipboard.writeText(request.hash.trim());
  return createOperationSuccess(request.repoPath, "Commit SHA copied to clipboard.");
});

ipcMain.handle(IPC_CHANNELS.resetBranchToCommit, async (event, request: CoordinatedRequest<GitResetCommitRequest>) => {
  return runTrustedExclusiveGitOperation(
    async () => (await vcsRouter.serviceForRepo(request.repoPath)).resetBranchToCommit(request),
    repositoryOperationOptions(event, request.operationId, request.repoPath)
  );
});

ipcMain.handle(IPC_CHANNELS.revertCommit, async (event, request: CoordinatedRequest<GitCommitHashRequest>) => {
  return runTrustedExclusiveGitOperation(
    async () => (await vcsRouter.serviceForRepo(request.repoPath)).revertCommit(request),
    repositoryOperationOptions(event, request.operationId, request.repoPath)
  );
});

ipcMain.handle(IPC_CHANNELS.getPushCommitCount, async (_event, request: GitPushCommitCountRequest) => {
  return gitService.getPushCommitCount(request);
});

ipcMain.handle(IPC_CHANNELS.getIntegrationPreview, async (_event, request: GitIntegrationPreviewRequest) => {
  return gitService.getIntegrationPreview(request);
});

ipcMain.handle(IPC_CHANNELS.runIntegration, async (event, request: CoordinatedRequest<GitIntegrationExecuteRequest>) => {
  return runTrustedExclusiveRepositoryOperation(
    async () => withOwnedGitOutput(event, request.repoPath, (onOutput) => gitService.runIntegration(request, onOutput)),
    repositoryOperationOptions(event, request.operationId, request.repoPath),
    (failure) => createIntegrationFailure(request, failure.stderr),
    () => createIntegrationFailure(request, "Another Git command is already running for this repository or a linked worktree.")
  );
});

ipcMain.handle(IPC_CHANNELS.pushWithForceLease, async (event, request: CoordinatedRequest<GitForceWithLeaseRequest>) => {
  return forgetUnpublishedHistoryAfterPush(githubService, request.repoPath, runTrustedExclusiveGitOperation(
    async () => withOwnedGitOutput(event, request.repoPath, (onOutput) => gitService.pushWithForceLease(request, onOutput)),
    repositoryOperationOptions(event, request.operationId, request.repoPath, NETWORK_OPERATION_TIMEOUT_MS)
  ));
});

ipcMain.handle(IPC_CHANNELS.createTag, async (event, request: CoordinatedRequest<GitCreateTagRequest>) => {
  return runTrustedExclusiveGitOperation(
    async () => (await vcsRouter.serviceForRepo(request.repoPath)).createTag(request),
    repositoryOperationOptions(event, request.operationId, request.repoPath)
  );
});

ipcMain.handle(IPC_CHANNELS.deleteTag, async (event, request: CoordinatedRequest<GitDeleteTagRequest>) => {
  return runTrustedExclusiveGitOperation(
    async () => (await vcsRouter.serviceForRepo(request.repoPath)).deleteTag(request),
    repositoryOperationOptions(event, request.operationId, request.repoPath)
  );
});

ipcMain.handle(IPC_CHANNELS.getCheckoutTags, async (_event, request: GitTagListRequest) => {
  if (request.remoteName) await assertTrustedRepo(request.repoPath);
  return gitService.getCheckoutTags(request);
});

ipcMain.handle(IPC_CHANNELS.checkoutTag, async (event, request: CoordinatedRequest<GitTagCheckoutRequest>) => {
  return runTrustedExclusiveGitOperation(
    () => withOperationProgress(event, request, (onOutput) => gitService.checkoutTag(request, onOutput)),
    repositoryOperationOptions(event, request.operationId, request.repoPath, 0)
  );
});

ipcMain.handle(IPC_CHANNELS.switchBranch, async (event, request: CoordinatedRequest<GitBranchRequest>) => {
  return runTrustedExclusiveGitOperation(
    () => withOperationProgress(event, request, async (onOutput) =>
      (await vcsRouter.serviceForRepo(request.repoPath)).switchBranch(request, onOutput)),
    repositoryOperationOptions(event, request.operationId, request.repoPath, 0)
  );
});

ipcMain.handle(IPC_CHANNELS.createBranch, async (event, request: CoordinatedRequest<GitBranchRequest>) => {
  return runTrustedExclusiveGitOperation(
    async () => (await vcsRouter.serviceForRepo(request.repoPath)).createBranch(request),
    repositoryOperationOptions(event, request.operationId, request.repoPath)
  );
});

ipcMain.handle(IPC_CHANNELS.setBranchUpstream, async (event, request: CoordinatedRequest<GitUpstreamRequest>) => {
  return runTrustedExclusiveGitOperation(
    async () => (await vcsRouter.serviceForRepo(request.repoPath)).setBranchUpstream(request),
    repositoryOperationOptions(event, request.operationId, request.repoPath)
  );
});

ipcMain.handle(IPC_CHANNELS.publishBranch, async (event, request: CoordinatedRequest<GitPublishBranchRequest>): Promise<GitRunResult> => {
  return runTrustedExclusiveRepositoryOperation<GitRunResult>(
    async (signal) => withOwnedGitOutput(event, request.repoPath, async (onOutput) => {
      const pushOptions = await snapshotGitPushExecutionOptions(
        () => getAppSettingsService().getSettings(),
        signal
      );
      return (await vcsRouter.serviceForRepo(request.repoPath)).publishBranch(request, onOutput, pushOptions);
    }),
    repositoryOperationOptions(event, request.operationId, request.repoPath, NETWORK_OPERATION_TIMEOUT_MS, true),
    (failure) => createGitRunFailure("untrusted", "publish", request.repoPath, failure.stderr),
    () => createGitRunFailure(
      "busy",
      "publish",
      request.repoPath,
      "Another git command is already running for this repository."
    )
  );
});

ipcMain.handle(IPC_CHANNELS.getGitConfig, (_event, request: GitConfigRequest) => gitConfigService.getSettings(request));

ipcMain.handle(IPC_CHANNELS.saveGitConfig, (event, request: CoordinatedRequest<GitConfigSaveRequest>) => {
  const operationKey = request.scope === "repository" ? request.repoPath : "git-global-config";
  const options = repositoryOperationOptions(event, request.operationId, operationKey);
  const operation = (signal: AbortSignal) => gitConfigService.saveSettings(request, signal);
  const busy = () => { throw new Error("Another Git operation is running. Retry when it finishes."); };
  return request.scope === "repository"
    ? runTrustedExclusiveRepositoryOperation(operation, options, (failure) => { throw new Error(failure.stderr); }, busy)
    : runExclusiveRepositoryOperation(options, operation, busy);
});

ipcMain.handle(IPC_CHANNELS.testGitSigning, (event, request: CoordinatedRequest<GitSigningTestRequest>) => {
  const options = repositoryOperationOptions(event, request.operationId, request.repoPath || "git-global-config");
  const operation = () => gitConfigService.testSigning(request);
  const busy = () => { throw new Error("Another Git operation is running. Retry when it finishes."); };
  return request.repoPath
    ? runTrustedExclusiveRepositoryOperation(operation, options, (failure) => { throw new Error(failure.stderr); }, busy)
    : runExclusiveRepositoryOperation(options, operation, busy);
});

ipcMain.handle(IPC_CHANNELS.chooseGitConfigFile, async (_event, purpose: "signing-key" | "ignore") => {
  if (purpose !== "signing-key" && purpose !== "ignore") throw new Error("Choose a valid file type.");
  const options: Electron.OpenDialogOptions = {
    title: purpose === "ignore" ? "Select Personal Ignore File" : "Select Signing Key",
    properties: ["openFile", "showHiddenFiles"]
  };
  const result = mainWindow ? await dialog.showOpenDialog(mainWindow, options) : await dialog.showOpenDialog(options);
  return result.canceled ? null : result.filePaths[0] ?? null;
});

ipcMain.handle(IPC_CHANNELS.getGitIgnoreFile, (_event, request: GitConfigRequest) => gitConfigService.getIgnoreFile(request));

ipcMain.handle(IPC_CHANNELS.saveGitIgnoreFile, (event, request: CoordinatedRequest<GitIgnoreFileSaveRequest>) => {
  const options = repositoryOperationOptions(event, request.operationId, request.scope === "repository" ? request.repoPath : "git-global-config");
  const operation = (signal: AbortSignal) => gitConfigService.saveIgnoreFile(request, signal);
  const busy = () => { throw new Error("Another Git operation is running. Retry when it finishes."); };
  return request.scope === "repository"
    ? runTrustedExclusiveRepositoryOperation(operation, options, (failure) => { throw new Error(failure.stderr); }, busy)
    : runExclusiveRepositoryOperation(options, operation, busy);
});

ipcMain.handle(IPC_CHANNELS.getGitIdentity, async (_event, repoPath: string) => {
  return getGitIdentityService().getIdentity(repoPath);
});

ipcMain.handle(IPC_CHANNELS.saveGitIdentity, async (event, request: CoordinatedRequest<GitIdentitySaveRequest>) => {
  const operationKey = request.scope === "repository" ? request.repoPath : "git-global-config";
  const options = repositoryOperationOptions(event, request.operationId, operationKey);
  const operation = () => getGitIdentityService().saveIdentity(request);
  const busyResult = () => { throw new Error("Another git command is already running for this repository."); };

  return request.scope === "repository"
    ? runTrustedExclusiveRepositoryOperation(
        operation,
        options,
        (failure) => { throw new Error(failure.stderr); },
        busyResult
      )
    : runExclusiveRepositoryOperation(options, operation, busyResult);
});

ipcMain.handle(IPC_CHANNELS.getAiSettings, async () => {
  return getAiSettingsService().getSettings();
});

ipcMain.handle(IPC_CHANNELS.saveAiSettings, async (_event, request: AiSettingsSaveRequest) => {
  return getAiSettingsService().saveSettings(request);
});

ipcMain.handle(IPC_CHANNELS.quickCommitFiles, async (event, request: CoordinatedRequest<GitQuickCommitRequest>) => {
  return runTrustedExclusiveRepositoryOperation(
    async () => withOwnedGitOutput(event, request.repoPath, async (onOutput) => {
      if ((await vcsRouter.resolveKind(request.repoPath)) !== "git") {
        return createOperationFailure(request.repoPath, "Quick Commit is available only for Git repositories.");
      }
      const settings = await getAppSettingsService().getSettings();
      const leaseDurationMs = requiresUpToDateUpstreamBeforeCommit(settings.gitBehaviors)
        ? remoteCheckLeaseDurationMs(settings)
        : undefined;
      return gitService.quickCommitFiles(request, onOutput, leaseDurationMs);
    }),
    repositoryOperationOptions(event, request.operationId, request.repoPath, NETWORK_OPERATION_TIMEOUT_MS, true),
    (failure) => failure,
    () => createOperationFailure(request.repoPath, "Another git command is already running for this repository.")
  );
});

const QUICK_COMMIT_PHASE_TEXT: Record<QuickCommitPhase, string> = {
  generating: "Generating commit message…\n",
  committing: "Committing selected files…\n",
  pushing: "Pushing the branch…\n"
};

ipcMain.handle(IPC_CHANNELS.generateAndCommit, async (event, request: CoordinatedRequest<GenerateAndCommitRequest>) => {
  const operation = runTrustedExclusiveRepositoryOperation(
    (signal) => withOwnedGitOutput(event, request.repoPath, async (onOutput) => {
      if ((await vcsRouter.resolveKind(request.repoPath)) !== "git") {
        return createOperationFailure(request.repoPath, "Quick Commit is available only for Git repositories.");
      }
      const settings = await getAppSettingsService().getSettings();
      const leaseDurationMs = requiresUpToDateUpstreamBeforeCommit(settings.gitBehaviors)
        ? remoteCheckLeaseDurationMs(settings) : undefined;
      const pushOptions = request.push
        ? {
            ...await snapshotGitPushExecutionOptions(() => Promise.resolve(settings), signal),
            remoteCheckLeaseDurationMs: remoteCheckLeaseDurationMs(settings)
          }
        : undefined;
      return new QuickCommitService(gitService, getCommitMessageService()).generateAndCommit(
        request, signal, onOutput, leaseDurationMs,
        (phase) => onOutput({ runId: request.operationId, action: `quick-commit-${phase}`, stream: "system", text: QUICK_COMMIT_PHASE_TEXT[phase], timestamp: new Date().toISOString() }),
        (warning) => onOutput({ runId: request.operationId, action: "Quick Commit", stream: "stderr", text: `Warning: ${warning}\n`, timestamp: new Date().toISOString() }),
        pushOptions
      );
    }),
    repositoryOperationOptions(event, request.operationId, request.repoPath, NETWORK_OPERATION_TIMEOUT_MS, true),
    (failure) => failure,
    () => createOperationFailure(request.repoPath, "Another git command is already running for this repository.")
  );
  return request.push ? forgetUnpublishedHistoryAfterPush(githubService, request.repoPath, operation) : operation;
});

ipcMain.handle(IPC_CHANNELS.createStash, async (event, request: CoordinatedRequest<GitStashCreateRequest>) => {
  return runTrustedExclusiveGitOperation(
    async () => (await vcsRouter.serviceForRepo(request.repoPath)).createStash(request),
    repositoryOperationOptions(event, request.operationId, request.repoPath)
  );
});

for (const [channel, operation] of [
  [IPC_CHANNELS.applyStash, "applyStash"],
  [IPC_CHANNELS.popStash, "popStash"],
  [IPC_CHANNELS.dropStash, "dropStash"]
] as const) {
  ipcMain.handle(channel, async (event, request: CoordinatedRequest<GitStashRefRequest>) => {
    return runTrustedExclusiveGitOperation(
      async () => (await vcsRouter.serviceForRepo(request.repoPath))[operation](request),
      repositoryOperationOptions(event, request.operationId, request.repoPath)
    );
  });
}

ipcMain.handle(IPC_CHANNELS.createBranchFromStash, async (event, request: CoordinatedRequest<GitStashBranchRequest>) => {
  return runTrustedExclusiveGitOperation(
    async () => (await vcsRouter.serviceForRepo(request.repoPath)).createBranchFromStash(request),
    repositoryOperationOptions(event, request.operationId, request.repoPath)
  );
});

ipcMain.handle(IPC_CHANNELS.getRepositoryAiSettings, async (_event, request: RepositoryAiSettingsRequest) => {
  return getAiSettingsService().getRepositorySettings(request.repoPath);
});

ipcMain.handle(IPC_CHANNELS.saveRepositoryAiSettings, async (_event, request: RepositoryAiSettingsSaveRequest) => {
  return getAiSettingsService().saveRepositorySettings(request);
});

ipcMain.handle(IPC_CHANNELS.getRepositorySyncSettings, async (_event, request: RepositorySyncSettingsRequest) => {
  return getRepositorySyncSettingsService().getSettings(request.repoPath);
});

ipcMain.handle(IPC_CHANNELS.saveRepositorySyncSettings, async (_event, request: RepositorySyncSettingsSaveRequest) => {
  return getRepositorySyncSettingsService().saveSettings(request);
});

ipcMain.handle(IPC_CHANNELS.getRepositoryAnalyticsSettings, async (_event, request: RepositorySyncSettingsRequest) => {
  return getRepositoryAnalyticsSettingsService().getSettings(request.repoPath);
});

ipcMain.handle(IPC_CHANNELS.saveRepositoryAnalyticsSettings, async (_event, request: RepositoryAnalyticsSettings) => {
  return getRepositoryAnalyticsSettingsService().saveSettings(request);
});

ipcMain.handle(IPC_CHANNELS.checkoutRemoteBranch, async (event, request: CoordinatedRequest<GitRemoteBranchCheckoutRequest>) => {
  return runTrustedExclusiveGitOperation(
    () => withOperationProgress(event, request, async (onOutput) =>
      (await vcsRouter.serviceForRepo(request.repoPath)).checkoutRemoteBranch(request, onOutput)),
    repositoryOperationOptions(event, request.operationId, request.repoPath, 0)
  );
});

ipcMain.handle(IPC_CHANNELS.checkoutGitHubPullRequest, async (event, request: CoordinatedRequest<GitHubPullRequestCheckoutRequest>) => {
  return runTrustedExclusiveGitOperation(
    () => withOperationProgress(event, request, async (onOutput) =>
      (await vcsRouter.serviceForRepo(request.repoPath)).checkoutGitHubPullRequest(request, onOutput)),
    repositoryOperationOptions(event, request.operationId, request.repoPath, 0)
  );
});

ipcMain.handle(IPC_CHANNELS.renameBranch, async (event, request: CoordinatedRequest<GitRenameBranchRequest>) => {
  return runTrustedExclusiveGitOperation(
    async () => (await vcsRouter.serviceForRepo(request.repoPath)).renameBranch(request),
    repositoryOperationOptions(event, request.operationId, request.repoPath)
  );
});

ipcMain.handle(IPC_CHANNELS.deleteRemoteBranches, async (event, request: CoordinatedRequest<GitDeleteRemoteBranchesRequest>) => {
  return runTrustedExclusiveGitOperation(
    () => withOperationProgress(event, request, (onOutput) => gitService.deleteRemoteBranches(request, onOutput)),
    repositoryOperationOptions(event, request.operationId, request.repoPath, 0)
  );
});

ipcMain.handle(IPC_CHANNELS.deleteBranch, async (event, request: CoordinatedRequest<GitDeleteBranchRequest>) => {
  return runTrustedExclusiveGitOperation(
    async () => (await vcsRouter.serviceForRepo(request.repoPath)).deleteBranch(request),
    repositoryOperationOptions(event, request.operationId, request.repoPath)
  );
});

ipcMain.handle(IPC_CHANNELS.createWorktree, async (event, request: CoordinatedRequest<GitWorktreeCreateRequest>) => {
  return runTrustedExclusiveGitOperation(
    async () => withOwnedGitOutput(event, request.repoPath, async (onOutput) =>
      (await vcsRouter.serviceForRepo(request.repoPath)).createWorktree(request, onOutput)),
    repositoryOperationOptions(event, request.operationId, request.repoPath, 0)
  );
});

ipcMain.handle(IPC_CHANNELS.checkWorktreeRemoval, async (_event, request: GitWorktreeRequest) => {
  const trustFailure = await requireTrustedRepo(request.repoPath);
  if (trustFailure) {
    return {
      repoPath: request.repoPath,
      worktreePath: request.worktreePath,
      canRemove: false,
      canForceRemove: false,
      isClean: false,
      reason: trustFailure.stderr
    };
  }
  return (await vcsRouter.serviceForRepo(request.repoPath)).checkWorktreeRemoval(request);
});

ipcMain.handle(IPC_CHANNELS.removeWorktree, async (event, request: CoordinatedRequest<GitWorktreeRemoveRequest>) => {
  return runTrustedExclusiveGitOperation(
    async () => (await vcsRouter.serviceForRepo(request.repoPath)).removeWorktree(request),
    repositoryOperationOptions(event, request.operationId, request.repoPath)
  );
});

ipcMain.handle(IPC_CHANNELS.getAiReasoningCapabilities, async (_event, request: GetAiReasoningCapabilitiesRequest) => {
  return getAiReasoningCapabilityService().getCapabilities(request);
});

ipcMain.handle(IPC_CHANNELS.getAppSettings, async () => {
  return getAppSettingsService().getSettings();
});

ipcMain.handle(IPC_CHANNELS.saveAppSettings, async (_event, request: AppSettingsSaveRequest) => {
  const settings = await getAppSettingsService().saveSettings(request);
  setSentryTelemetryEnabled(settings.privacy.shareAnonymousDiagnostics);
  return settings;
});

ipcMain.handle(IPC_CHANNELS.setWindowZoomFactor, (event, zoomFactor: number) => {
  event.sender.setZoomFactor(normalizeZoomFactorForSave(zoomFactor));
});

ipcMain.handle(IPC_CHANNELS.generateCommitMessage, async (event, request: CoordinatedRequest<GenerateCommitMessageRequest>) => {
  return runTrustedExclusiveGitOperation(
    (signal) => withGenerationWarnings(event, request.repoPath, "Generating commit message", (onWarning) =>
      getCommitMessageService().generateCommitMessage(request, signal, onWarning)),
    { ...repositoryOperationOptions(event, request.operationId, request.repoPath), writesRepository: false }
  );
});

ipcMain.handle(IPC_CHANNELS.getRemoteConfigs, async (_event, repoPath: string) => {
  return (await vcsRouter.serviceForRepo(repoPath)).getRemoteConfigs(repoPath);
});

ipcMain.handle(IPC_CHANNELS.addRemote, async (event, request: CoordinatedRequest<GitAddRemoteRequest>) => {
  return runTrustedExclusiveGitOperation(
    async () => (await vcsRouter.serviceForRepo(request.repoPath)).addRemote(request),
    repositoryOperationOptions(event, request.operationId, request.repoPath)
  );
});

ipcMain.handle(IPC_CHANNELS.renameRemote, async (event, request: CoordinatedRequest<GitRenameRemoteRequest>) => {
  return runTrustedExclusiveGitOperation(
    async () => (await vcsRouter.serviceForRepo(request.repoPath)).renameRemote(request),
    repositoryOperationOptions(event, request.operationId, request.repoPath)
  );
});

ipcMain.handle(IPC_CHANNELS.setRemoteUrl, async (event, request: CoordinatedRequest<GitSetRemoteUrlRequest>) => {
  return runTrustedExclusiveGitOperation(
    async () => (await vcsRouter.serviceForRepo(request.repoPath)).setRemoteUrl(request),
    repositoryOperationOptions(event, request.operationId, request.repoPath)
  );
});

ipcMain.handle(IPC_CHANNELS.removeRemote, async (event, request: CoordinatedRequest<GitRemoveRemoteRequest>) => {
  return runTrustedExclusiveGitOperation(
    async () => (await vcsRouter.serviceForRepo(request.repoPath)).removeRemote(request),
    repositoryOperationOptions(event, request.operationId, request.repoPath)
  );
});

ipcMain.handle(IPC_CHANNELS.generatePrTitle, async (event, request: CoordinatedRequest<GeneratePrTitleRequest>) => {
  return runTrustedExclusiveGitOperation(
    (signal) => getPrDescriptionService().generatePrTitle(request, signal),
    { ...repositoryOperationOptions(event, request.operationId, request.repoPath), writesRepository: false }
  );
});

ipcMain.handle(IPC_CHANNELS.generatePrDescription, async (event, request: CoordinatedRequest<GeneratePrDescriptionRequest>) => {
  return runTrustedExclusiveGitOperation(
    (signal) => getPrDescriptionService().generatePrDescription(request, signal),
    { ...repositoryOperationOptions(event, request.operationId, request.repoPath), writesRepository: false }
  );
});

ipcMain.handle(IPC_CHANNELS.openExternalUrl, async (_event, request: ExternalUrlRequest) => {
  const parsed = normalizeExternalUrl(request.url);
  if ("error" in parsed) {
    throw new Error(parsed.error);
  }

  await shell.openExternal(parsed.url);
});

ipcMain.handle(IPC_CHANNELS.openFile, async (_event, request: FileSystemPathRequest) => {
  const resolved = resolveRepoFilePath(request);
  if ("error" in resolved) {
    return createOperationFailure(request.repoPath, resolved.error);
  }

  const stats = await getStats(resolved.absolutePath);
  if (!stats) {
    return createOperationFailure(request.repoPath, "File does not exist.");
  }

  if (!stats.isFile()) {
    return createOperationFailure(request.repoPath, "Only files can be opened.");
  }

  const policyError = getOpenRepositoryFileError(resolved.absolutePath);
  if (policyError) {
    return createOperationFailure(request.repoPath, policyError);
  }

  const error = await shell.openPath(resolved.absolutePath);
  if (error) {
    return createOperationFailure(request.repoPath, error);
  }

  return createOperationSuccess(request.repoPath, "File opened.");
});

ipcMain.handle(IPC_CHANNELS.showInExplorer, async (_event, request: FileSystemPathRequest) => {
  const resolved = resolveRepoFilePath(request);
  if ("error" in resolved) {
    return createOperationFailure(request.repoPath, resolved.error);
  }

  shell.showItemInFolder(await getExplorerTarget(resolved.absolutePath, resolved.repoRoot));
  return createOperationSuccess(request.repoPath, "Shown in Explorer.");
});

ipcMain.handle(IPC_CHANNELS.showRepositoryInExplorer, async (_event, repoPath: string) => {
  return showRepositoryInExplorer(repoPath, shell.openPath);
});

ipcMain.handle(IPC_CHANNELS.copyPathToClipboard, async (_event, request: FileSystemPathRequest) => {
  const resolved = resolveRepoFilePath(request);
  if ("error" in resolved) {
    return createOperationFailure(request.repoPath, resolved.error);
  }

  clipboard.writeText(resolved.absolutePath);
  return createOperationSuccess(request.repoPath, "Path copied to clipboard.");
});

ipcMain.handle(IPC_CHANNELS.copyTextToClipboard, async (_event, request: ClipboardTextRequest) => {
  clipboard.writeText(request.text);
  return createOperationSuccess("", "Text copied to clipboard.");
});

ipcMain.handle(IPC_CHANNELS.readRepositoryClipboard, async () => parseRepositorySource(await clipboard.readText(), { fromClipboard: true }));
ipcMain.handle(IPC_CHANNELS.getCloneDestination, (_event, request: Pick<GitCloneRequest, "parentPath" | "directoryName">) => inspectCloneDestination(request));
ipcMain.handle(IPC_CHANNELS.getGitHubRepositories, (event, request: import("../shared/types").GitHubRepositoryDiscoveryRequest) =>
  handleRead(event, request, (signal) => new GitHubRepositoryDiscoveryService(getGitHubClient()).list(request, signal)));
ipcMain.handle(IPC_CHANNELS.getGitHubCloneDetails, (event, request: { source: string; requestId?: string }) =>
  handleRead(event, request, (signal) => new GitHubRepositoryDiscoveryService(getGitHubClient()).details(request.source, signal)));

ipcMain.handle(IPC_CHANNELS.deleteFile, async (event, request: CoordinatedRequest<FileSystemPathRequest>) => {
  return runExclusiveGitOperation(() => deleteFiles({
    repoPath: request.repoPath,
    paths: [
      request.path
    ]
  }, shell.trashItem), repositoryOperationOptions(event, request.operationId, request.repoPath));
});

ipcMain.handle(IPC_CHANNELS.deleteFiles, async (event, request: CoordinatedRequest<FileSystemPathListRequest>) => {
  return runExclusiveGitOperation(
    () => deleteFiles(request, shell.trashItem),
    repositoryOperationOptions(event, request.operationId, request.repoPath)
  );
});

ipcMain.handle(IPC_CHANNELS.getDiscardSnapshot, (event, request: GitDiscardSnapshotRequest) =>
  handleRead(event, request, async (signal) =>
    processRunner.runWithSignal(signal, () => gitService.getDiscardSnapshot(request))));

ipcMain.handle(IPC_CHANNELS.revertFileChanges, async (event, request: CoordinatedRequest<GitFileChangesRequest>) => {
  return runExclusiveGitOperation(
    async () => (await vcsRouter.serviceForRepo(request.repoPath)).revertFileChanges(request),
    repositoryOperationOptions(event, request.operationId, request.repoPath)
  );
});

ipcMain.handle(IPC_CHANNELS.addPathToIgnore, async (event, request: CoordinatedRequest<GitIgnorePathRequest>) => {
  return runExclusiveGitOperation(
    async () => (await vcsRouter.serviceForRepo(request.repoPath)).addPathToIgnore(request),
    repositoryOperationOptions(event, request.operationId, request.repoPath)
  );
});

ipcMain.handle(IPC_CHANNELS.cloneRepository, async (event, request: CoordinatedRequest<GitCloneRequest>) => {
  return runExclusiveGitOperation(
    (signal) => cloneRepositoryWithSource(request, signal, {
      git: gitService, lore: loreService, github: new GitHubRepositoryDiscoveryService(getGitHubClient()),
      rememberParent: (parentPath) => getAppSettingsService().rememberCloneParent(parentPath)
    }),
    repositoryOperationOptions(event, request.operationId, request.parentPath, NETWORK_OPERATION_TIMEOUT_MS, request.fork === true)
  );
});

ipcMain.handle(IPC_CHANNELS.checkRepositoryAccess, async (event, request: CoordinatedRequest<GitRepositoryAccessCheckRequest>) => {
  return runExclusiveRepositoryOperation(
    { ...repositoryOperationOptions(event, request.operationId, request.source, NETWORK_OPERATION_TIMEOUT_MS), access: "read" },
    async () => {
      const service = isLoreSource(request.source) ? loreService : gitService;
      return service.checkRepositoryAccess(request);
    },
    () => ({
      source: request.source,
      exitCode: -1,
      stdout: "",
      stderr: "Another git command is already running for this repository.",
      branches: [],
      defaultBranch: null
    })
  );
});

ipcMain.handle(IPC_CHANNELS.runGitAction, async (event, request: CoordinatedRequest<GitRunRequest>) => {
  const operation = runTrustedExclusiveRepositoryOperation(
    async (signal) => withOwnedGitOutput(event, request.repoPath, async (onOutput) => {
      const service = await vcsRouter.serviceForRepo(request.repoPath);
      if (request.action !== "push") {
        return service.runGitAction(request, onOutput);
      }
      const pushOptions = await snapshotGitPushExecutionOptions(
        () => getAppSettingsService().getSettings(),
        signal
      );
      return service.runGitAction(request, onOutput, pushOptions);
    }),
    {
      ...repositoryOperationOptions(event, request.operationId, request.repoPath, NETWORK_OPERATION_TIMEOUT_MS, request.action === "push"),
      access: request.action === "fetch" ? "fetch" : request.action === "push" ? "remote-sync" : "exclusive",
      resolveAccess: async (signal) => {
        if ((request.action !== "fetch" && request.action !== "push") || await vcsRouter.resolveKind(request.repoPath) !== "git") return "exclusive";
        return request.action === "fetch" && await processRunner.runWithSignal(signal, () => gitService.fetchLeavesIndexAlone(request.repoPath))
          ? "fetch" : "remote-sync";
      }
    },
    (failure) => createGitRunFailure("untrusted", request.action, request.repoPath, failure.stderr),
    () => createGitRunFailure(
      "busy",
      request.action,
      request.repoPath,
      "Another git command is already running for this repository."
    )
  );
  // Fetch and pull do not publish local commits.
  return request.action === "push" ? forgetUnpublishedHistoryAfterPush(githubService, request.repoPath, operation) : operation;
});

ipcMain.handle(IPC_CHANNELS.generateCommitPlan, async (event, request: CoordinatedRequest<GenerateCommitPlanRequest>) => {
  return runTrustedExclusiveRepositoryOperation<GenerateCommitPlanResult>(
    async (signal) => {
      if ((await vcsRouter.resolveKind(request.repoPath)) !== "git") {
        return createCommitPlanFailure(request.repoPath, "Commit plans are available only for Git repositories.");
      }
      return withGenerationWarnings(event, request.repoPath, "Generating commit plan", (onWarning) =>
        getCommitPlanService().generateCommitPlan(request, signal, onWarning));
    },
    { ...repositoryOperationOptions(event, request.operationId, request.repoPath), writesRepository: false },
    (failure) => createCommitPlanFailure(request.repoPath, failure.stderr),
    () => createCommitPlanFailure(request.repoPath, "Another operation is already running for this repository.")
  );
});

ipcMain.handle(IPC_CHANNELS.validateCommitPlan, (event, request: CommitPlanValidationRequest) =>
  handleRead(event, request, (signal) => processRunner.runWithSignal(signal, async () => {
    await assertTrustedRepo(request.repoPath);
    if ((await vcsRouter.resolveKind(request.repoPath)) !== "git") {
      return {
        repoPath: request.repoPath,
        valid: false,
        stderr: "Commit plans are available only for Git repositories."
      };
    }
    return getCommitPlanService().validateCommitPlan(request, signal);
  })));

ipcMain.handle(IPC_CHANNELS.getPullRecovery, async (_event, repoPath: string) => {
  return (await vcsRouter.serviceForRepo(repoPath)).getPullRecovery(repoPath);
});

ipcMain.handle(IPC_CHANNELS.resolvePullRecovery, async (event, request: CoordinatedRequest<GitPullRecoveryRequest>) => {
  return runTrustedExclusiveRepositoryOperation(
    async () => (await vcsRouter.serviceForRepo(request.repoPath)).resolvePullRecovery(request),
    repositoryOperationOptions(event, request.operationId, request.repoPath, LOCAL_OPERATION_TIMEOUT_MS, true),
    (failure) => ({ ...failure, outcome: "failed" as const, recovery: null, recoveryRef: null }),
    () => ({
      repoPath: request.repoPath,
      exitCode: -1,
      stdout: "",
      stderr: "Another git command is already running for this repository.",
      outcome: "failed" as const,
      recovery: null,
      recoveryRef: null
    })
  );
});

ipcMain.handle(IPC_CHANNELS.resolveRepositoryOperation, async (event, request: CoordinatedRequest<GitRepositoryOperationActionRequest>) => {
  return runTrustedExclusiveRepositoryOperation(
    async () => (await vcsRouter.serviceForRepo(request.repoPath)).resolveRepositoryOperation(request),
    repositoryOperationOptions(event, request.operationId, request.repoPath),
    (failure): GitRepositoryOperationActionResult => ({ ...failure, outcome: "failed", state: null }),
    (): GitRepositoryOperationActionResult => ({
      repoPath: request.repoPath,
      exitCode: -1,
      stdout: "",
      stderr: "Another git command is already running for this repository or a linked worktree.",
      outcome: "failed",
      state: null
    })
  );
});

ipcMain.handle(IPC_CHANNELS.saveConflictResolution, async (event, request: CoordinatedRequest<GitConflictResolutionSaveRequest>) => {
  return runTrustedExclusiveRepositoryOperation<GitConflictResolutionSaveResult>(
    async () => (await vcsRouter.serviceForRepo(request.repoPath)).saveConflictResolution(request),
    repositoryOperationOptions(event, request.operationId, request.repoPath),
    (failure): GitConflictResolutionSaveResult => ({ ...failure, outcome: "failed", state: null }),
    (): GitConflictResolutionSaveResult => ({
      repoPath: request.repoPath,
      exitCode: -1,
      stdout: "",
      stderr: "Another git command is already running for this repository or a linked worktree.",
      outcome: "failed",
      state: null
    })
  );
});

ipcMain.handle(IPC_CHANNELS.runConfiguredAction, async (event, request: CoordinatedRequest<GitConfiguredActionRunRequest>) => {
  const actionName = request.name.trim() || "Actions";
  return runTrustedExclusiveRepositoryOperation(
    async () => withOwnedGitOutput(event, request.repoPath, async (onOutput) => {
      const service = await vcsRouter.serviceForRepo(request.repoPath);
      return service.runConfiguredAction(request, onOutput);
    }),
    repositoryOperationOptions(event, request.operationId, request.repoPath, CONFIGURED_ACTION_TIMEOUT_MS),
    (failure) => createGitRunFailure("untrusted", actionName, request.repoPath, failure.stderr),
    () => createGitRunFailure(
      "busy",
      actionName,
      request.repoPath,
      "Another git command is already running for this repository."
    )
  );
});

ipcMain.handle(IPC_CHANNELS.updateSubmodules, async (event, request: CoordinatedRequest<GitSubmoduleRequest>) => {
  return runTrustedExclusiveGitOperation(
    () => gitService.updateSubmodules(request),
    repositoryOperationOptions(event, request.operationId, request.repoPath, NETWORK_OPERATION_TIMEOUT_MS)
  );
});

ipcMain.handle(IPC_CHANNELS.syncSubmodules, async (event, request: CoordinatedRequest<GitSubmoduleRequest>) => {
  return runTrustedExclusiveGitOperation(
    () => gitService.syncSubmodules(request),
    repositoryOperationOptions(event, request.operationId, request.repoPath)
  );
});

ipcMain.handle(IPC_CHANNELS.saveConfiguredActions, async (event, request: CoordinatedRequest<GitConfiguredActionSaveRequest>) => {
  return runTrustedExclusiveGitOperation(
    async () => (await vcsRouter.serviceForRepo(request.repoPath)).saveConfiguredActions(request),
    { ...repositoryOperationOptions(event, request.operationId, request.repoPath), access: "actions-config" }
  );
});

ipcMain.handle(IPC_CHANNELS.inspectConfiguredActionScript, async (_event, request: GitConfiguredActionScriptInspectRequest) => {
  await assertTrustedRepo(request.repoPath);
  return (await vcsRouter.serviceForRepo(request.repoPath)).inspectConfiguredActionScript(request);
});

ipcMain.handle(IPC_CHANNELS.getUpdateState, async () => {
  return getAppUpdateService().getState();
});

ipcMain.handle(IPC_CHANNELS.getReleaseHistory, (_event, page: number) => {
  return getAppUpdateService().getReleaseHistory(page);
});

ipcMain.handle(IPC_CHANNELS.checkForUpdates, async () => {
  return getAppUpdateService().checkForUpdates();
});

ipcMain.handle(IPC_CHANNELS.downloadUpdate, async () => {
  return getAppUpdateService().downloadUpdate();
});

ipcMain.handle(IPC_CHANNELS.installUpdate, async () => {
  return getAppUpdateService().installUpdate();
});

ipcMain.handle(IPC_CHANNELS.minimizeWindow, () => {
  const window = getWindowForControl();
  window?.minimize();
  return getAppWindowState(window);
});

ipcMain.handle(IPC_CHANNELS.toggleMaximizeWindow, () => {
  const window = getWindowForControl();
  if (!window) {
    return getAppWindowState(window);
  }

  if (window.isMaximized()) {
    window.unmaximize();
  } else {
    window.maximize();
  }

  return getAppWindowState(window);
});

ipcMain.handle(IPC_CHANNELS.closeWindow, () => {
  getWindowForControl()?.close();
});

ipcMain.handle(IPC_CHANNELS.getWindowState, () => {
  return getAppWindowState(getWindowForControl());
});

ipcMain.handle(IPC_CHANNELS.startPerformanceDiagnostics, (event) => {
  watchRepositoryOperationOwner(event.sender);
  return performanceDiagnosticsSessions.start(event.sender);
});

ipcMain.handle(IPC_CHANNELS.getPerformanceDiagnosticsSnapshot, (event) => {
  return performanceDiagnosticsSessions.snapshot(event.sender);
});

ipcMain.handle(IPC_CHANNELS.stopPerformanceDiagnostics, (event) => {
  performanceDiagnosticsSessions.stop(event.sender);
});

ipcMain.on(IPC_CHANNELS.recordPerformanceRefresh, (_event, record: unknown) => {
  const normalized = normalizePerformanceRefreshRecord(record);
  if (normalized) {
    performanceDiagnostics.recordRefresh(normalized);
  }
});

function normalizePerformanceRefreshRecord(record: unknown): PerformanceRefreshRecord | null {
  if (!record || typeof record !== "object") return null;
  const candidate = record as Partial<PerformanceRefreshRecord>;
  if (!PERFORMANCE_REFRESH_KINDS.includes(candidate.refreshKind as PerformanceRefreshRecord["refreshKind"])) return null;
  if (!isNonNegativeFiniteNumber(candidate.requestCount)) return null;
  if (!isNonNegativeFiniteNumber(candidate.coalescedCount)) return null;
  if (!isNonNegativeFiniteNumber(candidate.queueDepth)) return null;
  return {
    refreshKind: candidate.refreshKind,
    requestCount: candidate.requestCount,
    coalescedCount: candidate.coalescedCount,
    queueDepth: candidate.queueDepth
  } as PerformanceRefreshRecord;
}

function isNonNegativeFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function runExclusiveGitOperation(
  operation: (signal: AbortSignal) => Promise<GitOperationResult>,
  options: RepositoryOperationOptions
): Promise<GitOperationResult> {
  return runExclusiveRepositoryOperation(
    options,
    operation,
    () => ({
      repoPath: options.repoPath,
      exitCode: -1,
      stdout: "",
      stderr: "Another git command is already running for this repository."
    })
  );
}

async function withGenerationWarnings<T extends Pick<GitOperationResult, "repoPath" | "exitCode">>(
  event: Electron.IpcMainInvokeEvent,
  repoPath: string,
  action: string,
  operation: (onWarning: (warning: string) => void) => Promise<T>
): Promise<T> {
  const runId = randomUUID();
  return withOwnedGitOutput(event, repoPath, (onOutput) => operation((warning) => {
    onOutput({ runId, action, stream: "stderr", text: `Warning: ${warning}\n`, timestamp: new Date().toISOString() });
  }));
}

async function withOwnedGitOutput<T extends Pick<GitOperationResult, "repoPath" | "exitCode">>(
  event: Electron.IpcMainInvokeEvent,
  repoPath: string,
  operation: (onOutput: (output: GitOutputEvent) => void) => Promise<T>
): Promise<T> {
  return runWithRepositoryGitOutput(gitOutputBatcher.createSink(event.sender), repoPath, operation);
}

/**
 * Streams output that only drives the renderer's progress display. The events
 * carry the operation's own ID, and the activity log skips them because it
 * records the operation's result instead.
 */
async function withOperationProgress(
  event: Electron.IpcMainInvokeEvent,
  request: CoordinatedRequest<{ repoPath: string }>,
  operation: (onOutput: (output: GitOutputEvent) => void) => Promise<GitOperationResult>
): Promise<GitOperationResult> {
  return withOwnedGitOutput(event, request.repoPath, (onOutput) =>
    operation((output) => onOutput({ ...output, runId: request.operationId, progressOnly: true })));
}

/**
 * Refreshes the index in the background process lane. Requests can come from
 * inside an operation, so the refresh runs under its own signal: cancelling
 * that operation must not kill Git while it writes the index. Git's own
 * checks keep the refresh from overwriting a concurrent index write.
 */
async function refreshRepositoryIndex(repoPath: string): Promise<void> {
  indexRefreshesRunning += 1;
  try {
    await processRunner.runWithSignal(
      new AbortController().signal,
      () => processLanes.runInBackground(() => gitService.refreshIndexStat(repoPath))
    );
  } finally {
    indexRefreshesRunning -= 1;
    indexRefreshFinishedAt = performance.now();
  }
}

function runTrustedExclusiveGitOperation(
  operation: (signal: AbortSignal) => Promise<GitOperationResult>,
  options: RepositoryOperationOptions
): Promise<GitOperationResult> {
  return runTrustedExclusiveRepositoryOperation(
    operation,
    options,
    (failure) => failure,
    () => createOperationFailure(
      options.repoPath,
      "Another git command is already running for this repository."
    )
  );
}

function runTrustedExclusiveRepositoryOperation<T>(
  operation: (signal: AbortSignal) => Promise<T>,
  options: RepositoryOperationOptions,
  trustFailure: (failure: GitOperationResult) => T | Promise<T>,
  busyResult: () => T
): Promise<T> {
  return runCoordinatedRepositoryOperationAfterPreflight(
    repositoryOperations,
    processRunner,
    options,
    () => requireTrustedRepo(options.repoPath),
    operation,
    trustFailure,
    busyResult
  ).catch((error: unknown) => {
    reportRepositoryOperationRejection(error);
    throw error;
  });
}

function runExclusiveRepositoryOperation<T>(
  options: RepositoryOperationOptions,
  operation: (signal: AbortSignal) => Promise<T>,
  busyResult: () => T
): Promise<T> {
  return runCoordinatedRepositoryOperation(
    repositoryOperations,
    processRunner,
    options,
    operation,
    busyResult
  ).catch((error: unknown) => {
    reportRepositoryOperationRejection(error);
    throw error;
  });
}

function reportRepositoryOperationRejection(error: unknown): void {
  const context = { subsystem: "repository" as const, operation: "repository-operation" as const };
  if (isAbortError(error)) {
    reportOperationalFailure({ ...context, category: "cancelled" });
    return;
  }
  if (isTimeoutError(error)) {
    reportOperationalFailure({ ...context, category: "timeout" }, { issue: "warning" });
    return;
  }
  if (
    (error instanceof TypeError && error.message === "Repository operation ID is required.") ||
    (error instanceof Error && error.name === "DuplicateRepositoryOperationIdError")
  ) {
    reportOperationalFailure({ ...context, category: "validation" });
    return;
  }
  reportUnexpectedError(error, context);
}

function createGitRunFailure(
  runIdPrefix: string,
  action: GitRunResult["action"],
  repoPath: string,
  stderr: string
): GitRunResult {
  const now = new Date().toISOString();
  return {
    runId: `${runIdPrefix}-${randomUUID()}`,
    action,
    repoPath,
    exitCode: -1,
    stdout: "",
    stderr,
    startedAt: now,
    endedAt: now
  };
}

function createIntegrationFailure(
  request: Pick<GitIntegrationExecuteRequest, "kind" | "repoPath">,
  message: string
): GitIntegrationResult {
  return {
    repoPath: request.repoPath,
    kind: request.kind,
    exitCode: -1,
    stdout: "",
    stderr: message,
    outcome: "failed",
    message,
    previousHeadOid: null,
    headOid: null,
    completedCommitOids: [],
    stoppedCommitOid: null,
    operationState: null,
    forceWithLease: null
  };
}

function createGitHubMutationFailure<T>(
  kind: "cancelled" | "timeout" | "unexpected",
  message: string,
  outcomeUnknown: boolean
): GitHubOperationResult<T> {
  const failure: GitHubFailure = {
    kind,
    message,
    retryable: false,
    retryAfterAt: null,
    outcomeUnknown,
    source: "combined",
    rateLimit: null
  };
  if (kind !== "unexpected" || outcomeUnknown) {
    reportGitHubFailure("mutation", failure);
  }
  return {
    ok: false,
    error: failure
  };
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

function isTimeoutError(error: unknown): boolean {
  return error instanceof Error && error.name === "TimeoutError";
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "The GitHub request did not complete.";
}

function repositoryOperationOptions(
  event: Electron.IpcMainInvokeEvent,
  operationId: string,
  repoPath: string,
  timeoutMs = LOCAL_OPERATION_TIMEOUT_MS,
  returnResultAfterAbort = false
): RepositoryOperationOptions {
  if (!event.senderFrame || event.senderFrame.isDestroyed()) {
    throw new DOMException("Operation owner is no longer available.", "AbortError");
  }
  const ownerId = getRepositoryOperationOwnerId(event);
  watchRepositoryOperationOwner(event.sender).add(ownerId);
  return {
    operationId,
    ownerId,
    repoPath,
    timeoutMs,
    ...(returnResultAfterAbort ? { returnResultAfterAbort: true } : {}),
    ...(path.isAbsolute(repoPath) ? {
      resolveScopePath: (signal: AbortSignal) => processRunner.runWithSignal(
        signal,
        () => gitService.resolveMutationScope(repoPath)
      )
    } : {})
  };
}

/** Staging changes only the index, so in a Git repository it may run beside a fetch. */
function indexOperationOptions(event: Electron.IpcMainInvokeEvent, operationId: string, repoPath: string): RepositoryOperationOptions {
  return {
    ...repositoryOperationOptions(event, operationId, repoPath),
    access: "index",
    resolveAccess: async () => await vcsRouter.resolveKind(repoPath) === "git" ? "index" : "exclusive"
  };
}

function getRepositoryOperationOwnerId(event: Electron.IpcMainInvokeEvent): string {
  return repositoryOperationOwnerId(event.sender.id, event.processId, event.frameId);
}

async function isTrustedRepo(repoPath: string): Promise<boolean> {
  const trustPath = await vcsRouter.resolveTrustPath(repoPath);
  return getRepoTrustService().isTrusted(trustPath);
}

async function assertTrustedRepo(repoPath: string): Promise<void> {
  const failure = await requireTrustedRepo(repoPath);
  if (failure) throw new Error(failure.stderr);
}

async function requireTrustedRepo(repoPath: string): Promise<GitOperationResult | null> {
  const trustPath = await vcsRouter.resolveTrustPath(repoPath);
  if (await getRepoTrustService().isTrusted(trustPath)) {
    return null;
  }

  return createOperationFailure(
    trustPath,
    "Do you trust this workspace? This is the first time Githead will run Git operations here that may execute configured hooks or local Git configuration."
  );
}

function normalizeExternalUrl(url: string): { url: string } | { error: string } {
  try {
    const parsed = new URL(url.trim());
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return {
        error: "Only HTTP and HTTPS links can be opened."
      };
    }

    return {
      url: parsed.href
    };
  } catch {
    return {
      error: "External URL is invalid."
    };
  }
}

interface PreparedCommitFileVersion {
  result: GitOperationResult;
  tempDir?: string;
  tempPath?: string;
}

async function prepareCommitFileVersion(request: GitCommitFileVersionRequest): Promise<PreparedCommitFileVersion> {
  const resolved = resolveRepoFilePath({
    repoPath: request.repoPath,
    path: request.path
  });
  if ("error" in resolved) {
    return { result: createOperationFailure(request.repoPath, resolved.error) };
  }

  const hash = request.hash.trim();
  if (!/^[0-9a-f]{7,64}$/i.test(hash)) {
    return { result: createOperationFailure(request.repoPath, "Commit hash is invalid.") };
  }

  const policyError = getOpenRepositoryFileError(resolved.absolutePath);
  if (policyError) {
    return { result: createOperationFailure(request.repoPath, policyError) };
  }

  const tempDir = await fs.mkdtemp(path.join(app.getPath("temp"), "githead-commit-file-"));
  const tempPath = path.join(tempDir, path.basename(resolved.absolutePath));
  const service = await vcsRouter.serviceForRepo(request.repoPath);
  const result = await service.writeCommitFileVersionToPath(
    request.repoPath,
    hash,
    request.path.replace(/\\/g, "/"),
    tempPath
  );

  if (result.exitCode !== 0) {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
    return {
      result: createOperationFailure(
        request.repoPath,
        result.stderr.trim() || result.error || "Unable to read file at the selected commit."
      )
    };
  }

  return {
    result: createOperationSuccess(request.repoPath, "Selected file version prepared."),
    tempDir,
    tempPath
  };
}

async function getExplorerTarget(absolutePath: string, repoRoot: string): Promise<string> {
  let currentPath = absolutePath;

  while (path.relative(repoRoot, currentPath) && !(await getStats(currentPath))) {
    const parentPath = path.dirname(currentPath);
    if (parentPath === currentPath) {
      return repoRoot;
    }

    currentPath = parentPath;
  }

  return currentPath;
}

function createOperationSuccess(repoPath: string, stdout: string): GitOperationResult {
  return {
    repoPath,
    exitCode: 0,
    stdout,
    stderr: ""
  };
}

function createOperationFailure(repoPath: string, stderr: string): GitOperationResult {
  return {
    repoPath,
    exitCode: -1,
    stdout: "",
    stderr
  };
}

function getWindowForControl(): BrowserWindow | null {
  return BrowserWindow.getFocusedWindow() ?? mainWindow;
}

function getAppWindowState(window: BrowserWindow | null): { isMaximized: boolean } {
  return {
    isMaximized: window?.isMaximized() ?? false
  };
}

function sendWindowState(window: BrowserWindow | null): void {
  window?.webContents.send(IPC_CHANNELS.windowState, getAppWindowState(window));
}

function getAiSettingsService(): AiSettingsService {
  aiSettingsService ??= new AiSettingsService(
    app.getPath("userData"),
    safeStorage,
    () => getAiCliStatusService().getStatus()
  );
  return aiSettingsService;
}

function getAiCliStatusService(): AiCliStatusService {
  aiCliStatusService ??= new AiCliStatusService(processRunner);
  return aiCliStatusService;
}

function getAiReasoningCapabilityService(): AiReasoningCapabilityService {
  aiReasoningCapabilityService ??= new AiReasoningCapabilityService(getAiSettingsService(), fetch, processRunner);
  return aiReasoningCapabilityService;
}

function getAppSettingsService(): AppSettingsService {
  appSettingsService ??= new AppSettingsService(app.getPath("userData"));
  return appSettingsService;
}

function remoteCheckLeaseDurationMs(settings: AppSettings): number {
  return (settings.gitBehaviors?.remoteCheckLeaseSeconds ?? DEFAULT_REMOTE_CHECK_LEASE_SECONDS) * 1_000;
}

function getRepositorySyncSettingsService(): RepositorySyncSettingsService {
  repositorySyncSettingsService ??= new RepositorySyncSettingsService(app.getPath("userData"));
  return repositorySyncSettingsService;
}

function getRepositoryAnalyticsSettingsService(): RepositoryAnalyticsSettingsService {
  repositoryAnalyticsSettingsService ??= new RepositoryAnalyticsSettingsService(app.getPath("userData"));
  return repositoryAnalyticsSettingsService;
}

function getRepositoryAnalyticsService(): RepositoryAnalyticsService {
  repositoryAnalyticsService ??= new RepositoryAnalyticsService(processRunner, {
    cacheDirectory: path.join(app.getPath("userData"), "analytics-cache"),
    appVersion: app.getVersion()
  });
  return repositoryAnalyticsService;
}

function getGitIdentityService(): GitIdentityService {
  gitIdentityService ??= new GitIdentityService(processRunner);
  return gitIdentityService;
}

function getCommitMessageService(): CommitMessageService {
  commitMessageService ??= new CommitMessageService(
    (repoPath) => vcsRouter.serviceForRepo(repoPath),
    getAiSettingsService(),
    fetch,
    processRunner,
    getAiReasoningCapabilityService()
  );
  return commitMessageService;
}

function getCommitPlanService(): CommitPlanService {
  commitPlanService ??= new CommitPlanService(
    (repoPath) => vcsRouter.serviceForRepo(repoPath),
    getAiSettingsService(),
    fetch,
    processRunner,
    getAiReasoningCapabilityService()
  );
  return commitPlanService;
}

function createCommitPlanFailure(repoPath: string, stderr: string): GenerateCommitPlanResult {
  return {
    repoPath,
    exitCode: -1,
    plan: null,
    stderr
  };
}

function getPrDescriptionService(): PrDescriptionService {
  prDescriptionService ??= new PrDescriptionService(
    gitService,
    getAiSettingsService(),
    fetch,
    processRunner,
    getAiReasoningCapabilityService()
  );
  return prDescriptionService;
}

function getGitHubService(): GitHubService {
  githubService ??= new GitHubService(gitService, getGitHubClient());
  return githubService;
}

function getGitHubClient(): GitHubClient {
  githubClient ??= new DefaultGitHubClient(fetch, processRunner, { appTokenProvider: getGitHubAuthService() });
  return githubClient;
}

function getGitHubAuthService(): GitHubAuthService {
  githubAuthService ??= new GitHubAuthService(app.getPath("userData"), safeStorage, fetch);
  return githubAuthService;
}

function getRepoRecentsService(): RepoRecentsService {
  repoRecentsService ??= new RepoRecentsService(app.getPath("userData"));
  return repoRecentsService;
}

function getRepoTrustService(): RepoTrustService {
  repoTrustService ??= new RepoTrustService(app.getPath("userData"));
  return repoTrustService;
}

function getRepoWatchService(): RepoWatchService {
  repoWatchService ??= new RepoWatchService({
    getWindows: () => BrowserWindow.getAllWindows(),
    isAppWriting: () => indexRefreshesRunning > 0
      || performance.now() - indexRefreshFinishedAt < APP_WRITE_SETTLE_MS
      || repositoryOperations.wroteWithin(APP_WRITE_SETTLE_MS)
  });
  return repoWatchService;
}

function getAppUpdateService(): AppUpdateService {
  appUpdateService ??= new AppUpdateService({
    getWindows: () => BrowserWindow.getAllWindows()
  });
  return appUpdateService;
}

function getWindowStateService(): WindowStateService {
  windowStateService ??= new WindowStateService(app.getPath("userData"));
  return windowStateService;
}
