import { describe, it, expect } from 'vitest';
import {
  MATE_PAWNS,
  formatPawns,
  formatPawnsFine,
  isMatePawns,
  parseStockfishOnlineEval,
  parseUciInfo,
  roundPawns,
  terminalEval,
} from '@/lib/position-eval';

const START_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
// White to move and checkmated (fool's mate).
const WHITE_MATED = 'rnb1kbnr/pppp1ppp/8/4p3/6Pq/5P2/PPPPP2P/RNBQKBNR w KQkq - 1 3';
// Black to move and checkmated (scholar's mate).
const BLACK_MATED = 'r1bqkb1r/pppp1Qpp/2n2n2/4p3/2B1P3/8/PPPP1PPP/RNB1K1NR b KQkq - 0 4';
const STALEMATE = '7k/5Q2/6K1/8/8/8/8/8 b - - 0 1';

// ─── terminal positions ───────────────────────────────────────────────────────

describe('terminalEval', () => {
  it('is null while the game goes on', () => {
    expect(terminalEval(START_FEN)).toBeNull();
  });

  it('is null for something that is not a position', () => {
    expect(terminalEval('not a fen')).toBeNull();
    expect(terminalEval('')).toBeNull();
  });

  it('scores a checkmated White as a loss for White', () => {
    expect(terminalEval(WHITE_MATED)).toEqual({ pawns: -MATE_PAWNS, mate: 0, depth: null });
  });

  it('scores a checkmated Black as a win for White', () => {
    expect(terminalEval(BLACK_MATED)).toEqual({ pawns: MATE_PAWNS, mate: 0, depth: null });
  });

  it('scores stalemate, bare kings and the fifty-move rule as dead level', () => {
    const level = { pawns: 0, mate: null, depth: null };
    expect(terminalEval(STALEMATE)).toEqual(level);
    expect(terminalEval('8/8/8/4k3/8/8/4K3/8 w - - 0 1')).toEqual(level);
    expect(terminalEval('4k3/8/8/8/8/8/8/R3K3 w - - 100 80')).toEqual(level);
  });
});

// ─── reading our own Stockfish ────────────────────────────────────────────────

describe('parseUciInfo', () => {
  // Real output, trimmed
  const LINE = 'info depth 18 seldepth 24 multipv 1 score cp 32 nodes 579020 nps 299544 hashfull 231 time 1933 pv f3e5 f6d7 h2h4';

  it('reads the depth, the score, the best move and the line', () => {
    expect(parseUciInfo(LINE, 'w')).toEqual({ pawns: 0.32, mate: null, depth: 18, bestMove: 'f3e5', pv: ['f3e5', 'f6d7', 'h2h4'] });
  });

  it('turns the side to move’s score into White’s', () => {
    expect(parseUciInfo(LINE, 'b')?.pawns).toBe(-0.32);
    expect(parseUciInfo(LINE.replace('cp 32', 'cp -150'), 'b')?.pawns).toBe(1.5);
    expect(parseUciInfo(LINE.replace('cp 32', 'cp 0'), 'b')?.pawns).toBe(0); // not -0
  });

  it('reads a forced mate, for either side, from White’s side', () => {
    const mate = (n: number) => `info depth 18 seldepth 2 multipv 1 score mate ${n} nodes 360 time 3 pv a1a8`;
    expect(parseUciInfo(mate(1), 'w')).toMatchObject({ pawns: 100, mate: 1 });
    expect(parseUciInfo(mate(3), 'b')).toMatchObject({ pawns: -100, mate: -3 });
    expect(parseUciInfo(mate(-2), 'b')).toMatchObject({ pawns: 100, mate: 2 });
  });

  it('passes over a bound, which a search cut short can end on', () => {
    expect(parseUciInfo(LINE.replace('cp 32', 'cp 39 upperbound'), 'w')).toBeNull();
    expect(parseUciInfo(LINE.replace('cp 32', 'cp 39 lowerbound'), 'w')).toBeNull();
  });

  it('keeps the evaluation inside ±100 pawns', () => {
    expect(parseUciInfo(LINE.replace('cp 32', 'cp 20000'), 'w')?.pawns).toBe(100);
  });

  it('is null for anything else the engine says', () => {
    for (const line of ['uciok', 'bestmove e2e4 ponder e7e5', 'info depth 12 currmove e2e4 currmovenumber 1', 'info string NNUE evaluation using nn-1c0.nnue', '']) {
      expect(parseUciInfo(line, 'w')).toBeNull();
    }
  });
});

