/**
 * A suggested post-game summary: what the model is told, and how its answer is
 * read. The author's comments on this game (written during it, after it, and
 * the AI's reviews), the engine's verdicts and statistics, and their summaries
 * of earlier games go in; a draft of each reflection comes out, for the author
 * to edit before saving. Pure, so it can be tested without a model.
 */

/** The reflections a suggestion drafts, as the summary form names them. */
export const SUGGESTED_FIELDS = ['whatWentWell', 'mistakes', 'lessonsLearned', 'nextSteps'] as const;
export type SuggestedField = (typeof SUGGESTED_FIELDS)[number];
export type SummarySuggestion = Record<SuggestedField, string>;

/** One of my moves that has something written about it. */
export interface CommentedMove {
  /** e.g. "23. Rxf7" or "17... Nd4"; null when the entry's move can't be told */
  move: string | null;
  /** The engine's verdict, e.g. "blunder, lost 2.3 pawns; the engine preferred Qd2" */
  verdict: string | null;
  /** What I wrote during the game */
  thinking: string | null;
  /** What I wrote reviewing the move after the game */
  postReview: string | null;
  /** The AI's review of my thinking */
  aiReview: string | null;
}

/** One of my moves the engine marked as a mistake or blunder. */
export interface EngineMiss {
  move: string;
  quality: string;
  centipawnLoss: number;
  bestMove: string | null;
}

export interface PastSummary {
  date: string;
  opponent: string | null;
  result: string | null;
  accuracy: number | null;
  /** The reflections as written, by heading */
  reflections: Partial<Record<SuggestedField | 'overall', string>>;
}

export interface SuggestionMaterial {
  game: {
    color: 'white' | 'black';
    opponent: string;
    result: string | null;
    date: string;
  };
  statistics: {
    accuracy: number | null;
    blunders: number;
    mistakes: number;
    inaccuracies: number;
    averageCentipawnLoss: number | null;
    totalMoves: number;
  } | null;
  moves: CommentedMove[];
  misses: EngineMiss[];
  /** Newest first */
  pastSummaries: PastSummary[];
}

/** How much of my earlier summaries goes in, newest first: all of them, today (about 50,000 characters). */
export const PAST_SUMMARIES_MAX_CHARS = 120_000;

const HEADINGS: Record<SuggestedField | 'overall', string> = {
  overall: 'Overall',
  whatWentWell: 'What went well',
  mistakes: 'Key mistakes',
  lessonsLearned: 'Lessons learned',
  nextSteps: 'Next steps',
};

/** Whether there is anything in this game to draw on. */
export function hasMaterial(material: SuggestionMaterial): boolean {
  return material.moves.some(m => m.thinking || m.postReview || m.aiReview) || material.misses.length > 0;
}

function section(title: string, body: string): string {
  return `<${title}>\n${body.trim()}\n</${title}>`;
}

function describeMove(m: CommentedMove): string {
  const lines = [`### ${m.move ?? 'Move not identified'}${m.verdict ? ` (engine: ${m.verdict})` : ''}`];
  if (m.thinking) lines.push(`My thinking during the game:\n${m.thinking.trim()}`);
  if (m.postReview) lines.push(`My review after the game:\n${m.postReview.trim()}`);
  if (m.aiReview) lines.push(`AI review of my thinking:\n${m.aiReview.trim()}`);
  return lines.join('\n\n');
}

function describePast(p: PastSummary): string {
  const head = [p.date, p.opponent && `vs ${p.opponent}`, p.result, p.accuracy !== null && `accuracy ${p.accuracy}%`]
    .filter(Boolean)
    .join(' · ');
  const body = (Object.keys(HEADINGS) as (keyof typeof HEADINGS)[])
    .filter(key => p.reflections[key]?.trim())
    .map(key => `${HEADINGS[key]}: ${p.reflections[key]!.trim()}`)
    .join('\n');
  return `### ${head}\n${body}`;
}

