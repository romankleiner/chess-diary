import { describe, it, expect } from 'vitest';
import {
  DEFAULT_SHARE_THRESHOLD,
  SHARE_THRESHOLD_SETTING,
  CRITERION_WEIGHTS,
  DENSITY_FULL_MOVES,
  LEARNINGS_FULL_COUNT,
  LIST_MIN_SCORE,
  STRONG_VERDICT_SCORE,
  buildCandidateMaterial,
  buildReasonsPrompt,
  countComments,
  countExcellentMoves,
  parseShareThreshold,
  parseReasons,
  scoreBloggability,
  templatedReason,
  type BlogCandidateMaterial,
} from '@/lib/blog-suggest';

// ── Helpers ────────────────────────────────────────────────────────────────

const material = (over: Partial<BlogCandidateMaterial> = {}): BlogCandidateMaterial => ({
  gameId: 'game-1',
  opponent: 'opponent_x',
  result: 'win',
  date: '2026-12-01',
  totalMoves: 40,
  commentedMoves: 12,
  reviewedMoves: 4,
  misses: 2,
  myAccuracy: 85,
  opponentAccuracy: 78,
  excellentMoves: 3,
  criticalExcellentMoves: 1,
  ...over,
});

// A game rich in everything: full points on every criterion
const richGame = scoreBloggability(
  material({
    totalMoves: 40,
    commentedMoves: 10, // 10 of 40 is 25%: full density
    reviewedMoves: LEARNINGS_FULL_COUNT,
    misses: 0,
    myAccuracy: 85,
    opponentAccuracy: 85,
    excellentMoves: 3,
    criticalExcellentMoves: 1, // 3 + 1 = 4: full strong moves
  }),
);

// ── scoreBloggability ───────────────────────────────────────────────────────

describe('scoreBloggability', () => {
  it('gives a rich game full points on every criterion', () => {
    expect(richGame.breakdown.density).toBeCloseTo(CRITERION_WEIGHTS.density);
    expect(richGame.breakdown.learnings).toBeCloseTo(CRITERION_WEIGHTS.learnings);
    expect(richGame.breakdown.fight).toBeCloseTo(CRITERION_WEIGHTS.fight);
    expect(richGame.breakdown.strongMoves).toBeCloseTo(CRITERION_WEIGHTS.strongMoves);
    expect(richGame.total).toBeCloseTo(100);
    expect(richGame.verdict).toBe('strong');
  });

  it('never exceeds 100, however rich the material', () => {
    const overRich = scoreBloggability(
      material({ commentedMoves: 60, reviewedMoves: 30, misses: 20, excellentMoves: 40, criticalExcellentMoves: 30 }),
    );
    expect(overRich.total).toBeLessThanOrEqual(100);
  });

  it('scores density against the larger of the full share and the minimum move count', () => {
    // A short game: 2 commented of 4 moves is 50% (over the 25% share), but
    // fewer than DENSITY_FULL_MOVES moves, so the bar is the move count
    const short = scoreBloggability(material({ totalMoves: 4, commentedMoves: 2 }));
    expect(short.breakdown.density).toBeCloseTo((2 / DENSITY_FULL_MOVES) * CRITERION_WEIGHTS.density);
  });

  it('gives a game with nothing written about it no density or learnings points', () => {
    const bare = scoreBloggability(material({ commentedMoves: 0, reviewedMoves: 0, misses: 0 }));
    expect(bare.breakdown.density).toBe(0);
    expect(bare.breakdown.learnings).toBe(0);
    expect(bare.total).toBeLessThan(STRONG_VERDICT_SCORE);
  });

  it('counts engine misses as learnings alongside reviewed moves', () => {
    const withMisses = scoreBloggability(material({ reviewedMoves: 0, misses: LEARNINGS_FULL_COUNT }));
    const without = scoreBloggability(material({ reviewedMoves: 0, misses: 0 }));
    expect(withMisses.breakdown.learnings).toBeCloseTo(CRITERION_WEIGHTS.learnings);
    expect(without.breakdown.learnings).toBe(0);
  });

  it('rewards a fight: an opponent who collapses earns few fight points', () => {
    const proper = scoreBloggability(material({ myAccuracy: 85, opponentAccuracy: 85 }));
    const collapse = scoreBloggability(material({ myAccuracy: 95, opponentAccuracy: 45 }));
    expect(proper.breakdown.fight).toBeGreaterThan(collapse.breakdown.fight);
  });

  it('gives no accuracy points without an analysis', () => {
    const unanalysed = scoreBloggability(material({ myAccuracy: null, opponentAccuracy: null }));
    // Only the length part of the fight can still be earned (40 moves: full)
    expect(unanalysed.breakdown.fight).toBeCloseTo(0.25 * CRITERION_WEIGHTS.fight);
  });

  it('gives a short game fewer fight points than the same game played long', () => {
    const short = scoreBloggability(
      material({ totalMoves: 12, myAccuracy: 90, opponentAccuracy: 90, commentedMoves: 8 }),
    );
    const long = scoreBloggability(
      material({ totalMoves: 40, myAccuracy: 90, opponentAccuracy: 90, commentedMoves: 8 }),
    );
    expect(short.breakdown.fight).toBeLessThan(CRITERION_WEIGHTS.fight);
    expect(short.breakdown.fight).toBeLessThan(long.breakdown.fight);
  });

  it('counts critical excellent moves double for strong moves', () => {
    const plain = scoreBloggability(material({ excellentMoves: 2, criticalExcellentMoves: 0 }));
    const critical = scoreBloggability(material({ excellentMoves: 2, criticalExcellentMoves: 1 }));
    expect(critical.breakdown.strongMoves).toBeGreaterThan(plain.breakdown.strongMoves);
  });

  it('verdicts: strong at or above the threshold, decent at or above the list minimum, weak below', () => {
    expect(richGame.verdict).toBe('strong');
    // A game earning exactly the density criterion: 35 points = decent, not
    // strong (20 moves, so no length points; no analysis, no excellent moves)
    const decent = scoreBloggability(
      material({ totalMoves: 20, commentedMoves: 10, reviewedMoves: 0, misses: 0, myAccuracy: null, opponentAccuracy: null, excellentMoves: 0, criticalExcellentMoves: 0 }),
    );
    expect(decent.total).toBeCloseTo(CRITERION_WEIGHTS.density);
    expect(decent.verdict).toBe('decent');
    const weak = scoreBloggability(material({ totalMoves: 20, commentedMoves: 0, reviewedMoves: 0, misses: 0, myAccuracy: null, opponentAccuracy: null, excellentMoves: 0, criticalExcellentMoves: 0 }));
    expect(weak.total).toBe(0);
    expect(weak.verdict).toBe('weak');
    expect(weak.total).toBeLessThan(LIST_MIN_SCORE);
  });
});

