import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { GitHubDeviceFlow, GitHubDeviceFlowPollResult } from "../shared/types";
import { GITHUB_APP_CLIENT_ID, GITHUB_APP_INSTALL_URL, GITHUB_APP_SLUG } from "../shared/githubApp";
import type { SecretStorage } from "./aiSettingsService";
import { GitHubAuthTimeoutError } from "./githubClient";
import { FileOperationQueue, writeJsonFile } from "./jsonSettingsFile";

export { GITHUB_APP_CLIENT_ID, GITHUB_APP_INSTALL_URL, GITHUB_APP_SLUG };

const DEVICE_CODE_URL = "https://github.com/login/device/code";
const ACCESS_TOKEN_URL = "https://github.com/login/oauth/access_token";
const REFRESH_WINDOW_MS = 5 * 60 * 1_000;
const MAX_PENDING_DEVICE_FLOWS_PER_OWNER = 8;
const REFRESH_WAIT_TIMEOUT_MS = 10_000;

interface StoredGitHubCredential {
  version: 1;
  encryptedAccessToken: string;
  accessTokenExpiresAt: string | null;
  encryptedRefreshToken?: string;
  refreshTokenExpiresAt?: string | null;
}

interface TokenResponse {
  access_token?: string;
  expires_in?: number;
  refresh_token?: string;
  refresh_token_expires_in?: number;
  error?: string;
  error_description?: string;
  interval?: number;
}

interface DeviceCodeResponse {
  device_code?: string;
  user_code?: string;
  verification_uri?: string;
  expires_in?: number;
  interval?: number;
  error?: string;
  error_description?: string;
}

interface PendingDeviceFlow {
  ownerId: number;
  deviceCode: string;
  expiresAt: number;
  intervalSeconds: number;
  cleanupTimer: NodeJS.Timeout;
}

export class GitHubAuthService {
  private readonly credentialPath: string;
  /** `undefined` until the file has been read, `null` when signed out. */
  private credential: StoredGitHubCredential | null | undefined;
  /** Advances when the user disconnects, so that work which began before cannot restore a credential. */
  private generation = 0;
  /** Writes and deletes of the credential file, so that the last request decides what is on disk. */
  private readonly fileOperations = new FileOperationQueue();
  private refreshInFlight: Promise<string | null> | undefined;
  private readonly pendingDeviceFlows = new Map<string, PendingDeviceFlow>();

  constructor(
    userDataPath: string,
    private readonly secretStorage: SecretStorage,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly now: () => number = Date.now
  ) {
    this.credentialPath = path.join(userDataPath, "github-auth.json");
  }

  async getToken(): Promise<string | null> {
    const credential = await this.readCredential();
    if (!credential) return null;
    const expiresAt = parseTimestamp(credential.accessTokenExpiresAt);
    if (expiresAt === null || expiresAt - this.now() > REFRESH_WINDOW_MS) {
      return this.decrypt(credential.encryptedAccessToken);
    }
    if (!this.refreshInFlight) {
      const refresh = this.refreshCredential(credential).finally(() => {
        if (this.refreshInFlight === refresh) this.refreshInFlight = undefined;
      });
      this.refreshInFlight = refresh;
    }
    return waitForRefresh(this.refreshInFlight);
  }

  async beginDeviceFlow(ownerId: number): Promise<GitHubDeviceFlow> {
    this.requireSecureStorage();
    const response = await this.postForm<DeviceCodeResponse>(DEVICE_CODE_URL, {
      client_id: GITHUB_APP_CLIENT_ID
    });
    const deviceCode = response.device_code?.trim();
    const userCode = response.user_code?.trim();
    const verificationUri = response.verification_uri?.trim();
    const expiresInSeconds = Number(response.expires_in);
    if (!deviceCode || !userCode || !verificationUri || !Number.isFinite(expiresInSeconds) || expiresInSeconds <= 0) {
      throw new Error(response.error_description?.trim() || "GitHub did not return a valid device authorization.");
    }
    const flowId = randomUUID();
    const expiresAt = this.now() + expiresInSeconds * 1_000;
    const intervalSeconds = Math.max(1, Number(response.interval) || 5);
    this.removeExpiredDeviceFlows();
    const cleanupTimer = setTimeout(() => this.deleteDeviceFlow(flowId), expiresInSeconds * 1_000);
    cleanupTimer.unref();
    this.pendingDeviceFlows.set(flowId, { ownerId, deviceCode, expiresAt, intervalSeconds, cleanupTimer });
    this.trimDeviceFlowsForOwner(ownerId);
    return {
      flowId,
      userCode,
      verificationUri,
      expiresAt: new Date(expiresAt).toISOString(),
      intervalSeconds
    };
  }

