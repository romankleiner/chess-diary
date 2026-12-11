/**
 * Engine evaluations of a single position — pure logic, safe for the browser
 * and the server. (Fetching them from the engine API lives in
 * lib/position-eval-server.ts.)
 *
 * Two engines are read here: our own Stockfish (lib/own-stockfish.ts), in UCI,
 * and stockfish.online, whose replies:
 *   - `evaluation` is in pawns from WHITE's point of view, whoever is to move.
 *   - A forced mate comes back as `evaluation: null` with a signed `mate` count
 *     (negative = Black mates), a number or a string; `mate: 0` is a finished
 *     game, checkmate or stalemate alike.
 *   - `bestmove` reads "bestmove e2e4 ponder e7e5", and `continuation` is the
 *     line as one string of moves.
 *   - It refuses a depth of 16 or more.
 *
 * Neither says who won a finished game, so those are worked out here (terminalEval).
 */
import { Chess } from 'chess.js';

export interface PositionEval {
  /** Pawns, from White's point of view; ±MATE_PAWNS when mate is forced. */
  pawns: number;
  /**
   * Moves to a forced mate, signed from White's point of view (negative = Black
   * mates). 0 = the position is already checkmate. null = no forced mate known.
   */
  mate: number | null;
  /** Search depth the engine used, when known. */
  depth: number | null;
}

export const MATE_PAWNS = 100;
/** Anything at or beyond this is a forced mate, not a material/positional edge. */
export const MATE_THRESHOLD_PAWNS = 90;

export const isMatePawns = (pawns: number): boolean => Math.abs(pawns) >= MATE_THRESHOLD_PAWNS;

/**
 * The evaluation of a position there is nothing left to search in, because the
 * game is over: checkmate (won for the side that just moved) or a draw
 * (stalemate, insufficient material, fifty-move rule). null if play continues,
 * or if `fen` is not a valid position.
 */
export function terminalEval(fen: string): PositionEval | null {
  let chess: Chess;
  try {
    chess = new Chess(fen);
  } catch {
    return null;
  }
  if (chess.isCheckmate()) {
    const whiteIsMated = chess.turn() === 'w';
    return { pawns: whiteIsMated ? -MATE_PAWNS : MATE_PAWNS, mate: 0, depth: null };
  }
  if (chess.isDraw()) return { pawns: 0, mate: null, depth: null };
  return null;
}

/** An evaluation with the move the engine would play and the line it expects, in UCI. */
export interface PositionEvalWithLine extends PositionEval {
  /** '' when the engine named none */
  bestMove: string;
  pv: string[];
}

/** A move count, as stockfish.online writes it: a number or a string. null if absent or unreadable. */
function readMateCount(raw: unknown): number | null {
  if (raw === null || raw === undefined || raw === '') return null;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Read a stockfish.online response body. Returns null for anything that is not
 * a usable evaluation: its failures (`success: false`, which arrive as HTTP 200),
 * and a finished game (`mate: 0`), which says nothing of who won -- terminalEval
 * works those out instead. It doesn't say how deep it searched (depth is null).
 */
export function parseStockfishOnlineEval(body: unknown): PositionEvalWithLine | null {
  if (!body || typeof body !== 'object') return null;
  const data = body as Record<string, unknown>;
  if (data.success !== true) return null;

  const mate = readMateCount(data.mate);
  if (mate === 0) return null;

  let pawns: number;
  if (mate !== null) {
    pawns = mate > 0 ? MATE_PAWNS : -MATE_PAWNS;
  } else {
    const raw = typeof data.evaluation === 'string' ? Number(data.evaluation) : data.evaluation;
    if (typeof raw !== 'number' || !Number.isFinite(raw)) return null;
    pawns = Math.max(-MATE_PAWNS, Math.min(MATE_PAWNS, raw));
  }

  const named = typeof data.bestmove === 'string' ? data.bestmove.match(/^bestmove\s+(\S+)/)?.[1] : undefined;
  const pv = typeof data.continuation === 'string' ? data.continuation.split(/\s+/).filter(Boolean) : [];

  return { pawns, mate, depth: null, bestMove: named && named !== '(none)' ? named : '', pv };
}

/**
 * Read one line of a UCI engine's output while it searches a position with `turn`
 * to move: "info depth 18 … score cp 32 … pv e2e4 e7e5 …". The engine scores from
 * the side to move; the result is White's point of view, like everything here.
 * Returns null for any other line, and for a bound ("score cp 39 upperbound"),
 * which a search cut short can end on: the true score is only known to be past it.
 */
export function parseUciInfo(line: string, turn: 'w' | 'b'): PositionEvalWithLine | null {
  const found = line.match(/^info depth (\d+) .*?\bscore (cp|mate) (-?\d+)(?! (?:lower|upper)bound)\b.*? pv (.+)$/);
  if (!found) return null;
  const [, depth, kind, raw, pv] = found;
  const score = Number(raw) * (turn === 'w' ? 1 : -1) || 0; // never -0
  return {
    pawns: kind === 'mate' ? Math.sign(score) * MATE_PAWNS : Math.max(-MATE_PAWNS, Math.min(MATE_PAWNS, score / 100)),
    mate: kind === 'mate' ? score : null,
    depth: Number(depth),
    bestMove: pv.split(' ')[0],
    pv: pv.trim().split(/\s+/),
  };
}

/**
 * One-decimal display of an evaluation, White's point of view: "+0.3", "-1.2",
 * "0.0". Forced mates read "+M3" / "-M2", or "+Mate" when the length is not
 * known (stored analyses keep only ±100), and a finished game reads "Checkmate".
 */
export function formatPawns(pawns: number, mate?: number | null): string {
  if (isMatePawns(pawns)) {
    if (mate === 0) return 'Checkmate';
    const sign = pawns > 0 ? '+' : '-';
    return mate ? `${sign}M${Math.abs(mate)}` : `${sign}Mate`;
  }
  const shown = roundPawns(pawns);
  return (shown > 0 ? '+' : '') + shown.toFixed(1);
}

/**
 * Like formatPawns but to two decimals, for places that show the finer figure
 * ("+0.35"). A forced mate still reads "+Mate" rather than "+100.00", and a tiny
 * negative reads "0.00" rather than "-0.00".
 */
export function formatPawnsFine(pawns: number): string {
  if (isMatePawns(pawns)) return formatPawns(pawns);
  const shown = Number(pawns.toFixed(2)) || 0;
  return (shown > 0 ? '+' : '') + shown.toFixed(2);
}

/**
 * Round to the one decimal that gets printed. Anything that compares
 * evaluations must round this way, or a sentence can disagree with the number
 * beside it (Math.round(0.35 * 10) is 4, but 0.35 prints as 0.3). Never
 * returns -0, so a tiny negative reads "0.0" rather than "-0.0".
 */
export function roundPawns(pawns: number): number {
  return Number(pawns.toFixed(1)) || 0;
}
