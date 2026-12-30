import { NextRequest, NextResponse } from 'next/server';
import { getAllGamesJournal, getAnalysis, getGame, getGamesJournal, getSetting } from '@/lib/db';
import { computeStatistics } from '@/lib/analysis-utils';
import { anchorEntries, authorColor, gamePlies } from '@/lib/entry-anchors';
import { prepareGame, resolveReviewMove } from '@/lib/review-eval';
import { bestMovesToSan } from '@/lib/position-facts';
import { DEFAULT_AI_MODEL, effortToSend, isEffortLevel, isGatewayModel } from '@/lib/model-catalog';
import { getGatewayCatalog } from '@/lib/model-catalog-server';
import { callGatewayChat, gatewayCredential, type ChatResult } from '@/lib/ai-gateway-server';
import { NO_GATEWAY_CREDENTIAL, callClaude, thinkingHeadroom, usesThinkingByDefault } from '@/lib/ai-call-server';
import {
  buildSuggestionPrompt,
  hasMaterial,
  parseSuggestion,
  type CommentedMove,
  type EngineMiss,
  type PastSummary,
} from '@/lib/summary-suggest';

// As long as AI analysis may take: a thinking model reading a whole game and
// every earlier summary can take a minute or more.
export const maxDuration = 300;
const DEADLINE_MS = 290_000;

/** Room for the four reflections themselves; thinking models get headroom on top. */
const ANSWER_TOKENS = 2500;
/** The mistakes and blunders listed, the costliest first */
const MAX_MISSES = 8;

const label = (ply: number, san: string) => `${Math.floor(ply / 2) + 1}${ply % 2 === 0 ? '.' : '...'} ${san}`;