  async pollDeviceFlow(ownerId: number, flowId: string): Promise<GitHubDeviceFlowPollResult> {
    const now = this.now();
    const flow = this.pendingDeviceFlows.get(flowId);
    if (!flow || flow.ownerId !== ownerId) return invalidDeviceFlowResult();
    if (flow.expiresAt <= now) {
      this.deleteDeviceFlow(flowId);
      return expiredDeviceFlowResult();
    }
    const response = await this.postForm<TokenResponse>(ACCESS_TOKEN_URL, {
      client_id: GITHUB_APP_CLIENT_ID,
      device_code: flow.deviceCode,
      grant_type: "urn:ietf:params:oauth:grant-type:device_code"
    });
    if (this.pendingDeviceFlows.get(flowId) !== flow) return invalidDeviceFlowResult();
    if (flow.expiresAt <= this.now()) {
      this.deleteDeviceFlow(flowId);
      return expiredDeviceFlowResult();
    }
    if (response.error === "authorization_pending") {
      return { state: "pending", intervalSeconds: flow.intervalSeconds };
    }
    if (response.error === "slow_down") {
      flow.intervalSeconds = Math.max(flow.intervalSeconds + 5, Number(response.interval) || 0);
      return { state: "pending", intervalSeconds: flow.intervalSeconds };
    }
    if (response.error) {
      this.deleteDeviceFlow(flowId);
      const retryable = response.error === "expired_token" || response.error === "incorrect_device_code";
      return {
        state: "error",
        message: response.error_description?.trim() || formatOAuthError(response.error),
        retryable
      };
    }
    if (!response.access_token?.trim()) {
      this.deleteDeviceFlow(flowId);
      return { state: "error", message: "GitHub did not return an access token.", retryable: true };
    }
    const generation = this.generation;
    try {
      if (!await this.saveTokenResponse(response, () => generation === this.generation)) return invalidDeviceFlowResult();
      return {
        state: "connected",
        connection: {
          state: "authenticated",
          source: "githubApp",
          accountLogin: null,
          repositoryAccess: "unknown",
          message: "GitHub authorization completed.",
          failure: null
        }
      };
    } finally {
      this.deleteDeviceFlow(flowId);
    }
  }

  cancelDeviceFlowsForOwner(ownerId: number): void {
    for (const [flowId, flow] of this.pendingDeviceFlows) {
      if (flow.ownerId === ownerId) this.deleteDeviceFlow(flowId);
    }
  }

  async disconnect(): Promise<void> {
    for (const flowId of this.pendingDeviceFlows.keys()) this.deleteDeviceFlow(flowId);
    this.generation += 1;
    this.credential = null;
    this.refreshInFlight = undefined;
    // Waits for a write that is already running, which would otherwise create the file again.
    await this.fileOperations.run(async () => {
      try {
        await fs.unlink(this.credentialPath);
      } catch (error) {
        if (!isNodeError(error) || error.code !== "ENOENT") throw error;
      }
    });
  }

  private async refreshCredential(credential: StoredGitHubCredential): Promise<string | null> {
    const encryptedRefreshToken = credential.encryptedRefreshToken;
    const refreshExpiresAt = parseTimestamp(credential.refreshTokenExpiresAt ?? null);
    if (!encryptedRefreshToken || (refreshExpiresAt !== null && refreshExpiresAt <= this.now())) {
      return null;
    }
    const response = await this.postForm<TokenResponse>(ACCESS_TOKEN_URL, {
      client_id: GITHUB_APP_CLIENT_ID,
      grant_type: "refresh_token",
      refresh_token: this.decrypt(encryptedRefreshToken)
    });
    const accessToken = response.access_token?.trim();
    // The user may have signed out or connected another account while GitHub was answering, or while the answer is saved.
    const isCurrent = (): boolean => this.credential === credential;
    if (isCurrent()) {
      if (!accessToken) return null;
      if (await this.saveTokenResponse(response, isCurrent)) return accessToken;
    }
    return this.credential ? this.decrypt(this.credential.encryptedAccessToken) : null;
  }

