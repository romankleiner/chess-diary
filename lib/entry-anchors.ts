import { Chess } from 'chess.js';

/**
 * Which move of a game each journal entry is about. The blog turns each entry
 * into a guess-the-move card at its move, and the game review page marks the
 * moves that have one, so both work it out here and can't disagree.
 * Browser-safe.
 */

/** The longest question for blog readers: more than one needs, little enough to catch a stray paste. */
export const MAX_QUESTION_LENGTH = 5000;

/** SAN for comparison: no check, mate or annotation marks, trimmed, lower-case. */
export function normSan(s: string): string {
  return s.replace(/[+#?!]/g, '').trim().toLowerCase();
}

/** A FEN's board, side to move and castling rights: enough to recognise a position. */
export function fenKey(fen: string): string {
  return fen.split(' ').slice(0, 3).join(' ');
}

export interface GamePly {
  san: string;
  from: string;
  to: string;
  /** The position before this ply */
  fen: string;
}

/** A game's plies, from its PGN; null if it has none or can't be read. */
export function gamePlies(pgn: string | null | undefined): GamePly[] | null {
  if (!pgn) return null;
  try {
    const chess = new Chess();
    chess.loadPgn(pgn);
    return chess.history({ verbose: true }).map(m => ({ san: m.san, from: m.from, to: m.to, fen: m.before }));
  } catch {
    return null;
  }
}

/** The colour the author played: White if their Chess.com name is White's, otherwise Black. */
export function authorColor(game: { white?: string | null }, username: string | null | undefined): 'white' | 'black' {
  const name = (username || '').toLowerCase();
  return name && game.white?.toLowerCase() === name ? 'white' : 'black';
}

/** The 0-based ply of a fullmove number's move by one side. */
export function plyOf(moveNumber: number, color: 'white' | 'black'): number {
  return (moveNumber - 1) * 2 + (color === 'black' ? 1 : 0);
}

export interface AnchorableEntry {
  entryType?: string;
  content?: string | null;
  timestamp?: string;
  moveNumber?: number | null;
  moveNotation?: string | null;
  myMove?: string | null;
  fen?: string | null;
  /** Written after the game, as a question for blog readers, on a move with no comment */
  addedAfterGame?: boolean;
}

/**
 * The entries the blog makes cards of: a game's entries that say something,
 * other than its post-game summary, oldest first.
 */
export function commentEntries<T extends AnchorableEntry>(entries: readonly T[]): T[] {
  return entries
    .filter(e => e.entryType !== 'post_game_summary' && !!e.content?.trim())
    .sort((a, b) => new Date(a.timestamp ?? 0).getTime() - new Date(b.timestamp ?? 0).getTime());
}

/**
 * The ply each entry is about, or null where it can't be told. Entries are taken
 * in the order given, which for thoughts written during the game is the order of
 * the game: a FEN is looked for only after the previous entry's move, which keeps
 * a position that came up twice on the right one. A recorded move number whose
 * move matches is taken first. Entries written after the game always carry their
 * move number, and they are matched by it alone, without moving the others on.
 */
export function anchorEntries(
  entries: readonly AnchorableEntry[],
  plies: readonly Pick<GamePly, 'san' | 'fen'>[],
  color: 'white' | 'black',
): (number | null)[] {
  const sans = plies.map(p => p.san);
  const fenKeys = plies.map(p => fenKey(p.fen));
  let cursor = 0;

  const anchor = (entry: AnchorableEntry, from: number): number | null => {
    if (sans.length === 0) return null;
    const notation = entry.moveNotation || entry.myMove || '';
    if (entry.moveNumber && notation) {
      const ply = plyOf(entry.moveNumber, color);
      if (ply >= 0 && ply < sans.length && normSan(sans[ply]) === normSan(notation)) return ply;
    }
    if (!entry.fen) return null;
    const target = fenKey(entry.fen);
    let fenOnly: number | null = null;
    for (let p = from; p < fenKeys.length; p++) {
      if (fenKeys[p] !== target) continue;
      if (!notation || normSan(sans[p]) === normSan(notation)) return p;
      if (fenOnly === null) fenOnly = p;
    }
    // The position is there but the recorded move differs (e.g. a disambiguation
    // typo like "R1c7" for "R3c7"): the game record is right
    return fenOnly;
  };

  return entries.map(entry => {
    if (entry.addedAfterGame) return anchor(entry, 0);
    const ply = anchor(entry, cursor);
    if (ply !== null) cursor = ply + 1;
    return ply;
  });
}

/**
 * Cards in the order a reader meets them. Thoughts from during the game keep
 * the order they were written in, which is the game's. Questions written after
 * it are put in at their move, ahead of the first thought on a later one; any
 * whose move can't be told go last.
 */
export function inGameOrder<T extends { plyIndex: number | null; addedAfterGame?: boolean }>(items: readonly T[]): T[] {
  const during = items.filter(i => !i.addedAfterGame);
  const after = items.filter(i => i.addedAfterGame);
  const placed = after.filter(i => i.plyIndex !== null).sort((a, b) => a.plyIndex! - b.plyIndex!);
  const loose = after.filter(i => i.plyIndex === null);

  const ordered: T[] = [];
  let next = 0;
  for (const item of during) {
    if (item.plyIndex !== null) {
      while (next < placed.length && placed[next].plyIndex! < item.plyIndex) ordered.push(placed[next++]);
    }
    ordered.push(item);
  }
  return [...ordered, ...placed.slice(next), ...loose];
}