// POST /api/journal/post-game-summary/suggest  { gameId }  →  { suggestion, model }
//
// A draft of a game's post-game summary, for the author to edit before saving:
// what went well, the key mistakes, the lessons and next steps, drawn from what
// they wrote about the game (during it and after it), the AI's reviews, the
// engine's verdicts, and patterns shared with their earlier summaries. Uses the
// model and effort chosen for AI analysis. Saves nothing.
export async function POST(request: NextRequest) {
  const startedAt = Date.now();
  try {
    const body = await request.json().catch(() => null);
    const gameId = body?.gameId ? String(body.gameId) : '';
    if (!gameId) return NextResponse.json({ error: 'gameId required' }, { status: 400 });

    const [game, entries, analysis, allEntries, username, modelSetting, effortSetting] = await Promise.all([
      getGame(gameId),
      getGamesJournal([gameId]),
      getAnalysis(gameId),
      getAllGamesJournal(),
      getSetting('chesscom_username'),
      getSetting('ai_model'),
      getSetting('ai_reasoning_effort'),
    ]);
    if (!game) return NextResponse.json({ error: 'Game not found' }, { status: 404 });

    const color = authorColor(game, username);
    const plies = gamePlies(game.pgn) ?? [];

    // ── What I wrote about my moves, with the engine's verdict on each ───────
    const written = entries
      .filter(e => String(e.gameId) === gameId && e.entryType !== 'post_game_summary')
      .filter(e => e.content?.trim() || e.postReview?.content?.trim() || e.aiReview?.content?.trim())
      .sort((a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime());
    const anchors = anchorEntries(written, plies, color);
    const prepared = prepareGame(game.pgn, analysis);
    const moves: CommentedMove[] = written.map((entry, i) => {
      const ply = anchors[i];
      const engine = prepared ? resolveReviewMove(prepared, entry) : null;
      const verdict = engine?.moveQuality
        ? [
            engine.moveQuality,
            typeof engine.centipawnLoss === 'number' && engine.centipawnLoss > 0 ? `lost ${engine.centipawnLoss} centipawns` : null,
            engine.bestMove && engine.bestMove !== engine.played ? `the engine preferred ${engine.bestMove}` : null,
          ].filter(Boolean).join(', ')
        : null;
      return {
        move: ply !== null ? label(ply, plies[ply].san) : null,
        verdict,
        // A question written after the game for blog readers is not thinking from the game
        thinking: entry.addedAfterGame ? null : entry.content?.trim() || null,
        postReview: entry.postReview?.content?.trim() || null,
        aiReview: entry.aiReview?.content?.trim() || null,
      };
    });

    // ── The engine's worst verdicts on my moves, commented on or not ─────────
    const analysed: { moveNumber: number; color: string; move: string; bestMove?: string; centipawnLoss?: number; moveQuality?: string }[] =
      Array.isArray(analysis?.moves) ? analysis.moves : [];
    const best = bestMovesToSan(game.pgn, analysed);
    const misses: EngineMiss[] = analysed
      .map((m, i) => ({ m, best: best[i] }))
      .filter(({ m }) => m.color === color && (m.moveQuality === 'mistake' || m.moveQuality === 'blunder'))
      .sort((a, b) => (b.m.centipawnLoss ?? 0) - (a.m.centipawnLoss ?? 0))
      .slice(0, MAX_MISSES)
      .sort((a, b) => a.m.moveNumber - b.m.moveNumber)
      .map(({ m, best: bestSan }) => ({
        move: `${m.moveNumber}${m.color === 'white' ? '.' : '...'} ${m.move}`,
        quality: m.moveQuality ?? '',
        centipawnLoss: m.centipawnLoss ?? 0,
        bestMove: bestSan && bestSan !== m.move ? bestSan : null,
      }));

    // ── My summaries of other games, newest first ────────────────────────────
    const pastSummaries: PastSummary[] = allEntries
      .filter(e => e.entryType === 'post_game_summary' && String(e.gameId) !== gameId)
      .map(e => {
        const snapshot = (e as { gameSnapshot?: { date?: string; opponent?: string; result?: string } }).gameSnapshot;
        return {
          date: snapshot?.date || e.date || '',
          opponent: snapshot?.opponent ?? null,
          result: snapshot?.result ?? null,
          accuracy: e.postGameSummary?.statistics?.accuracy ?? null,
          reflections: e.postGameSummary?.reflections ?? {},
        };
      })
      .sort((a, b) => b.date.localeCompare(a.date));

    const material = {
      game: { color, opponent: game.opponent, result: game.result ?? null, date: game.date },
      statistics: analysis ? computeStatistics(analysis, username?.toLowerCase() || '') : null,
      moves,
      misses,
      pastSummaries,
    };
    if (!hasMaterial(material)) {
      return NextResponse.json(
        { error: 'There is nothing in this game to draw on yet: no comments, and no engine analysis' },
        { status: 400 },
      );
    }
    const prompt = buildSuggestionPrompt(material);

    // ── Ask the model chosen for AI analysis ─────────────────────────────────
    const model = modelSetting || DEFAULT_AI_MODEL;
    const gateway = isGatewayModel(model);
    const gatewayKey = gateway ? gatewayCredential(request.headers) : null;
    if (gateway && !gatewayKey) return NextResponse.json({ error: NO_GATEWAY_CREDENTIAL }, { status: 502 });
    const gatewayModels = gatewayKey ? (await getGatewayCatalog()).models : [];
    const effort = effortToSend(model, isEffortLevel(effortSetting) ? effortSetting : null, gatewayModels);
    const maxReply = gatewayModels.find(m => m.id === model)?.maxOutputTokens ?? Infinity;
    const timeLeft = () => startedAt + DEADLINE_MS - Date.now();

    const ask = (maxTokens: number): Promise<ChatResult> => {
      const messages = [{ role: 'user' as const, content: prompt }];
      const callLabel = `summary of game ${gameId}`;
      return gateway
        ? callGatewayChat({ model, maxTokens, messages, credential: gatewayKey!, timeoutMs: timeLeft(), logLabel: callLabel, effort })
        : callClaude(model, maxTokens, messages, callLabel, timeLeft(), effort);
    };

    let budget = Math.min(maxReply, ANSWER_TOKENS + (usesThinkingByDefault(model) ? thinkingHeadroom(effort, gateway) : 0));
    let result = await ask(budget);
    // Cut off before it answered: it spent the room thinking. Once more, with twice the room.
    if ('text' in result && result.truncated && !parseSuggestion(result.text) && Math.min(maxReply, budget * 2) > budget && timeLeft() > 10_000) {
      budget = Math.min(maxReply, budget * 2);
      result = await ask(budget);
    }

    if ('error' in result) return NextResponse.json({ error: result.error }, { status: 502 });
    const suggestion = parseSuggestion(result.text);
    if (!suggestion) {
      console.error(`[SUMMARY-SUGGEST] Game ${gameId}: no usable answer from ${model} (${result.text.length} chars${result.truncated ? ', cut off' : ''})`);
      return NextResponse.json(
        { error: result.truncated ? 'The model ran out of room before it answered. Try a lower effort.' : 'The model’s answer could not be read. Try again.' },
        { status: 502 },
      );
    }
    console.log(`[SUMMARY-SUGGEST] Game ${gameId}: ${moves.length} commented moves, ${misses.length} engine misses, ${pastSummaries.length} earlier summaries, ${model}, ${Math.round((Date.now() - startedAt) / 1000)}s`);
    return NextResponse.json({ suggestion, model });
  } catch (error) {
    console.error('Error suggesting a post-game summary:', error);
    return NextResponse.json({ error: 'Failed to suggest a summary' }, { status: 500 });
  }
}