// ─── reading stockfish.online ─────────────────────────────────────────────────

describe('parseStockfishOnlineEval', () => {
  // Real replies, from asking it at depth 12
  it('reads an ordinary evaluation, its best move and its line', () => {
    const reply = { success: true, evaluation: 1.08, mate: null, bestmove: 'bestmove d2d4 ponder c7c5', continuation: 'd2d4 c7c5 d4c5 e7e6' };
    expect(parseStockfishOnlineEval(reply)).toEqual({
      pawns: 1.08, mate: null, depth: null, bestMove: 'd2d4', pv: ['d2d4', 'c7c5', 'd4c5', 'e7e6'],
    });
  });

  it('scores from White’s side whoever is to move', () => {
    // Black to move and a queen up: negative, as for White to move
    const reply = { success: true, evaluation: -5.84, mate: null, bestmove: 'bestmove e8e7 ponder g1h1', continuation: 'e8e7 g1h1 d2b2' };
    expect(parseStockfishOnlineEval(reply)?.pawns).toBe(-5.84);
  });

  it('reads a forced mate for White (the count arrives as a string) as +100 pawns', () => {
    const reply = { success: true, evaluation: null, mate: '1', bestmove: 'bestmove a1a8', continuation: 'a1a8' };
    expect(parseStockfishOnlineEval(reply)).toMatchObject({ pawns: MATE_PAWNS, mate: 1, bestMove: 'a1a8', pv: ['a1a8'] });
  });

  it('reads a forced mate for Black as -100 pawns', () => {
    const reply = { success: true, evaluation: null, mate: -1, bestmove: 'bestmove a8a1', continuation: 'a8a1' };
    expect(parseStockfishOnlineEval(reply)).toMatchObject({ pawns: -MATE_PAWNS, mate: -1 });
  });

  it('turns down a finished game, whose mate: 0 says nothing of who won (terminalEval works those out)', () => {
    expect(parseStockfishOnlineEval({ success: true, evaluation: null, mate: 0, bestmove: 'bestmove (none)', continuation: null })).toBeNull();
  });

  it('rejects its failures, which arrive as HTTP 200', () => {
    expect(parseStockfishOnlineEval({ success: false, error: 'Depth must be less than 16' })).toBeNull();
  });

  it('rejects a reply with no usable evaluation, or that is not an object', () => {
    expect(parseStockfishOnlineEval({ success: true, evaluation: null, mate: null })).toBeNull();
    expect(parseStockfishOnlineEval({ success: true, evaluation: 'lots' })).toBeNull();
    expect(parseStockfishOnlineEval({ evaluation: 0.3 })).toBeNull();
    expect(parseStockfishOnlineEval(null)).toBeNull();
    expect(parseStockfishOnlineEval('0.3')).toBeNull();
  });

  it('copes without a best move or a line', () => {
    expect(parseStockfishOnlineEval({ success: true, evaluation: 0.2 })).toMatchObject({ pawns: 0.2, bestMove: '', pv: [] });
    expect(parseStockfishOnlineEval({ success: true, evaluation: 0.2, bestmove: 'bestmove (none)' })?.bestMove).toBe('');
  });

  it('keeps the evaluation inside ±100 pawns', () => {
    expect(parseStockfishOnlineEval({ success: true, evaluation: 4000 })?.pawns).toBe(100);
  });
});

