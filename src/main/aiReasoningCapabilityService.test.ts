import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import type { AiApiKeyProvider } from "../shared/types";
import { AiReasoningCapabilityService } from "./aiReasoningCapabilityService";
import type { AiSettingsService } from "./aiSettingsService";
import type { ProcessRunner } from "./processRunner";

function createSettingsService(keys: Partial<Record<AiApiKeyProvider, string>> = {}): AiSettingsService {
  return {
    getApiKey: async (provider: AiApiKeyProvider) => keys[provider] ?? null
  } as AiSettingsService;
}

function createStalledJsonResponse(onBodyRead: () => void): Response {
  return new Response(new ReadableStream<Uint8Array>({
    pull: () => {
      onBodyRead();
      return new Promise<void>(() => undefined);
    }
  }), {
    status: 200,
    headers: { "Content-Type": "application/json" }
  });
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("AiReasoningCapabilityService", () => {
  it("shares OpenRouter metadata between reasoning and input limits and caches limits", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () => new Response(JSON.stringify({
      data: [{ id: "vendor/model", context_length: 128_000, top_provider: { context_length: 64_000 }, reasoning: { supported_efforts: ["low"] } }]
    })));
    const service = new AiReasoningCapabilityService(createSettingsService(), fetchImpl);
    const request = { provider: "openrouter", model: "vendor/model" } as const;
    await expect(service.getCapabilities(request)).resolves.toMatchObject({ supportedEfforts: ["low"] });
    await expect(service.getInputTokenLimit(request)).resolves.toBe(64_000);
    await expect(service.getInputTokenLimit(request)).resolves.toBe(64_000);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("reads Anthropic input limits and treats absent metadata as unknown", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () => new Response(JSON.stringify({ max_input_tokens: 200_000 })));
    const service = new AiReasoningCapabilityService(createSettingsService({ anthropic: "key" }), fetchImpl);
    await expect(service.getInputTokenLimit({ provider: "anthropic", model: "claude-example" })).resolves.toBe(200_000);
    await expect(service.getInputTokenLimit({ provider: "claude-code", model: "sonnet" })).resolves.toBeNull();
    await expect(service.getInputTokenLimit({ provider: "codex-cli", model: "custom-model" })).resolves.toBeNull();
    await expect(service.getInputTokenLimit({ provider: "openai", model: "custom-model" })).resolves.toBeNull();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("deduplicates input limit lookups and retries missing metadata after a short cache lifetime", async () => {
    let now = 0;
    const fetchImpl = vi.fn<typeof fetch>().mockRejectedValue(new Error("offline"));
    const service = new AiReasoningCapabilityService(createSettingsService(), fetchImpl, undefined, () => now);
    const request = { provider: "openrouter", model: "vendor/model" } as const;
    await expect(Promise.all([service.getInputTokenLimit(request), service.getInputTokenLimit(request)])).resolves.toEqual([null, null]);
    await expect(service.getInputTokenLimit(request)).resolves.toBeNull();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    now = 31_000;
    await expect(service.getInputTokenLimit(request)).resolves.toBeNull();
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("uses static capabilities for known CLI models", async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const service = new AiReasoningCapabilityService(createSettingsService(), fetchImpl);

    await expect(service.getCapabilities({ provider: "claude-code", model: "haiku" })).resolves.toEqual({
      status: "unsupported",
      supportedEfforts: []
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("reads and filters OpenRouter reasoning metadata", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({
      data: [{
        id: "vendor/reasoning-model",
        reasoning: { supported_efforts: ["minimal", "low", "high", "xhigh"] }
      }]
    })));
    const service = new AiReasoningCapabilityService(createSettingsService({ openrouter: "sk-or" }), fetchImpl);

    await expect(service.getCapabilities({
      provider: "openrouter",
      model: "vendor/reasoning-model"
    })).resolves.toEqual({
      status: "supported",
      supportedEfforts: ["minimal", "low", "high", "xhigh"]
    });
    expect(fetchImpl).toHaveBeenCalledWith("https://openrouter.ai/api/v1/models", expect.objectContaining({
      headers: { "Authorization": "Bearer sk-or" }
    }));
  });

  it("uses exact static capabilities without remote or CLI lookup", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockRejectedValue(new Error("offline"));
    const runner: ProcessRunner = { run: vi.fn() };
    const service = new AiReasoningCapabilityService(createSettingsService(), fetchImpl, runner);

    await expect(service.getCapabilities({
      provider: "openrouter",
      model: "openai/gpt-6-luna"
    })).resolves.toEqual({
      status: "supported",
      supportedEfforts: ["low", "medium", "high", "xhigh", "max"]
    });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(runner.run).not.toHaveBeenCalled();
  });

  it("reports OpenRouter models without reasoning metadata as unsupported", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({
      data: [{ id: "vendor/plain-model" }]
    })));
    const service = new AiReasoningCapabilityService(createSettingsService(), fetchImpl);

    await expect(service.getCapabilities({ provider: "openrouter", model: "vendor/plain-model" }))
      .resolves.toEqual({ status: "unsupported", supportedEfforts: [] });
  });

  it("reads Anthropic effort capabilities", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({
      capabilities: {
        effort: {
          supported: true,
          low: { supported: true },
          medium: { supported: false },
          high: { supported: true },
          max: { supported: true }
        }
      }
    })));
    const service = new AiReasoningCapabilityService(createSettingsService({ anthropic: "sk-ant" }), fetchImpl);

    await expect(service.getCapabilities({ provider: "anthropic", model: "claude-custom" })).resolves.toEqual({
      status: "supported",
      supportedEfforts: ["low", "high", "max"]
    });
  });

  it("reads model-specific efforts from Codex app-server", async () => {
    const runner: ProcessRunner = {
      run: vi.fn(async (_command, _args, options) => {
        const input = {
          write: (data: string | Buffer) => {
            const request = JSON.parse(data.toString()) as { id?: number; method?: string };
            if (request.method === "initialize") {
              options?.onOutput?.({ stream: "stdout", text: `${JSON.stringify({ id: 1, result: {} })}\n` });
            } else if (request.method === "model/list") {
              options?.onOutput?.({
                stream: "stdout",
                text: `${JSON.stringify({ id: 2, result: { data: [
                  { model: "gpt-live", supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "ultra" }] },
                  { model: "gpt-other", supportedReasoningEfforts: [{ reasoningEffort: "high" }] }
                ], nextCursor: null } })}\n`
              });
            }
            return true;
          },
          end: () => undefined
        };
        options?.onInputReady?.(input);
        await new Promise<void>((resolve) => options?.signal?.addEventListener("abort", () => resolve(), { once: true }));
        return { exitCode: -1, stdout: "", stderr: "" };
      })
    };
    const service = new AiReasoningCapabilityService(createSettingsService(), vi.fn<typeof fetch>(), runner);

    await expect(service.getCapabilities({ provider: "codex-cli", model: "gpt-live" })).resolves.toEqual({
      status: "supported",
      supportedEfforts: ["low", "ultra"]
    });
    await expect(service.getCapabilities({ provider: "codex-cli", model: "gpt-other" })).resolves.toEqual({
      status: "supported",
      supportedEfforts: ["high"]
    });
    expect(runner.run).toHaveBeenCalledTimes(1);
  });

  it("stops waiting for Codex as soon as it rejects the connection", async () => {
    vi.useFakeTimers();
    try {
      const runner: ProcessRunner = {
        run: vi.fn(async (_command, _args, options) => {
          options?.onInputReady?.({
            write: (data: string | Buffer) => {
              const request = JSON.parse(data.toString()) as { id?: number };
              options.onOutput?.({ stream: "stdout", text: `${JSON.stringify({ id: request.id, error: { code: -32600, message: "Unsupported client" } })}\n` });
              return true;
            },
            end: () => undefined
          });
          // Like the real process: it keeps running until it is stopped or times out.
          await new Promise<void>((resolve) => {
            setTimeout(resolve, options?.timeoutMs);
            options?.signal?.addEventListener("abort", () => resolve(), { once: true });
          });
          return { exitCode: -1, stdout: "", stderr: "" };
        })
      };
      const service = new AiReasoningCapabilityService(createSettingsService(), vi.fn<typeof fetch>(), runner);
      const settled = vi.fn();
      void service.getCapabilities({ provider: "codex-cli", model: "gpt-live" }).then(settled);

      await vi.advanceTimersByTimeAsync(0);
      expect(settled).toHaveBeenCalledWith({ status: "unknown", supportedEfforts: expect.any(Array) });
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not probe Claude CLI for a model with exact static capabilities", async () => {
    const runner: ProcessRunner = {
      run: vi.fn(async () => ({
        exitCode: 0,
        stdout: "--effort <level> Effort level (low, medium, high, xhigh)",
        stderr: ""
      }))
    };
    const service = new AiReasoningCapabilityService(createSettingsService(), vi.fn<typeof fetch>(), runner);

    await expect(service.getCapabilities({ provider: "claude-code", model: "opus" })).resolves.toEqual({
      status: "supported",
      supportedEfforts: ["low", "medium", "high", "xhigh", "max"]
    });
    expect(runner.run).not.toHaveBeenCalled();
  });

  it("deduplicates in-flight lookups and caches successful results", async () => {
    let now = 1_000;
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({
      data: [{ id: "vendor/cached", reasoning: { supported_efforts: ["low"] } }]
    })));
    const service = new AiReasoningCapabilityService(createSettingsService(), fetchImpl, undefined, () => now);
    const request = { provider: "openrouter" as const, model: "vendor/cached" };

    const [first, second] = await Promise.all([
      service.getCapabilities(request),
      service.getCapabilities(request)
    ]);
    expect(first).toEqual(second);
    await service.getCapabilities(request);
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    now += 16 * 60_000;
    await service.getCapabilities(request);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("lets one caller cancel without stopping a shared lookup", async () => {
    let releaseLookup!: (response: Response) => void;
    const lookupResponse = new Promise<Response>((resolve) => {
      releaseLookup = resolve;
    });
    let markLookupStarted!: () => void;
    const lookupStarted = new Promise<void>((resolve) => {
      markLookupStarted = resolve;
    });
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () => {
      markLookupStarted();
      return lookupResponse;
    });
    const service = new AiReasoningCapabilityService(createSettingsService(), fetchImpl);
    const request = { provider: "openrouter" as const, model: "vendor/cancellable" };
    const controller = new AbortController();
    const abortReason = new DOMException("Capability lookup cancelled.", "AbortError");
    let cancellation: unknown;

    const cancelledCaller = service.getCapabilities(request, controller.signal);
    void cancelledCaller.catch((error: unknown) => {
      cancellation = error;
    });
    await lookupStarted;
    const sharedCaller = service.getCapabilities(request);
    controller.abort(abortReason);
    await Promise.resolve();
    await Promise.resolve();
    const cancellationBeforeLookupFinished = cancellation;

    releaseLookup(new Response(JSON.stringify({
      data: [{ id: "vendor/cancellable", reasoning: { supported_efforts: ["high"] } }]
    })));

    await expect(sharedCaller).resolves.toEqual({ status: "supported", supportedEfforts: ["high"] });
    expect(cancellationBeforeLookupFinished).toBe(abortReason);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("briefly caches unknown results before trying the lookup again", async () => {
    let now = 1_000;
    const fetchImpl = vi.fn<typeof fetch>().mockRejectedValue(new Error("offline"));
    const service = new AiReasoningCapabilityService(createSettingsService(), fetchImpl, undefined, () => now);
    const request = { provider: "openrouter" as const, model: "vendor/custom" };

    await expect(service.getCapabilities(request)).resolves.toEqual({
      status: "unknown",
      supportedEfforts: []
    });
    await service.getCapabilities(request);
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    now += 31_000;
    await service.getCapabilities(request);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("times out a stalled JSON body and releases the in-flight lookup", async () => {
    vi.useFakeTimers();
    let markBodyRead!: () => void;
    let bodyRead = new Promise<void>((resolve) => {
      markBodyRead = resolve;
    });
    const receivedSignals: AbortSignal[] = [];
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async (_input, init) => {
      receivedSignals.push(init?.signal as AbortSignal);
      const markThisBodyRead = markBodyRead;
      return createStalledJsonResponse(markThisBodyRead);
    });
    const clearTimeout = vi.spyOn(globalThis, "clearTimeout");
    const service = new AiReasoningCapabilityService(createSettingsService(), fetchImpl);
    const request = { provider: "openrouter" as const, model: "vendor/stalled" };

    const first = service.getCapabilities(request);
    await bodyRead;
    const firstResult = expect(first).resolves.toEqual({
      status: "unknown",
      supportedEfforts: []
    });
    await vi.advanceTimersByTimeAsync(5_000);
    await firstResult;

    expect(receivedSignals[0]?.aborted).toBe(true);
    expect(receivedSignals[0]?.reason).toMatchObject({ name: "TimeoutError" });
    expect(clearTimeout).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);

    await vi.advanceTimersByTimeAsync(30_001);
    bodyRead = new Promise<void>((resolve) => {
      markBodyRead = resolve;
    });
    const second = service.getCapabilities(request);
    await bodyRead;
    const secondResult = expect(second).resolves.toEqual({
      status: "unknown",
      supportedEfforts: []
    });
    await vi.advanceTimersByTimeAsync(5_000);
    await secondResult;

    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(receivedSignals[1]?.aborted).toBe(true);
    expect(clearTimeout).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });
});
