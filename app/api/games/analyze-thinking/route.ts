import { NextRequest, NextResponse } from 'next/server';
import { getGame, getGamesJournal, getAnalysis, getSetting, saveAiReview, type AiReview } from '@/lib/db';
import { entryGameId } from '@/lib/journal-copies';
import { buildAnalysisPrompt } from '@/lib/analysis-prompt';
import type { PromptGrounding } from '@/lib/analysis-prompt';
import { describePosition, formatSanLine, historyFromPgn, lastMoveText, playedMovesBefore, uciLineToSan } from '@/lib/position-facts';
import { buildCorrectionPrompt, verifyAndClean } from '@/lib/line-verifier';
import { DEFAULT_AI_MODEL, effortToSend, isEffortLevel, isGatewayModel } from '@/lib/model-catalog';
import { getGatewayCatalog } from '@/lib/model-catalog-server';
import {
  callGatewayChat,
  gatewayCredential,
  isTimeout,
  logModelSpeed,
  timeoutResult,
  type ChatMessage,
  type ChatResult,
} from '@/lib/ai-gateway-server';
import { Chess } from 'chess.js';
import fs from 'fs';
import path from 'path';

// Five minutes: the most Vercel allows on any plan with Fluid compute (the
// default for projects created since April 2025). Reasoning models can think
// for well over a minute, and a response that needs a verification retry takes
// two model calls.
export const maxDuration = 300;

// Everything (journal read, model call(s), save) must finish inside maxDuration.
// If the platform kills the function mid-call the client gets a non-JSON error
// page, so we enforce our own deadline a few seconds earlier and always answer
// with clean JSON the client can act on. A call that runs out of time is not
// retried (see timeoutResult): the cure is a lower effort or a faster model.
// The client's own wait (REQUEST_TIMEOUT_MS in lib/thinking-analysis-client.ts)
// must stay longer than this.
const DEADLINE_MS = 290_000;
const MIN_CALL_BUDGET_MS = 5_000;   // never start a call with less than this
const MIN_RETRY_BUDGET_MS = 10_000; // skip the verification retry if less is left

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
function thinkingHeadroom(effort: string | null, gateway: boolean): number {
  const high = effort === 'high' || effort === 'xhigh' || effort === 'max';
  if (gateway) return high ? 32000 : 16000;
  if (effort === 'minimal' || effort === 'low') return 4000;
  if (high) return 12000;
  return THINKING_HEADROOM_TOKENS; // medium, or the model's default
}
function usesThinkingByDefault(model: string): boolean {
  return isGatewayModel(model) || /^claude-(opus-5|sonnet-5|fable-5|mythos-5)/.test(model);
}

const NO_GATEWAY_CREDENTIAL =
  'Models other than Claude run through Vercel AI Gateway, and this server has no gateway credential ' +
  '(set AI_GATEWAY_API_KEY, or run `vercel env pull` for local development)';

/**
 * One Messages API call. Returns the response text, or why it failed and
 * whether trying again could help (rate limit, overload, server error, timeout
 * or network problem — as opposed to e.g. a bad model name or API key).
 * Joins all text blocks rather than reading content[0], because thinking
 * models can return a thinking block first.
 */
async function callClaude(
  model: string,
  maxTokens: number,
  messages: ChatMessage[],
  entryId: string | number,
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
      console.error(`[AI-ANALYSIS] API error for entry ${entryId}: ${response.status}`);
      console.error(`[AI-ANALYSIS] Error details:`, errorText);
      console.error(`[AI-ANALYSIS] Request was for model: ${model}`);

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
    logModelSpeed(`entry ${entryId}`, model, {
      host: 'anthropic',
      ms: Date.now() - startedAt,
      tokens: data.usage?.output_tokens,
      thinking: data.usage?.output_tokens_details?.thinking_tokens,
    });
    const blocks: { type?: string; text?: unknown }[] = Array.isArray(data.content) ? data.content : [];
    const truncated = data.stop_reason === 'max_tokens';
    if (truncated) {
      console.warn(`[AI-ANALYSIS] Entry ${entryId}: response hit max_tokens and may be truncated`);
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
    console.error(`[AI-ANALYSIS] ${timedOut ? 'Timed out' : 'Request failed'} for entry ${entryId}:`, error);
    if (timedOut) return timeoutResult(timeoutMs);
    return {
      error: `Could not reach the AI service: ${error instanceof Error ? error.message : String(error)}`,
      retryable: true,
    };
  }
}

