/**
 * Which games would make good blog posts. A game is scored on four things the
 * author asked for: a good density of commented moves, material for learnings
 * (reviews of their thinking and engine-flagged misses), a proper fight from
 * both sides (decent accuracy for both, a game long enough not to be a
 * blowout), and a few non-trivial strong moves from either side. The score
 * picks and orders the candidates; a model then turns each breakdown into a
 * sentence, and falls back to a templated one when it can't. Pure, so it can be
 * tested without a model, and browser-safe.
 */

import { authorColor, fenKey, gamePlies } from './entry-anchors';
import { summarizeAnalysis } from './analysis-utils';

// ─────────────────────────────────────────────────────────────────────────────
// The material one game is scored from. Everything is already stored: the
// journal (comments, reviews), the engine analysis (accuracy, move quality),
// and the game itself.
// ─────────────────────────────────────────────────────────────────────────────

export interface BlogCandidateMaterial {
  gameId: string;
  opponent: string;
  result: string | null;
  date: string;
  /** Full moves in the game (plies / 2) */
  totalMoves: number;
  /** Distinct moves something is written about (thinking during the game, a question for readers, any review) */
  commentedMoves: number;
  /** Of those, the moves with a post-game review or an AI review of the thinking: what learnings are drawn from */
  reviewedMoves: number;
  /** My moves the engine graded a mistake or a blunder */
  misses: number;
  /** My accuracy and the opponent's, in percent; null when there is no analysis */
  myAccuracy: number | null;
  opponentAccuracy: number | null;
  /** Moves the engine graded excellent, mine or the opponent's */
  excellentMoves: number;
  /** Of those, the ones played while the game was still close (the find mattered) */
  criticalExcellentMoves: number;
}

// ── Weights and shapes. Tunable: they only change how candidates are ranked. ──

/** How many points each criterion is worth; they add up to 100. */
export const CRITERION_WEIGHTS = {
  density: 35,
  learnings: 20,
  fight: 25,
  strongMoves: 20,
} as const;

/** The share of a game's moves commented on that earns full density points. */
export const DENSITY_FULL_SHARE = 0.25;
/** ...or this many commented moves, when the game is shorter than that share of it. */
export const DENSITY_FULL_MOVES = 8;
/** Reviewed moves plus engine misses that earn full learnings points. */
export const LEARNINGS_FULL_COUNT = 6;
/** Accuracy at or below this is no fight at all; fight points scale up to FIGHT_FULL_ACCURACY. */
export const FIGHT_MIN_ACCURACY = 55;
export const FIGHT_FULL_ACCURACY = 80;
/** Games at or below this many moves score no fight points for length; FIGHT_FULL_MOVES and above earn them all. */
export const FIGHT_MIN_MOVES = 20;
export const FIGHT_FULL_MOVES = 40;
/** Excellent moves (critical ones count double) that earn full strong-move points. */
export const STRONG_FULL_COUNT = 4;
/** A position within this many pawns of equal is still close, so a find there mattered. */
export const CLOSE_POSITION_PAWNS = 1.5;

/** Total score at or above which a game is worth sharing on the blog — the
 * sharing bar. It names the strongest verdict, drives auto-sharing when a
 * summary is saved, and draws the share / un-share suggestions on the Games
 * page, so all three say the same thing about a game. */
export const STRONG_VERDICT_SCORE = 90;
/** Below this, don't put the game forward. */
export const LIST_MIN_SCORE = 35;

// ─────────────────────────────────────────────────────────────────────────────
// The sharing bar. Saving a finished game's post-game summary shares its blog
// automatically, and the Games page suggests sharing (or taking down) games by
// the same score the suggestions are ranked with: one bar decides both, so they
// can't disagree.
// ─────────────────────────────────────────────────────────────────────────────

/** The settings key the bar is stored under. */
export const SHARE_THRESHOLD_SETTING = 'blog_share_min_score';
/** The bar when the setting is unset: only games at least this good share. */
export const DEFAULT_SHARE_THRESHOLD = STRONG_VERDICT_SCORE;

/**
 * The sharing bar from its stored setting. A number 0-100: a game scoring at
 * least this is worth sharing — its blog is shared automatically when its
 * summary is saved, and the Games page suggests sharing it — while a shared
 * game below it is suggested for taking down. 'off' (or 'never'): the bar is
 * off; nothing is shared automatically and nothing is suggested, the author
 * decides each game themselves. An unreadable value falls back to the default
 * rather than to off: not sharing a good game is recoverable, quietly sharing
 * a weak one isn't.
 */