// ── countComments ──────────────────────────────────────────────────────────

describe('countComments', () => {
  it('counts distinct moves, not entries: two entries on one move count once', () => {
    const { commentedMoves } = countComments([
      { id: 1, entryType: 'thought', content: 'idea', fen: 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1' },
      { id: 2, entryType: 'move', content: 'still that position', fen: 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1' },
      { id: 3, entryType: 'thought', content: 'next move', fen: 'rnbqkbnr/pppp1ppp/8/4p3/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 2' },
    ]);
    expect(commentedMoves).toBe(2);
  });

  it('falls back to the recorded move when there is no FEN', () => {
    const { commentedMoves } = countComments([
      { id: 1, entryType: 'move', content: 'a', moveNumber: 5, myMove: 'Nf3' },
      { id: 2, entryType: 'move', content: 'b', moveNumber: 5, myMove: 'Nf3' },
      { id: 3, entryType: 'move', content: 'c', moveNumber: 6, myMove: 'Bc4' },
    ]);
    expect(commentedMoves).toBe(2);
  });

  it('counts reviews as commented, and separately as reviewed', () => {
    const { commentedMoves, reviewedMoves } = countComments([
      { id: 1, entryType: 'thought', content: 'during the game', fen: 'fen-a' },
      { id: 2, entryType: 'thought', content: '', postReview: { content: 'after the game' }, fen: 'fen-b' },
      { id: 3, entryType: 'thought', content: '', aiReview: { content: 'the AI on it' }, fen: 'fen-c' },
    ]);
    expect(commentedMoves).toBe(3);
    expect(reviewedMoves).toBe(2);
  });

  it('ignores empty entries and post-game summaries', () => {
    const { commentedMoves, reviewedMoves } = countComments([
      { id: 1, entryType: 'thought', content: '   ' },
      { id: 2, entryType: 'thought', content: '', postReview: { content: '  ' } },
      { id: 3, entryType: 'post_game_summary', content: 'the summary' },
    ]);
    expect(commentedMoves).toBe(0);
    expect(reviewedMoves).toBe(0);
  });

  it('counts a question written after the game as a commented move', () => {
    const { commentedMoves, reviewedMoves } = countComments([
      { id: 1, entryType: 'note', content: 'what did you play here?', addedAfterGame: true, fen: 'fen-a' },
    ]);
    expect(commentedMoves).toBe(1);
    expect(reviewedMoves).toBe(0);
  });
});

// ── countExcellentMoves ─────────────────────────────────────────────────────

describe('countExcellentMoves', () => {
  it('counts excellent moves from either side, and the ones played in close positions', () => {
    // Move 2 black is excellent while the game was level before it (eval after
    // move 1: +0.3); move 3 white is excellent but the game was already won
    // (+4.2 before it), so it isn't critical
    const { excellentMoves, criticalExcellentMoves } = countExcellentMoves([
      { moveNumber: 1, color: 'white', move: 'e4', evaluation: 0.3, moveQuality: 'book' },
      { moveNumber: 1, color: 'black', move: 'e5', evaluation: 0.2, moveQuality: 'good' },
      { moveNumber: 2, color: 'black', move: 'Nf6', evaluation: 0.0, moveQuality: 'excellent' },
      { moveNumber: 2, color: 'white', move: 'd4', evaluation: 4.2, moveQuality: 'good' },
      { moveNumber: 3, color: 'white', move: 'Qh5', evaluation: 8.0, moveQuality: 'excellent' },
    ]);
    expect(excellentMoves).toBe(2);
    expect(criticalExcellentMoves).toBe(1);
  });

  it('reads the older quality field too, and tolerates a missing array', () => {
    expect(countExcellentMoves([{ moveNumber: 1, color: 'white', evaluation: 0, quality: 'excellent' }]).excellentMoves).toBe(1);
    expect(countExcellentMoves(null)).toEqual({ excellentMoves: 0, criticalExcellentMoves: 0 });
    expect(countExcellentMoves('not an array')).toEqual({ excellentMoves: 0, criticalExcellentMoves: 0 });
  });

  it('sorts by move number and colour before walking the evaluations', () => {
    // Given out of order: the position before black's excellent move 2 is
    // white's move 2 (+0.1), not white's move 5 (+3.0)
    const { criticalExcellentMoves } = countExcellentMoves([
      { moveNumber: 5, color: 'white', evaluation: 3.0, moveQuality: 'good' },
      { moveNumber: 2, color: 'white', evaluation: 0.1, moveQuality: 'good' },
      { moveNumber: 2, color: 'black', evaluation: 0.0, moveQuality: 'excellent' },
    ]);
    expect(criticalExcellentMoves).toBe(1);
  });
});

// ── buildReasonsPrompt / parseReasons ────────────────────────────────────────

describe('buildReasonsPrompt', () => {
  it('lists each game with its facts and score, and asks for JSON', () => {
    const prompt = buildReasonsPrompt([{ material: material(), score: richGame }]);
    expect(prompt).toContain('game-1');
    expect(prompt).toContain('opponent_x');
    expect(prompt).toContain('JSON array');
  });
});

describe('parseReasons', () => {
  it('reads a plain JSON array of reasons', () => {
    expect(parseReasons('[{"gameId":"g1","reason":"A real fight."}]')).toEqual({ g1: 'A real fight.' });
  });

  it('reads the array out of a markdown code fence', () => {
    const text = 'Here you go:\n```json\n[{"gameId":"g1","reason":"Worth it."},{"gameId":"g2","reason":"Skip."}]\n```';
    expect(parseReasons(text)).toEqual({ g1: 'Worth it.', g2: 'Skip.' });
  });

  it('ignores unusable entries but keeps the rest', () => {
    const text = '[{"gameId":"g1","reason":"ok"},{"gameId":2,"reason":"nope"},{"gameId":"g3"}]';
    expect(parseReasons(text)).toEqual({ g1: 'ok' });
  });

  it('returns null when there is nothing to read', () => {
    expect(parseReasons('I could not do that.')).toBeNull();
    expect(parseReasons('[]')).toBeNull();
    expect(parseReasons('[{"gameId":"g1","reason":"   "}]')).toBeNull();
  });
});

// ── parseShareThreshold ─────────────────────────────────────────────────

describe('parseShareThreshold', () => {
  it('reads a number 0-100 as the minimum score to auto-share', () => {
    expect(parseShareThreshold('65')).toBe(65);
    expect(parseShareThreshold('0')).toBe(0);
    expect(parseShareThreshold('100')).toBe(100);
    expect(parseShareThreshold(' 42 ')).toBe(42);
  });

  it("is off for 'off' (and 'never'): nothing is ever auto-shared", () => {
    expect(parseShareThreshold('off')).toBeNull();
    expect(parseShareThreshold('Never')).toBeNull();
  });

  it('falls back to the strong-game default when unset or unreadable', () => {
    expect(parseShareThreshold(null)).toBe(DEFAULT_SHARE_THRESHOLD);
    expect(parseShareThreshold('')).toBe(DEFAULT_SHARE_THRESHOLD);
    expect(parseShareThreshold(undefined)).toBe(DEFAULT_SHARE_THRESHOLD);
    // Not silently off, and not out of range
    expect(parseShareThreshold('banana')).toBe(DEFAULT_SHARE_THRESHOLD);
    expect(parseShareThreshold('101')).toBe(DEFAULT_SHARE_THRESHOLD);
    expect(parseShareThreshold('-5')).toBe(DEFAULT_SHARE_THRESHOLD);
    expect(DEFAULT_SHARE_THRESHOLD).toBe(STRONG_VERDICT_SCORE);
    expect(SHARE_THRESHOLD_SETTING).toBe('blog_share_min_score');
    expect(DEFAULT_SHARE_THRESHOLD).toBe(90);
  });
});

// ── buildCandidateMaterial ──────────────────────────────────────────────────

describe('buildCandidateMaterial', () => {
  const game = {
    id: 'game-1',
    opponent: 'opponent_x',
    date: '2026-12-01',
    result: 'win',
    white: 'testuser',
    black: 'opponent_x',
    pgn: null,
  };
  const analysis = {
    whiteAccuracy: 88,
    blackAccuracy: 76,
    moves: [
      { moveNumber: 1, color: 'white', move: 'e4', evaluation: 0.3, moveQuality: 'book' },
      { moveNumber: 1, color: 'black', move: 'e5', evaluation: 0.2, moveQuality: 'good' },
      { moveNumber: 2, color: 'white', move: 'Nf3', evaluation: 0.1, centipawnLoss: 120, moveQuality: 'mistake' },
      { moveNumber: 2, color: 'black', move: 'Nc6', evaluation: 0.0, moveQuality: 'excellent' },
    ],
  };
  const entries = [
    { id: 1, entryType: 'thought', content: 'during', fen: 'fen-1' },
    { id: 2, entryType: 'thought', content: '', postReview: { content: 'after' }, fen: 'fen-2' },
    { id: 3, entryType: 'post_game_summary', content: 'the summary' },
  ];

  it('reads the sides by the author\'s colour, and the counts from the analysis', () => {
    const material = buildCandidateMaterial(game, entries, analysis, 'TestUser');
    expect(material.totalMoves).toBe(2);
    expect(material.commentedMoves).toBe(2);
    expect(material.reviewedMoves).toBe(1);
    expect(material.misses).toBe(1); // my one mistake
    expect(material.myAccuracy).toBe(88);
    expect(material.opponentAccuracy).toBe(76);
    expect(material.excellentMoves).toBe(1);
    expect(material.criticalExcellentMoves).toBe(1); // the game was close before it
  });

  it('falls back to the PGN for the game length when there is no analysis', () => {
    const material = buildCandidateMaterial(
      { ...game, pgn: '1. e4 e5 2. Nf3 Nc6 3. Bb5' },
      entries,
      null,
      'testuser',
    );
    expect(material.totalMoves).toBe(3);
    expect(material.myAccuracy).toBeNull();
    expect(material.opponentAccuracy).toBeNull();
  });
});

// ── templatedReason ─────────────────────────────────────────────────────────

describe('templatedReason', () => {
  it('leads with the verdict and states the facts it was built from', () => {
    const reason = templatedReason(material(), richGame);
    expect(reason).toContain('strong blog candidate');
    expect(reason).toContain('12 of 40 moves commented on');
    expect(reason).toContain('85% vs 78% accuracy');
  });

  it('says what is missing when there is nothing to work with', () => {
    const reason = templatedReason(
      material({ commentedMoves: 0, reviewedMoves: 0, misses: 0, myAccuracy: null, opponentAccuracy: null, excellentMoves: 0, criticalExcellentMoves: 0 }),
      scoreBloggability(material({ commentedMoves: 0, reviewedMoves: 0, misses: 0, myAccuracy: null, opponentAccuracy: null, excellentMoves: 0, criticalExcellentMoves: 0 })),
    );
    expect(reason).toContain('weak blog candidate');
    expect(reason).toContain('nothing written about it');
  });
});