/** Earlier summaries that say something, newest first, up to the limit. */
export function pastSummariesToSend(past: readonly PastSummary[], maxChars = PAST_SUMMARIES_MAX_CHARS): PastSummary[] {
  const kept: PastSummary[] = [];
  let used = 0;
  for (const p of past) {
    if (!Object.values(p.reflections).some(text => text?.trim())) continue;
    const size = describePast(p).length;
    if (used + size > maxChars) break;
    kept.push(p);
    used += size;
  }
  return kept;
}

export function buildSuggestionPrompt(material: SuggestionMaterial): string {
  const { game, statistics, moves, misses } = material;
  const past = pastSummariesToSend(material.pastSummaries);

  const facts = [
    `I played ${game.color} against ${game.opponent} (${game.date}). Result: ${game.result ?? 'unknown'}.`,
    statistics &&
      `Engine statistics for my moves: accuracy ${statistics.accuracy ?? 'n/a'}%, ${statistics.blunders} blunders, ` +
      `${statistics.mistakes} mistakes, ${statistics.inaccuracies} inaccuracies over ${statistics.totalMoves} moves` +
      (statistics.averageCentipawnLoss !== null ? `, average loss ${statistics.averageCentipawnLoss} centipawns.` : '.'),
  ].filter(Boolean).join('\n');

  const parts = [
    `You are helping a correspondence chess player write the post-game summary of a game in their chess diary. ` +
      `Draft the four reflections below in their own voice (first person, "I"), for them to edit before saving.`,
    section('game', facts),
    section('commented_moves', moves.length > 0 ? moves.map(describeMove).join('\n\n') : 'None.'),
    section('engine_mistakes_and_blunders', misses.length > 0
      ? misses.map(m => `- ${m.move}: ${m.quality}, lost ${m.centipawnLoss} centipawns${m.bestMove ? `; the engine preferred ${m.bestMove}` : ''}`).join('\n')
      : 'None.'),
    section('my_earlier_summaries', past.length > 0
      ? `Newest first. Use these only to spot patterns that also show up in this game.\n\n${past.map(describePast).join('\n\n')}`
      : 'None yet.'),
    `How to write it:
- Work from what is written above, mainly my own reviews after the game and the AI reviews; my thinking during the game shows what I saw at the time. Use the engine's verdicts to judge what really worked and what didn't. Don't invent moves, plans or events that the material doesn't support, and refer to moves the way they are written above.
- Look for common themes across the moves rather than retelling them one by one: a habit that cost me more than once, a kind of position I handled well, a recurring gap in calculation or planning.
- Compare with my earlier summaries. Where this game repeats a pattern from them, good or bad, say so and name the earlier game by opponent and month (e.g. "as against opponent123 in October"). Only claim a pattern the earlier summaries actually show. If nothing repeats, don't force it.
- whatWentWell: what worked. mistakes: what didn't, with the moves that mattered most. lessonsLearned: the main learnings, including any pattern across games. nextSteps: one to three concrete things to practise or watch for.
- Each reflection: two to four short bullet lines, each starting with "- ". Plain text; no headings, no markdown other than the bullets.
- Answer with only a JSON object, with exactly these string keys: ${SUGGESTED_FIELDS.map(f => `"${f}"`).join(', ')}.`,
  ];
  return parts.join('\n\n');
}

/**
 * The reflections in a model's answer: the JSON object in it (fenced or not,
 * with anything around it ignored), each field a string. Null when there is no
 * object or none of the fields has text. A field given as a list of lines is
 * joined into bullets.
 */
export function parseSuggestion(text: string): SummarySuggestion | null {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end <= start) return null;
  let data: unknown;
  try {
    data = JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
  if (!data || typeof data !== 'object') return null;
  const record = data as Record<string, unknown>;
  const suggestion = {} as SummarySuggestion;
  for (const field of SUGGESTED_FIELDS) {
    const value = record[field];
    suggestion[field] = typeof value === 'string'
      ? value.trim()
      : Array.isArray(value)
      ? value.filter((v): v is string => typeof v === 'string' && !!v.trim()).map(v => (v.trim().startsWith('- ') ? v.trim() : `- ${v.trim()}`)).join('\n')
      : '';
  }
  return SUGGESTED_FIELDS.some(f => suggestion[f]) ? suggestion : null;
}
