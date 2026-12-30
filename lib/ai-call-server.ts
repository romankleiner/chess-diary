import { isGatewayModel } from '@/lib/model-catalog';
import { isTimeout, logModelSpeed, timeoutResult, type ChatMessage, type ChatResult } from '@/lib/ai-gateway-server';

/**
 * Calling a model: Claude straight through Anthropic's Messages API, and how
 * much room to give models that think before they answer. Used by the AI
 * analysis of a game's entries and by the suggested post-game summary.
 * Server only (reads ANTHROPIC_API_KEY).
 */

// Opus 5, Sonnet 5, Fable 5 and Mythos 5 think adaptively by default (Fable/Mythos can't
// turn it off) and thinking tokens count against max_tokens, so a small
// verbosity-based limit can be eaten entirely by thinking and leave a truncated
// or empty answer. Give those models headroom on top of the verbosity limit.
// So do nearly all current models from other vendors (Gemini, GPT, DeepSeek,
// Qwen…), so every model reached through AI Gateway gets the headroom too.
//
// The model list now updates itself, so a model released tomorrow may think by
// default without being named here. The Models API reports what a model
// supports, not whether it thinks unprompted, so instead of guessing we also
// react: if a reply is cut off at the token limit, it is asked again once with
// the same headroom (see the POST handler).
//
// The headroom follows the reasoning effort the model is actually sent (after
// mapping to the levels it accepts): more effort, more thinking. With no effort
// sent the model thinks at its own default, which gets the middle amount.
// It is only a ceiling: tokens are billed as used, not as allowed.
//
// Other vendors' models get much more. Claude thinks for one or two thousand
// tokens on a typical entry; DeepSeek seems to need several times that even at low
// effort (see the speed log, logModelSpeed), and a reply that runs out has to be thrown away and asked again,
// which costs more time and tokens than a higher ceiling ever does.
const THINKING_HEADROOM_TOKENS = 6000;
export function thinkingHeadroom(effort: string | null, gateway: boolean): number {
  const high = effort === 'high' || effort === 'xhigh' || effort === 'max';
  if (gateway) return high ? 32000 : 16000;
  if (effort === 'minimal' || effort === 'low') return 4000;
  if (high) return 12000;
  return THINKING_HEADROOM_TOKENS; // medium, or the model's default
}
export function usesThinkingByDefault(model: string): boolean {
  return isGatewayModel(model) || /^claude-(opus-5|sonnet-5|fable-5|mythos-5)/.test(model);
}

export const NO_GATEWAY_CREDENTIAL =
  'Models other than Claude run through Vercel AI Gateway, and this server has no gateway credential ' +
  '(set AI_GATEWAY_API_KEY, or run `vercel env pull` for local development)';

/**
 * One Messages API call. Returns the response text, or why it failed and
 * whether trying again could help (rate limit, overload, server error, timeout
 * or network problem — as opposed to e.g. a bad model name or API key).
 * Joins all text blocks rather than reading content[0], because thinking
 * models can return a thinking block first.
 */
export async function callClaude(
  model: string,
  maxTokens: number,
  messages: ChatMessage[],
  /** Names the call in the logs, e.g. "entry 1712345678" */
  label: string,
  timeoutMs: number,
  effort: string | null = null
): Promise<ChatResult> {
  const startedAt = Date.now();
  try {
    const response = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': process.env.ANTHROPIC_API_KEY || '',
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model,
        max_tokens: maxTokens,
        messages,
        // Only for models that accept it (effortToSend checks); older ones reject the field.
        ...(effort ? { output_config: { effort } } : {}),
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (!response.ok) {
      const errorText = await response.text();
      console.error(`[AI] API error for ${label}: ${response.status}`);
      console.error(`[AI] Error details:`, errorText);
      console.error(`[AI] Request was for model: ${model}`);

      let detail = '';
      try {
        detail = JSON.parse(errorText)?.error?.message ?? '';
      } catch {
        // not JSON — fall through with just the status
      }
      return {
        error: `AI service returned ${response.status}${detail ? `: ${detail}` : ''}`,
        retryable: response.status === 408 || response.status === 429 || response.status >= 500,
      };
    }

    const data = await response.json();
    logModelSpeed(label, model, {
      host: 'anthropic',
      ms: Date.now() - startedAt,
      tokens: data.usage?.output_tokens,
      thinking: data.usage?.output_tokens_details?.thinking_tokens,
    });
    const blocks: { type?: string; text?: unknown }[] = Array.isArray(data.content) ? data.content : [];
    const truncated = data.stop_reason === 'max_tokens';
    if (truncated) {
      console.warn(`[AI] ${label}: response hit max_tokens and may be truncated`);
    }
    return {
      text: blocks
        .map(block => block?.text)
        .filter((text): text is string => typeof text === 'string')
        .join(''),
      truncated,
    };
  } catch (error) {
    const timedOut = isTimeout(error);
    console.error(`[AI] ${timedOut ? 'Timed out' : 'Request failed'} for ${label}:`, error);
    if (timedOut) return timeoutResult(timeoutMs);
    return {
      error: `Could not reach the AI service: ${error instanceof Error ? error.message : String(error)}`,
      retryable: true,
    };
  }
}
