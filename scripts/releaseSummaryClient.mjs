export const OPENROUTER_CHAT_COMPLETIONS_URL = "https://openrouter.ai/api/v1/chat/completions";
export const FLEX_SERVICE_TIER = "flex";
export const DEFAULT_SERVICE_TIER = "default";
export const MAX_FLEX_RETRIES = 3;
export const MAX_FLEX_RETRY_WAIT_MS = 5 * 60 * 1000;
export const FLEX_RETRY_BACKOFF_MS = [5_000, 15_000, 45_000];

export class OpenRouterReleaseSummaryError extends Error {
  constructor(message, status) {
    super(message);
    this.name = "OpenRouterReleaseSummaryError";
    this.status = status;
  }
}

/**
 * A successful response without usable content. Carries the response
 * diagnostics so callers can log why the model produced nothing.
 */
export class EmptyReleaseSummaryError extends OpenRouterReleaseSummaryError {
  constructor(status, diagnostics) {
    super(`OpenRouter returned an empty release summary (${formatDiagnostics(diagnostics)}).`, status);
    this.name = "EmptyReleaseSummaryError";
    this.diagnostics = diagnostics;
  }
}

/**
 * Request a release summary with Flex first, then default-tier fallback when
 * Flex remains temporarily unavailable.
 */
export async function generateReleaseSummary({
  apiKey,
  payload,
  referer,
  title,
  fetchImpl = fetch,
  sleep = defaultSleep,
  log = console.log
}) {
  let waitedMs = 0;
  let fallbackMessage = "::warning::Flex release-summary capacity remained unavailable. Falling back to the default service tier.";

  for (let retry = 0; retry <= MAX_FLEX_RETRIES; retry += 1) {
    const result = await sendRequest({
      apiKey,
      payload,
      serviceTier: FLEX_SERVICE_TIER,
      referer,
      title,
      fetchImpl
    });

    if (result.ok) {
      return result.summary;
    }

    if (isUnavailableFlexRoute(result)) {
      fallbackMessage = "::warning::No compatible Flex endpoint was available. Falling back to the default service tier.";
      break;
    }

    if (!isTemporaryFlexFailure(result.status)) {
      throw createRequestError(result);
    }

    if (retry === MAX_FLEX_RETRIES) {
      break;
    }

    const delayMs = getFlexRetryDelay({
      retry,
      retryAfter: result.retryAfter,
      waitedMs
    });

    if (delayMs === null) {
      fallbackMessage = "::warning::Flex capacity retry would exceed the five-minute wait limit. Falling back to the default service tier.";
      break;
    }

    log(`Flex release-summary request failed with ${result.status}. Retrying in ${formatDelay(delayMs)}.`);
    await sleep(delayMs);
    waitedMs += delayMs;
  }

  log(fallbackMessage);
  const fallbackResult = await sendRequest({
    apiKey,
    payload,
    serviceTier: DEFAULT_SERVICE_TIER,
    referer,
    title,
    fetchImpl
  });

  if (!fallbackResult.ok) {
    throw createRequestError(fallbackResult);
  }

  return fallbackResult.summary;
}

async function sendRequest({ apiKey, payload, serviceTier, referer, title, fetchImpl }) {
  let response;

  try {
    response = await fetchImpl(OPENROUTER_CHAT_COMPLETIONS_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
        "HTTP-Referer": referer,
        "X-Title": title
      },
      body: JSON.stringify({
        ...payload,
        service_tier: serviceTier
      })
    });
  } catch (error) {
    throw new OpenRouterReleaseSummaryError(`OpenRouter request failed: ${getErrorMessage(error)}`);
  }

  const responseText = await response.text();

  if (!response.ok) {
    return {
      ok: false,
      status: response.status,
      responseText,
      retryAfter: response.headers.get("Retry-After")
    };
  }

  let parsed;

  try {
    parsed = JSON.parse(responseText);
  } catch (error) {
    throw new OpenRouterReleaseSummaryError(`OpenRouter returned invalid JSON: ${getErrorMessage(error)}`, response.status);
  }

  const choice = parsed.choices?.[0];
  const content = choice?.message?.content;
  const body = typeof content === "string" ? content.trim() : "";

  if (!body) {
    throw new EmptyReleaseSummaryError(response.status, getEmptyResponseDiagnostics(parsed, choice));
  }

  return {
    ok: true,
    summary: {
      body,
      serviceTier: parsed.service_tier ?? null
    }
  };
}

function getEmptyResponseDiagnostics(parsed, choice) {
  const refusal = choice?.message?.refusal;
  const error = choice?.error ?? parsed.error;

  return {
    finishReason: choice?.finish_reason ?? null,
    nativeFinishReason: choice?.native_finish_reason ?? null,
    refusal: typeof refusal === "string" && refusal.length > 0 ? refusal.slice(0, 500) : null,
    error: error ? JSON.stringify(error).slice(0, 500) : null,
    provider: parsed.provider ?? null,
    model: parsed.model ?? null,
    promptTokens: parsed.usage?.prompt_tokens ?? null,
    completionTokens: parsed.usage?.completion_tokens ?? null,
    reasoningTokens: parsed.usage?.completion_tokens_details?.reasoning_tokens ?? null
  };
}

function formatDiagnostics(diagnostics) {
  const entries = Object.entries(diagnostics).filter(([, value]) => value !== null);
  return entries.length > 0 ? entries.map(([key, value]) => `${key}=${value}`).join(", ") : "no diagnostics reported";
}

function getFlexRetryDelay({ retry, retryAfter, waitedMs }) {
  const retryAfterMs = parseRetryAfter(retryAfter);

  if (retryAfterMs !== null) {
    return waitedMs + retryAfterMs <= MAX_FLEX_RETRY_WAIT_MS ? retryAfterMs : null;
  }

  const backoffMs = FLEX_RETRY_BACKOFF_MS[retry];
  return waitedMs + backoffMs <= MAX_FLEX_RETRY_WAIT_MS ? backoffMs : null;
}

function parseRetryAfter(value) {
  if (!value) {
    return null;
  }

  const seconds = Number(value);
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : null;
}

function isTemporaryFlexFailure(status) {
  return status === 429 || status === 503;
}

function isUnavailableFlexRoute({ status, responseText }) {
  return status === 404 && responseText.includes("No endpoints found that can handle the requested parameters");
}

function createRequestError({ status, responseText }) {
  return new OpenRouterReleaseSummaryError(`OpenRouter request failed with ${status}: ${responseText}`, status);
}

function formatDelay(delayMs) {
  return `${Math.ceil(delayMs / 1000)} seconds`;
}

function getErrorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

function defaultSleep(delayMs) {
  return new Promise((resolve) => setTimeout(resolve, delayMs));
}
