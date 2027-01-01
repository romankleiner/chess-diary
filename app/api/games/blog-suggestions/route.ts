import { NextRequest, NextResponse } from 'next/server';
import {
  getGame,
  getGames,
  getGamesJournal,
  getAllGamesJournal,
  getAnalysis,
  getAnalyses,
  getSetting,
  listPublishedBlogs,
} from '@/lib/db';
import { currentUserId } from '@/lib/user-id';
import { DEFAULT_AI_MODEL, effortToSend, isEffortLevel, isGatewayModel } from '@/lib/model-catalog';
import { getGatewayCatalog } from '@/lib/model-catalog-server';
import { callGatewayChat, gatewayCredential, type ChatResult } from '@/lib/ai-gateway-server';
import { callClaude, thinkingHeadroom, usesThinkingByDefault } from '@/lib/ai-call-server';
import {
  buildCandidateMaterial,
  buildReasonsPrompt,
  parseReasons,
  parseShareThreshold,
  scoreBloggability,
  templatedReason,
  SHARE_THRESHOLD_SETTING,
  type BlogCandidateMaterial,
  type BlogScore,
} from '@/lib/blog-suggest';

// The games worth writing up as blog posts, and — for one game — whether it
// is. The score is deterministic, from what is stored; the model only writes
// the sentence that says why, and a templated sentence stands in when it
// can't. Saves nothing.

// One sentence per game is a small answer; thinking models get headroom on top.
const ANSWER_TOKENS = 1500;
const DEADLINE_MS = 45_000;

export const maxDuration = 60;

/**
 * The model's reasons, or null when it couldn't be asked or its answer couldn't
 * be read. One call, whichever vendor the chosen model runs on.
 */
async function modelReasons(
  prompt: string,
  request: NextRequest,
  modelSetting: string | null,
  effortSetting: string | null,
): Promise<{ reasons: Record<string, string> | null; model: string }> {
  const model = modelSetting || DEFAULT_AI_MODEL;
  const gateway = isGatewayModel(model);
  const gatewayKey = gateway ? gatewayCredential(request.headers) : null;
  if (gateway && !gatewayKey) return { reasons: null, model };
  const gatewayModels = gatewayKey ? (await getGatewayCatalog()).models : [];
  const effort = effortToSend(model, isEffortLevel(effortSetting) ? effortSetting : null, gatewayModels);
  const maxTokens = ANSWER_TOKENS + (usesThinkingByDefault(model) ? thinkingHeadroom(effort, gateway) : 0);
  const timeoutMs = Math.max(5_000, DEADLINE_MS);

  const result: ChatResult = gateway
    ? await callGatewayChat({
        model,
        maxTokens,
        messages: [{ role: 'user', content: prompt }],
        credential: gatewayKey!,
        timeoutMs,
        logLabel: 'blog suggestions',
        effort,
      })
    : await callClaude(model, maxTokens, [{ role: 'user', content: prompt }], 'blog suggestions', timeoutMs, effort);

  if ('error' in result) return { reasons: null, model };
  return { reasons: parseReasons(result.text), model };
}

/** The suggestion a game becomes in the response, with its reason. */
function withReason(
  material: BlogCandidateMaterial,
  score: BlogScore,
  reason: string,
  reasonSource: 'ai' | 'template',
) {
  return {
    gameId: material.gameId,
    opponent: material.opponent,
    result: material.result,
    date: material.date,
    score: Math.round(score.total),
    verdict: score.verdict,
    breakdown: {
      density: Math.round(score.breakdown.density),
      learnings: Math.round(score.breakdown.learnings),
      fight: Math.round(score.breakdown.fight),
      strongMoves: Math.round(score.breakdown.strongMoves),
    },
    reason,
    reasonSource,
  };
}

