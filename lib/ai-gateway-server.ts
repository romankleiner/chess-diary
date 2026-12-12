/**
 * Calls to Vercel AI Gateway: one OpenAI-compatible endpoint for many vendors'
 * models (Google, OpenAI, DeepSeek, Qwen, …), billed to the Vercel account at
 * the vendors' list prices (no markup). Claude models don't come through here;
 * they are called directly with the Anthropic key.
 *
 * Credentials, first found wins:
 * 1. AI_GATEWAY_API_KEY: a key made in the Vercel dashboard (AI Gateway → API
 *    Keys). Works anywhere.
 * 2. The x-vercel-oidc-token request header: Vercel adds it to every request a
 *    deployed function receives, so production needs no key at all. It rotates,
 *    so it is read from each request rather than kept.
 * 3. VERCEL_OIDC_TOKEN: written to .env.local by `vercel env pull`, for local
 *    development. It expires after 12 hours; pull again to renew it.
 */

export const GATEWAY_BASE_URL = 'https://ai-gateway.vercel.sh/v1';
export const GATEWAY_MODELS_URL = `${GATEWAY_BASE_URL}/models`;
const CHAT_URL = `${GATEWAY_BASE_URL}/chat/completions`;

/** The credential to call the gateway with, or null if there is none. */
export function gatewayCredential(headers?: Pick<Headers, 'get'> | null): string | null {
  return (
    process.env.AI_GATEWAY_API_KEY ||
    headers?.get('x-vercel-oidc-token') ||
    process.env.VERCEL_OIDC_TOKEN ||
    null
  );
}

export type ChatMessage = { role: 'user' | 'assistant'; content: string };

/** `truncated` means the model stopped because it ran out of tokens, not because it was done. */
export type ChatResult = { text: string; truncated: boolean } | { error: string; retryable: boolean };

export interface GatewayChatRequest {
  model: string;
  maxTokens: number;
  messages: ChatMessage[];
  credential: string;
  timeoutMs: number;
  /** For log lines, e.g. "entry 42". */
  logLabel: string;
  /** Reasoning effort, one the model accepts (see effortToSend); omitted means the model's default. */
  effort?: string | null;
  fetchFn?: typeof fetch;
}

/**
 * What to do about an error the user can fix, added to the message. A 403 can
 * also mean the model isn't on the free tier, which the gateway explains
 * itself, so for a 403 the credential hint is only added when it gave no reason.
 */
function errorHint(status: number, detail: string): string {
  if (status === 402) return ' (add credit under AI Gateway in the Vercel dashboard)';
  if (status === 401 || (status === 403 && !detail)) {
    return ' (check AI_GATEWAY_API_KEY; locally, `vercel env pull` renews an expired token)';
  }
  return '';
}

/**
 * One chat completion through the gateway. Returns the answer text, or why it
 * failed and whether trying again could help (rate limit, overload, server
 * error, timeout or network problem, as opposed to e.g. no credit or a bad
 * credential).
 */