  /** Returns false, and stores nothing, when `isCurrent` no longer holds. */
  private async saveTokenResponse(response: TokenResponse, isCurrent: () => boolean): Promise<boolean> {
    this.requireSecureStorage();
    const accessToken = response.access_token?.trim();
    if (!accessToken) throw new Error("GitHub did not return an access token.");
    const refreshToken = response.refresh_token?.trim();
    const credential: StoredGitHubCredential = {
      version: 1,
      encryptedAccessToken: this.secretStorage.encryptString(accessToken).toString("base64"),
      accessTokenExpiresAt: durationToTimestamp(this.now(), response.expires_in),
      ...(refreshToken ? {
        encryptedRefreshToken: this.secretStorage.encryptString(refreshToken).toString("base64"),
        refreshTokenExpiresAt: durationToTimestamp(this.now(), response.refresh_token_expires_in)
      } : {})
    };
    return this.fileOperations.run(async () => {
      if (!isCurrent()) return false;
      await writeJsonFile(this.credentialPath, credential, { mode: 0o600 });
      // A disconnect during the write has queued a delete of the file that was just written.
      if (!isCurrent()) return false;
      this.credential = credential;
      return true;
    });
  }

  private async readCredential(): Promise<StoredGitHubCredential | null> {
    if (this.credential !== undefined) return this.credential;
    let text: string | null;
    try {
      text = await fs.readFile(this.credentialPath, "utf8");
    } catch (error) {
      if (!isNodeError(error) || error.code !== "ENOENT") throw error;
      text = null;
    }
    // The user may have disconnected or connected an account while the file was read.
    if (this.credential !== undefined) return this.credential;
    const parsed = text === null ? null : JSON.parse(text) as Partial<StoredGitHubCredential>;
    this.credential = parsed?.version === 1 && typeof parsed.encryptedAccessToken === "string"
      ? parsed as StoredGitHubCredential
      : null;
    return this.credential;
  }

  private decrypt(value: string): string {
    this.requireSecureStorage();
    return this.secretStorage.decryptString(Buffer.from(value, "base64"));
  }

  private requireSecureStorage(): void {
    if (!this.secretStorage.isEncryptionAvailable()) {
      throw new Error("Secure GitHub credential storage is not available on this system.");
    }
  }

  private removeExpiredDeviceFlows(): void {
    const now = this.now();
    for (const [flowId, flow] of this.pendingDeviceFlows) {
      if (flow.expiresAt <= now) this.deleteDeviceFlow(flowId);
    }
  }

  private trimDeviceFlowsForOwner(ownerId: number): void {
    const flowIds = [...this.pendingDeviceFlows]
      .filter(([, flow]) => flow.ownerId === ownerId)
      .map(([flowId]) => flowId);
    for (const flowId of flowIds.slice(0, -MAX_PENDING_DEVICE_FLOWS_PER_OWNER)) {
      this.deleteDeviceFlow(flowId);
    }
  }

  private deleteDeviceFlow(flowId: string): void {
    const flow = this.pendingDeviceFlows.get(flowId);
    if (!flow) return;
    clearTimeout(flow.cleanupTimer);
    this.pendingDeviceFlows.delete(flowId);
  }

  private async postForm<T>(url: string, values: Record<string, string>): Promise<T> {
    const response = await this.fetchImpl(url, {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/x-www-form-urlencoded"
      },
      body: new URLSearchParams(values).toString()
    });
    const payload = await response.json() as T;
    if (!response.ok) throw new Error(`GitHub authentication failed with status ${response.status}.`);
    return payload;
  }
}

/**
 * Limits how long a caller waits, never the refresh itself. Refresh tokens are single use, so
 * aborting after GitHub has rotated one would sign the user out. A late result is still saved.
 */
async function waitForRefresh(refresh: Promise<string | null>): Promise<string | null> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new GitHubAuthTimeoutError()), REFRESH_WAIT_TIMEOUT_MS);
  });
  try {
    return await Promise.race([refresh, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

function durationToTimestamp(now: number, seconds: number | undefined): string | null {
  return Number.isFinite(seconds) ? new Date(now + Number(seconds) * 1_000).toISOString() : null;
}

function parseTimestamp(value: string | null): number | null {
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function formatOAuthError(error: string): string {
  if (error === "access_denied") return "GitHub connection was cancelled.";
  if (error === "expired_token") return "The GitHub connection code expired. Start again.";
  if (error === "device_flow_disabled") return "Device flow is not enabled for the Githead GitHub App.";
  return `GitHub connection failed: ${error.replaceAll("_", " ")}.`;
}

function invalidDeviceFlowResult(): GitHubDeviceFlowPollResult {
  return { state: "error", message: "The GitHub connection code is no longer active. Start again.", retryable: true };
}

function expiredDeviceFlowResult(): GitHubDeviceFlowPollResult {
  return { state: "error", message: "The GitHub connection code expired. Start again.", retryable: true };
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}