// GET /api/games/blog-suggestions
//
// Every finished, analysed game scored on comment density, learnings, the
// fight, and strong moves — the whole library, not a shortlist, because the
// Games page shows the score as an indicator on each game's card and prompts
// for the two actions the sharing bar implies: share a game at or above it that
// isn't shared, take down a shared one below it. The bar comes back with the
// scores (`shareThreshold`, null when it is off), and each suggestion says
// whether the game is shared (`shared`) or has a summary (`hasSummary`).
// Deterministic and model-free — the whole point of scoring every game — so it
// is fast and costs no quota; the templated reason rides along as the
// indicator's tooltip. The model's own sentence is the single-game POST, asked
// while a summary is written.
export async function GET() {
  try {
    const [games, entries, analyses, username, shareSetting, published, viewerId] = await Promise.all([
      getGames(),
      getAllGamesJournal(),
      getAnalyses(),
      getSetting('chesscom_username'),
      getSetting(SHARE_THRESHOLD_SETTING),
      listPublishedBlogs(),
      currentUserId(),
    ]);
    // The sharing bar (Settings → "Blog sharing bar", 90 by default): at or
    // above it a game is worth sharing, below it a shared one is worth taking
    // down; null means the bar is off and nothing is suggested
    const shareThreshold = parseShareThreshold(shareSetting);

    const byGame = new Map<string, unknown[]>();
    for (const entry of entries as { gameId?: unknown }[]) {
      const id = entry?.gameId != null ? String(entry.gameId) : null;
      if (!id) continue;
      if (!byGame.has(id)) byGame.set(id, []);
      byGame.get(id)!.push(entry);
    }
    // State the author already knows a game is in: shared to the blog, or
    // already carrying a summary. Neither excludes a game — it only tells the
    // Games page what to offer for it.
    const shared = new Set(published.filter(p => p.ownerId === viewerId).map(p => p.gameId));
    const summarized = new Set(
      (entries as { gameId?: unknown; entryType?: string }[])
        .filter(e => e?.entryType === 'post_game_summary' && e.gameId != null)
        .map(e => String(e.gameId)),
    );

    const suggestions = [];
    for (const game of Object.values(games ?? {})) {
      if (game?.result == null) continue; // still in progress
      const analysis = (analyses ?? {})[game.id];
      if (!analysis) continue; // nothing to judge the fight by
      const material = buildCandidateMaterial(game, byGame.get(String(game.id)) ?? [], analysis, username ?? '');
      const score = scoreBloggability(material);
      suggestions.push({
        ...withReason(material, score, templatedReason(material, score), 'template'),
        shared: shared.has(material.gameId),
        hasSummary: summarized.has(material.gameId),
      });
    }
    suggestions.sort((a, b) => b.score - a.score);
    console.log(`[BLOG-SUGGEST] ${suggestions.length} games scored, sharing bar ${shareThreshold === null ? 'off' : shareThreshold}`);
    return NextResponse.json({ suggestions, shareThreshold });
  } catch (error) {
    console.error('Error scoring games for the blog:', error);
    return NextResponse.json({ error: 'Failed to score games for the blog' }, { status: 500 });
  }
}

// POST /api/games/blog-suggestions  { gameId }  →  { assessment }
//
// The same judgement for one game, asked for while its post-game summary is
// being written: the score and breakdown, with the model's reason (or a
// templated one). No exclusions — the game is named, and its summary is
// typically being written for the first time. Saves nothing.
export async function POST(request: NextRequest) {
  try {
    const body = await request.json().catch(() => null);
    const gameId = body?.gameId ? String(body.gameId) : '';
    if (!gameId) return NextResponse.json({ error: 'gameId required' }, { status: 400 });

    const [game, entries, analysis, username, modelSetting, effortSetting] = await Promise.all([
      getGame(gameId),
      getGamesJournal([gameId]),
      getAnalysis(gameId),
      getSetting('chesscom_username'),
      getSetting('ai_model'),
      getSetting('ai_reasoning_effort'),
    ]);
    if (!game) return NextResponse.json({ error: 'Game not found' }, { status: 404 });

    const material = buildCandidateMaterial(game, entries, analysis, username ?? '');
    const score = scoreBloggability(material);
    const { reasons, model } = await modelReasons(
      buildReasonsPrompt([{ material, score }]),
      request,
      modelSetting,
      effortSetting,
    );
    const reason = reasons?.[material.gameId];
    const assessment = reason
      ? withReason(material, score, reason, 'ai')
      : withReason(material, score, templatedReason(material, score), 'template');
    console.log(
      `[BLOG-SUGGEST] Game ${gameId}: score ${Math.round(score.total)} (${score.verdict}), reason ${reason ? 'from ' + model : 'templated'}`,
    );
    return NextResponse.json({ assessment, ...(reason ? { model } : {}) });
  } catch (error) {
    console.error('Error assessing a game for the blog:', error);
    return NextResponse.json({ error: 'Failed to assess the game' }, { status: 500 });
  }
}