export function parseShareThreshold(value: string | null | undefined): number | null {
  const text = (value ?? '').trim().toLowerCase();
  if (text === 'off' || text === 'never') return null;
  if (text === '') return DEFAULT_SHARE_THRESHOLD;
  const parsed = Number(text);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 100) return DEFAULT_SHARE_THRESHOLD;
  return parsed;
}

const clamp01 = (n: number) => Math.min(1, Math.max(0, n));

export interface BlogScoreBreakdown {
  density: number;
  learnings: number;
  fight: number;
  strongMoves: number;
}

export interface BlogScore {
  /** 0-100 */
  total: number;
  breakdown: BlogScoreBreakdown;
  verdict: 'strong' | 'decent' | 'weak';
}

/**
 * One game's bloggability. Every criterion is scored 0..1 and scaled by its
 * weight, so the parts of the breakdown read as points earned out of the
 * weight (density: 21.0 of 35) and the total is directly comparable between
 * games. No analysis (no accuracies) costs the fight points, which is right: a
 * game with nothing analysed can't be judged a proper fight.
 */
export function scoreBloggability(material: BlogCandidateMaterial): BlogScore {
  const { density, learnings, fight, strongMoves } = CRITERION_WEIGHTS;

  const densityPts =
    density *
    clamp01(material.commentedMoves / Math.max(DENSITY_FULL_MOVES, material.totalMoves * DENSITY_FULL_SHARE));

  const learningsPts =
    learnings * clamp01((material.reviewedMoves + material.misses) / LEARNINGS_FULL_COUNT);

  const accuracyScore = (a: number | null) =>
    a === null ? 0 : clamp01((a - FIGHT_MIN_ACCURACY) / (FIGHT_FULL_ACCURACY - FIGHT_MIN_ACCURACY));
  const lengthScore = clamp01(
    (material.totalMoves - FIGHT_MIN_MOVES) / (FIGHT_FULL_MOVES - FIGHT_MIN_MOVES),
  );
  const fightPts =
    fight *
    (0.45 * accuracyScore(material.opponentAccuracy) +
      0.3 * accuracyScore(material.myAccuracy) +
      0.25 * lengthScore);

  const strongPts =
    strongMoves *
    clamp01((material.excellentMoves + material.criticalExcellentMoves) / STRONG_FULL_COUNT);

  const total = densityPts + learningsPts + fightPts + strongPts;
  return {
    total,
    breakdown: { density: densityPts, learnings: learningsPts, fight: fightPts, strongMoves: strongPts },
    verdict: total >= STRONG_VERDICT_SCORE ? 'strong' : total >= LIST_MIN_SCORE ? 'decent' : 'weak',
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Counting the material from what is stored. The journal entries and the
// analysis moves are read as they are stored; nothing is derived here that a
// reader of the game page would disagree with.
// ─────────────────────────────────────────────────────────────────────────────

/** The parts of a journal entry the counting reads. */
interface CountableEntry {
  id?: number;
  gameId?: unknown;
  entryType?: string;
  content?: string | null;
  addedAfterGame?: boolean;
  fen?: string | null;
  moveNumber?: number | null;
  moveNotation?: string | null;
  myMove?: string | null;
  postReview?: { content?: unknown } | null;
  aiReview?: { content?: unknown } | null;
}

/** One entry per distinct move: entries on the same move (same position, or the same recorded move) count once. */
const moveKeyOf = (entry: CountableEntry): string =>
  entry.fen
    ? fenKey(entry.fen)
    : entry.moveNumber != null
      ? `${entry.moveNumber}|${entry.myMove ?? entry.moveNotation ?? ''}`
      : `#${entry.id ?? Math.random()}`;

/**
 * Commented and reviewed moves from a game's journal entries: which distinct
 * moves something is written about, and which of those have a review (the
 * author's own after the game, or the AI's) to draw learnings from. Summaries
 * and entries about other games don't count; a question written after the game
 * for blog readers does, as the move is still written about.
 */
export function countComments(
  entries: readonly CountableEntry[],
): { commentedMoves: number; reviewedMoves: number } {
  const commented = new Set<string>();
  const reviewed = new Set<string>();
  for (const entry of entries) {
    if (entry.entryType === 'post_game_summary') continue;
    const hasReview = (v: unknown) => typeof v === 'string' && v.trim().length > 0;
    const written =
      entry.content?.trim() || hasReview(entry.postReview?.content) || hasReview(entry.aiReview?.content);
    if (!written) continue;
    const key = moveKeyOf(entry);
    commented.add(key);
    if (hasReview(entry.postReview?.content) || hasReview(entry.aiReview?.content)) reviewed.add(key);
  }
  return { commentedMoves: commented.size, reviewedMoves: reviewed.size };
}

/** The parts of a stored analysis move the excellent-move counting reads. */
interface StoredAnalysisMove {
  moveNumber?: number;
  color?: string;
  evaluation?: number;
  moveQuality?: string;
  quality?: string;
}

/** The parts of a game record the material is built from. */
export interface BlogGameLike {
  id: string;
  opponent: string;
  date: string;
  result: string | null;
  white?: string | null;
  black?: string | null;
  pgn?: string | null;
}

/**
 * One game's material, from what is stored about it: its journal entries and
 * engine analysis, read the same way wherever a game is scored — the
 * suggestions list, the single-game assessment, and the auto-share decision
 * when a summary is saved — so they can't disagree. `entries` are the game's
 * journal entries (summaries are skipped when counted); a summary being saved
 * right now isn't among them yet, which is right: its reflections are what the
 * score predicts, not an input to it.
 */
export function buildCandidateMaterial(
  game: BlogGameLike,
  entries: readonly unknown[],
  analysis: unknown,
  username: string,
): BlogCandidateMaterial {
  const color = authorColor(game, username);
  const summary = summarizeAnalysis(analysis as never);
  const mySide = color === 'white' ? summary?.white : summary?.black;
  const theirSide = color === 'white' ? summary?.black : summary?.white;
  const analysisMoves = Array.isArray((analysis as { moves?: unknown })?.moves)
    ? (analysis as { moves: unknown[] }).moves.length
    : 0;
  const totalMoves = analysisMoves
    ? Math.ceil(analysisMoves / 2)
    : Math.ceil((gamePlies(game.pgn)?.length ?? 0) / 2) || 1;
  const { commentedMoves, reviewedMoves } = countComments(entries as never[]);
  const { excellentMoves, criticalExcellentMoves } = countExcellentMoves((analysis as { moves?: unknown })?.moves);
  return {
    gameId: game.id,
    opponent: game.opponent,
    result: game.result ?? null,
    date: game.date,
    totalMoves,
    commentedMoves: Math.min(commentedMoves, totalMoves),
    reviewedMoves: Math.min(reviewedMoves, commentedMoves),
    misses: mySide ? mySide.counts.mistake + mySide.counts.blunder : 0,
    myAccuracy: mySide?.accuracy ?? null,
    opponentAccuracy: theirSide?.accuracy ?? null,
    excellentMoves,
    criticalExcellentMoves,
  };
}

/**
 * Excellent moves from either side, and how many of them were played while the
 * game was still close. `moves` is the stored analysis array; the position
 * before a move is the evaluation after the move before it (the game starts
 * level), so a find counts as critical when the engine still had the game
 * within CLOSE_POSITION_PAWNS of equal beforehand. A move with no evaluation
 * stored can't be judged close, and doesn't count as critical.
 */
export function countExcellentMoves(moves: unknown): { excellentMoves: number; criticalExcellentMoves: number } {
  if (!Array.isArray(moves)) return { excellentMoves: 0, criticalExcellentMoves: 0 };
  const order = (m: StoredAnalysisMove) => ((m.moveNumber ?? 0) - 1) * 2 + (m.color === 'black' ? 1 : 0);
  const sorted = [...(moves as StoredAnalysisMove[])].sort((a, b) => order(a) - order(b));

  let excellentMoves = 0;
  let criticalExcellentMoves = 0;
  let evalBefore = 0; // white-POV, pawn units; the starting position is level
  for (const move of sorted) {
    const quality = move.moveQuality || move.quality || '';
    if (quality === 'excellent') {
      excellentMoves++;
      if (Math.abs(evalBefore) <= CLOSE_POSITION_PAWNS) criticalExcellentMoves++;
    }
    if (typeof move.evaluation === 'number' && Number.isFinite(move.evaluation)) evalBefore = move.evaluation;
  }
  return { excellentMoves, criticalExcellentMoves };
}

// ─────────────────────────────────────────────────────────────────────────────
// The model's part: what it is told, and how its answer is read. The score
// ranks the games; the model only says why, in one sentence each. If its
// answer can't be read, a templated reason stands in.
// ─────────────────────────────────────────────────────────────────────────────

/** What the model is told about one scored game. */
export interface ReasonRequest {
  material: BlogCandidateMaterial;
  score: BlogScore;
}

/**
 * The prompt for the reasons. One entry per game, each with its facts and its
 * score breakdown, and a request for one honest sentence per game: what makes
 * it worth reading about, or — for a weak candidate — that it isn't.
 */
export function buildReasonsPrompt(games: ReasonRequest[]): string {
  const lines = games.map(({ material, score }) => {
    const facts = [
      `opponent ${material.opponent}`,
      `result ${material.result ?? 'unknown'}`,
      `${material.totalMoves} moves`,
      `${material.commentedMoves} commented moves (${material.reviewedMoves} with reviews)`,
      material.myAccuracy !== null && material.opponentAccuracy !== null
        ? `accuracy ${material.myAccuracy}% vs ${material.opponentAccuracy}%`
        : 'no accuracy figures',
      `${material.misses} of my moves the engine called a mistake or blunder`,
      `${material.excellentMoves} excellent moves from either side (${material.criticalExcellentMoves} of them in close positions)`,
    ].join(', ');
    const parts = Object.entries(score.breakdown)
      .map(([key, value]) => `${key} ${value.toFixed(0)}/${CRITERION_WEIGHTS[key as keyof typeof CRITERION_WEIGHTS]}`)
      .join(', ');
    return `- ${material.gameId} (${facts}) — score ${score.total.toFixed(0)}/100 (${parts}), verdict ${score.verdict}`;
  });

  return [
    'The author of a chess diary picks games to write up as blog posts. Readers replay the moves and try to find them first, so a good post needs the author\'s thinking to follow, something to learn from, a real fight from both sides, and a few moves worth finding.',
    '',
    'Below are scored candidate games. For each, write ONE sentence (at most 25 words) on why it would — or would not — make a good blog post. Be specific (name the numbers), be honest about weak candidates, and don\'t just repeat the score.',
    '',
    ...lines,
    '',
    'Answer with only a JSON array, one object per game, in the same order:',
    '[{"gameId": "<the game id>", "reason": "<the sentence>"}]',
  ].join('\n');
}

/**
 * The model's reasons, as a map from game id to its sentence. Accepts the JSON
 * array whether or not it is wrapped in a markdown code fence, and ignores
 * entries that aren\'t usable. Returns null when there is nothing to read, so
 * the caller can fall back to templated reasons.
 */
export function parseReasons(text: string): Record<string, string> | null {
  const stripped = text.replace(/```(?:json)?/g, '');
  const start = stripped.indexOf('[');
  const end = stripped.lastIndexOf(']');
  if (start === -1 || end <= start) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripped.slice(start, end + 1));
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;
  const reasons: Record<string, string> = {};
  for (const item of parsed) {
    if (
      item &&
      typeof item === 'object' &&
      typeof (item as { gameId?: unknown }).gameId === 'string' &&
      typeof (item as { reason?: unknown }).reason === 'string' &&
      (item as { reason: string }).reason.trim()
    ) {
      reasons[(item as { gameId: string }).gameId] = (item as { reason: string }).reason.trim();
    }
  }
  return Object.keys(reasons).length > 0 ? reasons : null;
}

/**
 * The reason without a model: the facts that scored highest, in one line. Used
 * when the model can't be reached or its answer can't be read, so a suggestion
 * is never left without its why.
 */
export function templatedReason(material: BlogCandidateMaterial, score: BlogScore): string {
  const parts: string[] = [];
  if (material.commentedMoves > 0)
    parts.push(`${material.commentedMoves} of ${material.totalMoves} moves commented on`);
  if (material.reviewedMoves > 0 || material.misses > 0)
    parts.push(`${material.reviewedMoves} reviewed moves and ${material.misses} engine-flagged mistakes to learn from`);
  if (material.myAccuracy !== null && material.opponentAccuracy !== null)
    parts.push(`a real fight (${material.myAccuracy}% vs ${material.opponentAccuracy}% accuracy)`);
  if (material.excellentMoves > 0)
    parts.push(
      `${material.excellentMoves} excellent moves${material.criticalExcellentMoves > 0 ? `, ${material.criticalExcellentMoves} in close positions` : ''}`,
    );
  if (parts.length === 0) parts.push('nothing written about it and no analysis to judge it by');
  const lead =
    score.verdict === 'strong' ? 'A strong blog candidate' : score.verdict === 'decent' ? 'A reasonable blog candidate' : 'A weak blog candidate';
  return `${lead}: ${parts.join('; ')}.`;
}