/** Stable, chronological order so an entryIndex means the same entry on every request. */
function byTimestampThenId(a: any, b: any): number {
  return String(a.timestamp ?? '').localeCompare(String(b.timestamp ?? '')) || (a.id ?? 0) - (b.id ?? 0);
}

/**
 * Convert a SAN move to its UCI form (e.g. "g4" → "g2g4") using the position
 * FEN that precedes the move. Returns null if the move is illegal or the FEN
 * is missing/invalid.
 */
function sanToUci(fen: string | null | undefined, san: string | null | undefined): string | null {
  if (!fen || !san) return null;
  try {
    const chess = new Chess(fen);
    const move = chess.move(san);
    return move ? move.from + move.to + (move.promotion ?? '') : null;
  } catch {
    return null;
  }
}

function logPromptToFile(entryId: string, prompt: string) {
  try {
    const logPath = path.join(process.cwd(), 'ai-prompt-debug.log');
    const separator = '='.repeat(60);
    const header = `\n${separator}\n[${new Date().toISOString()}] Entry: ${entryId}\n${separator}\n`;
    fs.appendFileSync(logPath, header + prompt + '\n', 'utf8');
    console.log(`[AI-ANALYSIS] Prompt logged to ai-prompt-debug.log`);
  } catch (err) {
    console.error('[AI-ANALYSIS] Failed to write prompt log:', err);
  }
}

/**
 * A game's journal entries in the order the analysis walks them: entryIndex is
 * a position in this list. Only this game's entries, without their pasted
 * images: the whole journal is tens of megabytes, almost all images. Questions
 * written after the game for blog readers are left out: there is no thinking
 * from the game in them to review.
 * The list is rebuilt on every request and Redis doesn't promise an order, so
 * it must be sorted the same way each time or entries get skipped or repeated.
 */
async function loadGameEntries(gameId: string | number) {
  const id = entryGameId({ gameId });
  const entries = await getGamesJournal([id]);
  return entries.filter(e => entryGameId(e) === id && !e.addedAfterGame).sort(byTimestampThenId);
}

// GET ?gameId=… → { total }: how many entries a run will go through, so the
// progress bar can say "Entry 1 of N" before the first (slow) one is done.
export async function GET(request: NextRequest) {
  const gameId = request.nextUrl.searchParams.get('gameId');
  if (!gameId) return NextResponse.json({ error: 'Missing gameId' }, { status: 400 });
  try {
    return NextResponse.json({ total: (await loadGameEntries(gameId)).length });
  } catch (error) {
    console.error('[AI-ANALYSIS] Could not count entries:', error);
    return NextResponse.json({ error: 'Failed to count entries' }, { status: 500 });
  }
}