export async function callGatewayChat(request: GatewayChatRequest): Promise<ChatResult> {
  const { model, maxTokens, messages, credential, timeoutMs, logLabel, effort, fetchFn = fetch } = request;
  const startedAt = Date.now();
  try {
    const response = await fetchFn(CHAT_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${credential}`,
      },
      body: JSON.stringify({
        model,
        max_tokens: maxTokens,
        messages,
        ...(effort ? { reasoning: { effort } } : {}),
        // Several companies host the same model, some three times faster than
        // others. By default the gateway goes by uptime and how soon a reply
        // starts; a reasoning model's time is nearly all writing, so ask for the
        // host that writes fastest. (The others still stand in if it fails.)
        providerOptions: { gateway: { sort: 'tps' } },
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (!response.ok) {
      const errorText = await response.text();
      console.error(`[AI-ANALYSIS] AI Gateway error for ${logLabel}: ${response.status} (model ${model})`);
      console.error(`[AI-ANALYSIS] Error details:`, errorText);

      let detail = '';
      try {
        detail = JSON.parse(errorText)?.error?.message ?? '';
      } catch {
        // not JSON: fall through with just the status
      }
      return {
        error: `AI Gateway returned ${response.status}${detail ? `: ${detail}` : ''}${errorHint(response.status, detail)}`,
        retryable: response.status === 408 || response.status === 429 || response.status >= 500,
      };
    }

    const data = await response.json();
    const choice = Array.isArray(data?.choices) ? data.choices[0] : undefined;
    if (!choice) {
      console.error(`[AI-ANALYSIS] AI Gateway gave ${logLabel} no answer:`, JSON.stringify(data).slice(0, 500));
      return { error: 'AI Gateway returned no answer', retryable: true };
    }

    logModelSpeed(logLabel, model, {
      host: hostOf(data, choice),
      ms: Date.now() - startedAt,
      tokens: data.usage?.completion_tokens,
      thinking: data.usage?.completion_tokens_details?.reasoning_tokens,
    });

    // Usually a string; some providers send a list of parts.
    const content: unknown = choice.message?.content;
    const text =
      typeof content === 'string'
        ? content
        : Array.isArray(content)
          ? content.map(part => (typeof part?.text === 'string' ? part.text : '')).join('')
          : '';

    const truncated = choice.finish_reason === 'length';
    if (truncated) {
      console.warn(`[AI-ANALYSIS] ${logLabel}: response hit max_tokens and may be truncated`);
    }
    return { text, truncated };
  } catch (error) {
    const timedOut = isTimeout(error);
    console.error(`[AI-ANALYSIS] ${timedOut ? 'Timed out' : 'Request failed'} for ${logLabel}:`, error);
    if (timedOut) return timeoutResult(timeoutMs);
    return {
      error: `Could not reach AI Gateway: ${error instanceof Error ? error.message : String(error)}`,
      retryable: true,
    };
  }
}

/**
 * Which company's servers answered, from the gateway's routing details. Its docs
 * show them for the AI SDK but not where they sit in this API's replies, so the
 * likely places are all tried.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function hostOf(data: any, choice: any): string | undefined {
  for (const holder of [data, choice, choice?.message]) {
    const routing = (holder?.provider_metadata ?? holder?.providerMetadata)?.gateway?.routing;
    const host = routing?.finalProvider ?? routing?.resolvedProvider;
    if (typeof host === 'string') return host;
  }
  return undefined;
}

/**
 * One log line per model call saying where its time went: how much the model
 * wrote, how much of that was thinking, and how fast. A slow review is either a
 * lot of thinking or a slow host, and this tells which.
 */
export function logModelSpeed(
  logLabel: string,
  model: string,
  { host, ms, tokens, thinking }: { host?: string; ms: number; tokens?: number; thinking?: number },
): void {
  const seconds = ms / 1000;
  const wrote =
    typeof tokens === 'number'
      ? `${tokens} tokens (${thinking ?? 'unknown'} thinking), ${Math.round(tokens / Math.max(seconds, 0.001))} tokens/s`
      : 'tokens not reported';
  console.log(`[AI-ANALYSIS] ${logLabel} speed: ${model} on ${host ?? 'unknown host'}, ${seconds.toFixed(1)}s, ${wrote}`);
}

/** Whether a fetch failed because its AbortSignal.timeout ran out. */
export function isTimeout(error: unknown): boolean {
  return error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
}

/**
 * A model call that ran out of time. Not worth retrying: a model that needed
 * longer than the whole time allowed will almost certainly need it again, and
 * each try is billed. The cure is a lower effort or a faster model.
 */
export function timeoutResult(timeoutMs: number): ChatResult {
  return {
    // No full stop: the client's summary adds one after the error.
    error:
      `The AI request timed out after ${Math.round(timeoutMs / 1000)}s; ` +
      'try a lower reasoning effort or a faster model in Settings',
    retryable: false,
  };
}