// ─── showing an evaluation ────────────────────────────────────────────────────

describe('formatPawns', () => {
  it('formats ordinary evaluations to one decimal with a sign for White’s edge', () => {
    expect(formatPawns(0.3)).toBe('+0.3');
    expect(formatPawns(0)).toBe('0.0');
    expect(formatPawns(-1.25)).toBe('-1.3');
    expect(formatPawns(12)).toBe('+12.0');
  });

  it('names a forced mate and how far away it is', () => {
    expect(formatPawns(100, 3)).toBe('+M3');
    expect(formatPawns(-100, -2)).toBe('-M2');
  });

  it('says "Mate" when the length is not known, as in a stored analysis', () => {
    expect(formatPawns(100)).toBe('+Mate');
    expect(formatPawns(-100)).toBe('-Mate');
    expect(formatPawns(100, null)).toBe('+Mate');
  });

  it('says "Checkmate" for a position that is already mate', () => {
    expect(formatPawns(100, 0)).toBe('Checkmate');
    expect(formatPawns(-100, 0)).toBe('Checkmate');
  });

  it('does not mistake a big but ordinary advantage for mate', () => {
    expect(formatPawns(15)).toBe('+15.0');
    expect(formatPawns(89.9)).toBe('+89.9');
  });

  it('never prints a signed zero', () => {
    expect(formatPawns(-0.04)).toBe('0.0');
    expect(formatPawns(-0)).toBe('0.0');
    expect(formatPawns(0.04)).toBe('0.0');
  });
});

describe('formatPawnsFine', () => {
  it('shows two decimals, with a sign for White’s edge', () => {
    expect(formatPawnsFine(0.4)).toBe('+0.40');
    expect(formatPawnsFine(-1.255)).toBe('-1.25');
    expect(formatPawnsFine(0)).toBe('0.00');
    expect(formatPawnsFine(12.5)).toBe('+12.50');
  });

  it('reads a forced mate as Mate, not as 100.00, whatever size it was stored at', () => {
    expect(formatPawnsFine(100)).toBe('+Mate');
    expect(formatPawnsFine(-100)).toBe('-Mate');
    expect(formatPawnsFine(104)).toBe('+Mate');
    expect(formatPawnsFine(-1234)).toBe('-Mate');
    expect(formatPawnsFine(90)).toBe('+Mate');
  });

  it('does not mistake a big but ordinary advantage for mate', () => {
    expect(formatPawnsFine(89.5)).toBe('+89.50');
  });

  it('never prints a signed zero', () => {
    expect(formatPawnsFine(-0.004)).toBe('0.00');
    expect(formatPawnsFine(-0)).toBe('0.00');
    expect(formatPawnsFine(0.004)).toBe('0.00');
  });
});

describe('roundPawns', () => {
  it('rounds to the tenth that formatPawns prints, including awkward halves', () => {
    for (const v of [0.35, -0.35, 1.25, -1.25, 0.05, 2.45, -2.45, 0.149, 0.151]) {
      const printed = Number(formatPawns(v).replace('+', ''));
      expect(roundPawns(v)).toBe(printed);
    }
  });

  it('rounds half-way values away from zero, symmetrically for either colour', () => {
    expect(roundPawns(1.25)).toBe(1.3);
    expect(roundPawns(-1.25)).toBe(-1.3);
  });

  it('never returns negative zero', () => {
    expect(Object.is(roundPawns(-0.04), 0)).toBe(true);
    expect(Object.is(roundPawns(-0), 0)).toBe(true);
  });
});

describe('isMatePawns', () => {
  it('flags the mate sentinels and nothing smaller', () => {
    expect(isMatePawns(100)).toBe(true);
    expect(isMatePawns(-100)).toBe(true);
    expect(isMatePawns(90)).toBe(true);
    expect(isMatePawns(89)).toBe(false);
    expect(isMatePawns(0)).toBe(false);
  });
});