export async function POST(request: NextRequest) {
  const startedAt = Date.now();
  const timeLeft = () => startedAt + DEADLINE_MS - Date.now();

  try {
    const body = await request.json();
    const { gameId, reanalyzeEngine, entryIndex = 0 } = body;

    if (!gameId) {
      return NextResponse.json({ error: 'Missing gameId' }, { status: 400 });
    }

    const [game, gameEntries, analysis, username, verbosity, model, effortSetting] = await Promise.all([
      getGame(gameId),
      loadGameEntries(gameId),
      getAnalysis(gameId),
      getSetting('chesscom_username'),
      getSetting('ai_analysis_verbosity'),
      getSetting('ai_model'),
      getSetting('ai_reasoning_effort'),
    ]);

    // Check if game exists
    if (!game) {
      return NextResponse.json({ error: 'Game not found' }, { status: 404 });
    }

    if (gameEntries.length === 0) {
      return NextResponse.json({ error: 'No journal entries found for this game' }, { status: 404 });
    }

    // Check if engine analysis exists
    const hasEngineAnalysis = !!analysis;
    if (!hasEngineAnalysis && !reanalyzeEngine) {
      return NextResponse.json({
        needsEngineAnalysis: true,
        message: 'Engine analysis required before AI analysis',
      });
    }

    // Run engine analysis if requested
    if (reanalyzeEngine && !hasEngineAnalysis) {
      // TODO: Trigger engine analysis
      // For now, return error asking user to run it separately
      return NextResponse.json(
        { error: 'Please run engine analysis first from the game page' },
        { status: 400 }
      );
    }

    // Get game info and user color
    const usernameLC = username?.toLowerCase() || '';
    const userColor: 'white' | 'black' =
      game && usernameLC && game.white.toLowerCase() === usernameLC ? 'white' : 'black';

    console.log(`[AI-ANALYSIS] User is playing ${userColor}`);

    const verbosityVal = verbosity || 'detailed';
    const modelVal = model || DEFAULT_AI_MODEL;

    console.log(`[AI-ANALYSIS] Using verbosity: ${verbosityVal}, model: ${modelVal}`);

    const loadedAt = Date.now();

    // Process the single entry at entryIndex
    const entry = gameEntries[entryIndex];

    // Skip entries without content (advance index without doing work), and an
    // index past the end (entries were deleted mid-run) — nothing left to do.
    if (!entry || !entry.content || !entry.content.trim()) {
      const completed = entryIndex + 1 >= gameEntries.length;
      return NextResponse.json({
        success: true,
        completed,
        nextEntryIndex: entryIndex + 1,
        entriesAnalyzed: entryIndex + 1,
        totalEntries: gameEntries.length,
        entryStatus: 'skipped',
      });
    }

    // Get position analysis if available
    let moveAnalysis = null;
    if (analysis?.moves) {
      let targetMoveNumber = entry.moveNumber;
      if (!targetMoveNumber && entry.fen) {
        const fenParts = entry.fen.split(' ');
        if (fenParts.length >= 6) {
          targetMoveNumber = parseInt(fenParts[5]);
        }
      }
      if (targetMoveNumber) {
        moveAnalysis = analysis.moves.find(
          (m: any) => m.moveNumber === targetMoveNumber && m.color === userColor
        );
        if (!moveAnalysis && entry.myMove) {
          // Fallback: match by notation instead of color to avoid returning the opponent's move
          console.log(`[AI-ANALYSIS] Could not find move ${targetMoveNumber} for ${userColor}, trying notation fallback with move "${entry.myMove}"`);
          moveAnalysis = analysis.moves.find(
            (m: any) => m.moveNumber === targetMoveNumber && m.move === entry.myMove
          );
        }
        // No blind color-agnostic fallback — better to have no engine data than the opponent's
      }
      if (moveAnalysis) {
        // evaluation (from DB) = eval AFTER the move, pawn units, White POV
        // centipawnLoss (from DB) = CP loss for the side that moved, in centipawns
        //
        // If the player played the engine's top move, override cpLoss to 0 —
        // small stored values are just floating-point noise from two independent
        // engine calls and should not mislead the AI.
        const uciPlayed = sanToUci(entry.fen, entry.myMove);
        const playedBestMove =
          !!uciPlayed && !!moveAnalysis.bestMove && uciPlayed === moveAnalysis.bestMove;

        const evalAfterPawns = moveAnalysis.evaluation;
        const effectiveCpLoss = playedBestMove ? 0 : (moveAnalysis.centipawnLoss ?? 0);

        // Reconstruct eval BEFORE the move (White POV, pawn units):
        //   White moved → evalBefore = evalAfter + cpLoss/100
        //   Black moved → evalBefore = evalAfter - cpLoss/100
        const evalBeforePawns =
          moveAnalysis.color === 'white'
            ? evalAfterPawns + effectiveCpLoss / 100
            : evalAfterPawns - effectiveCpLoss / 100;

        if (playedBestMove) {
          console.log(`[AI-ANALYSIS] Player played engine's top move (${entry.myMove} = ${uciPlayed}), zeroing CP loss`);
        }

        moveAnalysis = {
          ...moveAnalysis,
          centipawnLoss: effectiveCpLoss,
          evaluation_before: evalBeforePawns, // eval of position player is THINKING about
          evaluation_after: evalAfterPawns,   // eval after move is played (= stored .evaluation)
        };
      }
    }

    console.log(
      `[AI-ANALYSIS] Entry ${entry.id}: moveNumber=${entry.moveNumber}, fen=${entry.fen?.substring(0, 30)}..., moveAnalysis=${!!moveAnalysis}`
    );
    if (moveAnalysis && moveAnalysis.principalVariation) {
      console.log(
        `[AI-ANALYSIS] PV type: ${typeof moveAnalysis.principalVariation}, value:`,
        moveAnalysis.principalVariation
      );
    }

    // Build PGN of moves up to this point for context
    let pgnMoves = '';
    if (entry.moveNumber) {
      const currentMoveNum = entry.moveNumber;
      const movesBefore = [...gameEntries]
        .filter(e => e.moveNumber && e.moveNumber < currentMoveNum && e.myMove)
        .sort((a, b) => (a.moveNumber || 0) - (b.moveNumber || 0));
      const pgnParts: string[] = [];
      movesBefore.forEach(prevEntry => {
        const moveNum = prevEntry.moveNumber!;
        const move = prevEntry.myMove!;
        if (userColor === 'white') {
          pgnParts.push(`${moveNum}. ${move}`);
        } else {
          pgnParts.push(`${moveNum}... ${move}`);
        }
      });
      pgnMoves = pgnParts.join(' ');
    }

    // Prefer the real move history replayed from the game's PGN. The journal-derived
    // pgnMoves above only contains the player's own journaled moves (and nothing at
    // all for entries without a moveNumber), so it is the fallback.
    const historyText = historyFromPgn(game.pgn, entry.fen) ?? pgnMoves;
    // The moves that led here: named in the prompt as history, and recognised by
    // the line check if the model puts one in a marker anyway
    const played = playedMovesBefore(game.pgn, entry.fen);

    console.log(`[AI-ANALYSIS] PGN context: ${historyText.substring(0, 100)}...`);

    // Layer 1 — ground the model. Instead of making it decode the board from the
    // FEN, give it facts computed with chess.js, the engine line in SAN, and ask
    // it to put every concrete variation in a [[line: ...]] marker we can verify.
    // describePosition returns null for a missing/invalid FEN, in which case we
    // fall back to the plain prompt and skip verification.
    const positionFacts = describePosition(entry.fen);
    let grounding: PromptGrounding | undefined;
    if (positionFacts && entry.fen) {
      const bestMove = uciLineToSan(entry.fen, moveAnalysis?.bestMove);
      const mainLine = uciLineToSan(entry.fen, moveAnalysis?.principalVariation);
      grounding = {
        positionFacts,
        engineBestMoveSan: bestMove.complete ? bestMove.sans[0] : undefined,
        engineLineSan: mainLine.complete ? formatSanLine(entry.fen, mainLine.sans) : undefined,
        requestLineMarkers: true,
        lastMove: lastMoveText(played) ?? undefined,
      };
    }

    const prompt = buildAnalysisPrompt(
      entry.content,
      entry.myMove,
      entry.fen,
      moveAnalysis,
      verbosityVal,
      historyText,
      grounding
    );

    console.log(`\n========== AI ANALYSIS PROMPT - Entry ${entry.id} ==========`);
    console.log(prompt);
    console.log(`========== END PROMPT ==========\n`);

    if (process.env.LOG_AI_PROMPTS === '1') {
      logPromptToFile(String(entry.id), prompt);
    }

    const maxTokens =
      verbosityVal === 'brief'
        ? 300
        : verbosityVal === 'concise'
        ? 500
        : verbosityVal === 'detailed'
        ? 1200
        : verbosityVal === 'extensive'
        ? 2000
        : 500;

    // What happened to this entry, reported to the client so a failed move is
    // never silently passed over (it used to look identical to a success).
    let failure: { error: string; retryable: boolean } | null = null;
    let aiReview: AiReview | null = null;

    // Claude goes straight to Anthropic; any other vendor's model through AI Gateway.
    const gatewayKey = isGatewayModel(modelVal) ? gatewayCredential(request.headers) : null;

    // Reasoning effort: the chosen level, or the nearest one this model accepts;
    // null leaves the model at its default. Gateway models differ in the levels
    // they accept and the longest reply they give, so their entry in the (cached)
    // gateway list is looked up.
    const requestedEffort = isEffortLevel(effortSetting) ? effortSetting : null;
    const gatewayModels = gatewayKey ? (await getGatewayCatalog()).models : [];
    const effort = effortToSend(modelVal, requestedEffort, gatewayModels);
    const maxReply = gatewayModels.find(m => m.id === modelVal)?.maxOutputTokens ?? Infinity;
    if (requestedEffort) {
      console.log(`[AI-ANALYSIS] Effort: ${requestedEffort} requested, ${effort ?? "model's default"} sent`);
    }

    const ask = async (budget: number, messages: ChatMessage[], timeoutMs: number): Promise<ChatResult> => {
      if (!isGatewayModel(modelVal)) return callClaude(modelVal, budget, messages, entry.id, timeoutMs, effort);
      if (!gatewayKey) return { error: NO_GATEWAY_CREDENTIAL, retryable: false };
      return callGatewayChat({
        model: modelVal,
        maxTokens: budget,
        messages,
        credential: gatewayKey,
        timeoutMs,
        logLabel: `entry ${entry.id}`,
        effort,
      });
    };

    // Where the time goes, logged once per entry: model calls, counted together.
    let modelMs = 0;
    let modelCalls = 0;
    const timedAsk = async (budget: number, messages: ChatMessage[], timeoutMs: number) => {
      const callStarted = Date.now();
      try {
        return await ask(budget, messages, timeoutMs);
      } finally {
        modelMs += Date.now() - callStarted;
        modelCalls++;
      }
    };

    try {
      // Models known to think by default get headroom up front (thinking tokens
      // count against max_tokens).
      const headroom = thinkingHeadroom(effort, isGatewayModel(modelVal));
      let tokenBudget = Math.min(maxReply, maxTokens + (usesThinkingByDefault(modelVal) ? headroom : 0));

      let first = await timedAsk(tokenBudget, [{ role: 'user', content: prompt }], Math.max(MIN_CALL_BUDGET_MS, timeLeft()));

      // A reply cut off at the limit from a model we did not expect to need
      // headroom (a newer model that thinks by default): ask again, once, with
      // room to think. If that fails or there is no time, keep what we have.
      const headroomBudget = Math.min(maxReply, maxTokens + headroom);
      if ('text' in first && first.truncated && tokenBudget < headroomBudget && timeLeft() >= MIN_RETRY_BUDGET_MS) {
        console.warn(`[AI-ANALYSIS] Entry ${entry.id}: cut off at ${tokenBudget} tokens — retrying with ${headroomBudget}`);
        const bigger = await timedAsk(headroomBudget, [{ role: 'user', content: prompt }], timeLeft());
        if ('text' in bigger) {
          first = bigger;
          tokenBudget = headroomBudget;
        }
      }

      // Cut off with no answer at all: the model spent the whole budget thinking
      // (reasoning tokens count against it). Ask once more with twice the room,
      // if there is time and the model can write that much. An empty answer is
      // never saved as a review.
      const doubled = Math.min(maxReply, tokenBudget * 2);
      if ('text' in first && !first.text.trim() && first.truncated && doubled > tokenBudget && timeLeft() >= MIN_RETRY_BUDGET_MS) {
        console.warn(`[AI-ANALYSIS] Entry ${entry.id}: no answer within ${tokenBudget} tokens — retrying with ${doubled}`);
        first = await timedAsk(doubled, [{ role: 'user', content: prompt }], timeLeft());
        tokenBudget = doubled;
      }
      if ('text' in first && !first.text.trim()) {
        // (No full stop: the client's summary adds one after the error.)
        first = first.truncated
          ? {
              error:
                `The model spent its whole budget of ${tokenBudget} tokens thinking and gave no answer; ` +
                'try a lower reasoning effort or another model in Settings',
              retryable: false,
            }
          : { error: 'The model returned an empty answer', retryable: true };
      }

      if ('error' in first) {
        failure = first;
      } else {
        let aiResponse = first.text;

        // Layer 2 — verify. Replay every [[line: ...]] marker with chess.js. If any
        // line is illegal, show the model exactly what failed and let it rewrite
        // once; whatever is still illegal after that is replaced by a placeholder.
        if (grounding) {
          let verified = verifyAndClean(aiResponse, entry.fen, entry.myMove, played);
          console.log(
            `[AI-ANALYSIS] Entry ${entry.id}: checked ${verified.checks.length} line(s), ${verified.invalid.length} illegal`
          );

          // Only attempt the correction if there is time left to finish it and
          // still save; otherwise keep the first answer (placeholders and all).
          if (verified.invalid.length > 0 && timeLeft() >= MIN_RETRY_BUDGET_MS) {
            const retry = await timedAsk(
              tokenBudget,
              [
                { role: 'user', content: prompt },
                { role: 'assistant', content: aiResponse },
                { role: 'user', content: buildCorrectionPrompt(verified.invalid) },
              ],
              timeLeft()
            );

            // An empty correction, or one cut off when the first answer wasn't,
            // would replace a whole answer with less: keep the first instead.
            const usable = 'text' in retry && !!retry.text.trim() && (!retry.truncated || first.truncated);
            if ('text' in retry && !usable) {
              console.warn(`[AI-ANALYSIS] Entry ${entry.id}: correction was empty or cut off; keeping the first answer`);
            }
            if ('text' in retry && usable) {
              const retried = verifyAndClean(retry.text, entry.fen, entry.myMove, played);
              console.log(
                `[AI-ANALYSIS] Entry ${entry.id}: retry checked ${retried.checks.length} line(s), ${retried.invalid.length} illegal`
              );
              if (retried.invalid.length <= verified.invalid.length) verified = retried;
            }
          } else if (verified.invalid.length > 0) {
            console.warn(`[AI-ANALYSIS] Entry ${entry.id}: not enough time left for a correction retry`);
          }

          aiResponse = verified.text;
        }

        console.log(`[AI-ANALYSIS] Response for entry ${entry.id}:`);
        console.log(aiResponse);
        console.log('');

        aiReview = {
          content: aiResponse,
          timestamp: new Date().toISOString(),
          model: modelVal,
          engineEval: moveAnalysis?.evaluation,
          engineBestMove: moveAnalysis?.best_move,
        };

        console.log(`[AI-ANALYSIS] Analyzed entry ${entry.id}`);
      }
    } catch (error) {
      // Unexpected (a bug, not a flaky service) — retrying the same input won't help.
      console.error(`[AI-ANALYSIS] Error analyzing entry ${entry.id}:`, error);
      failure = { error: error instanceof Error ? error.message : String(error), retryable: false };
    }

    // Save the review alone: `entry` is the image-free copy, so saving it whole
    // would erase the entry's images. A failed entry is left as it was.
    const savingAt = Date.now();
    if (!failure && aiReview) {
      const saved = await saveAiReview({ id: entry.id, aiReview });
      if (!saved) failure = { error: 'The journal entry was deleted while it was being analysed', retryable: false };
    }
    const seconds = (ms: number) => `${(ms / 1000).toFixed(1)}s`;
    console.log(
      `[AI-ANALYSIS] Entry ${entry.id} timings: load ${seconds(loadedAt - startedAt)}, ` +
        `model ${seconds(modelMs)} (${modelCalls} call${modelCalls === 1 ? '' : 's'}), ` +
        `save ${seconds(Date.now() - savingAt)}, total ${seconds(Date.now() - startedAt)}`
    );

    const completed = entryIndex + 1 >= gameEntries.length;

    return NextResponse.json({
      success: true,
      completed,
      nextEntryIndex: entryIndex + 1,
      entriesAnalyzed: entryIndex + 1,
      totalEntries: gameEntries.length,
      entryStatus: failure ? 'failed' : 'analyzed',
      ...(failure ? { error: failure.error, retryable: failure.retryable } : {}),
    });
  } catch (error) {
    console.error('[AI-ANALYSIS] Error:', error);
    return NextResponse.json({ error: 'Failed to analyze thinking' }, { status: 500 });
  }
}

