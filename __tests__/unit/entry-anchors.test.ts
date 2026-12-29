import { describe, it, expect } from 'vitest';
import {
  anchorEntries,
  authorColor,
  commentEntries,
  fenKey,
  gamePlies,
  inGameOrder,
  normSan,
  plyOf,
} from '@/lib/entry-anchors';

// Plies: 0 e4, 1 e5, 2 Nf3, 3 Nc6, 4 Bb5, 5 a6, 6 Ba4, 7 Nf6
const PGN = '1. e4 e5 2. Nf3 Nc6 3. Bb5 a6 4. Ba4 Nf6';
const plies = gamePlies(PGN)!;

describe('gamePlies', () => {
  it('lists each ply with its move, its squares and the position before it', () => {
    expect(plies).toHaveLength(8);
    expect(plies[2]).toMatchObject({ san: 'Nf3', from: 'g1', to: 'f3' });
    expect(plies[0].fen).toBe('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1');
  });

  it('is null for a game with no PGN, or one that can’t be read', () => {
    expect(gamePlies('')).toBeNull();
    expect(gamePlies(null)).toBeNull();
    expect(gamePlies('1. e4 e5 2. Qxh8')).toBeNull();
  });
});

describe('small helpers', () => {
  it('compares SAN without check marks, annotations or case', () => {
    expect(normSan('Qxf7+!')).toBe(normSan('qxf7'));
    expect(normSan('Qh5#')).toBe('qh5');
  });

  it('knows a position by its board, side to move and castling rights', () => {
    expect(fenKey('8/8/8/8/8/8/8/K6k w - - 12 40')).toBe('8/8/8/8/8/8/8/K6k w -');
  });

  it('counts plies from 0: White’s first move is 0, Black’s third is 5', () => {
    expect(plyOf(1, 'white')).toBe(0);
    expect(plyOf(3, 'black')).toBe(5);
  });

  it('takes the author to be White only when their name is White’s, in any case', () => {
    expect(authorColor({ white: 'Roman' }, 'roman')).toBe('white');
    expect(authorColor({ white: 'someone' }, 'roman')).toBe('black');
    expect(authorColor({ white: 'roman' }, null)).toBe('black');
  });
});

describe('commentEntries', () => {
  it('keeps the entries that say something, other than the summary, oldest first', () => {
    const list = commentEntries([
      { entryType: 'thought', content: 'late', timestamp: '2026-01-02T00:00:00Z' },
      { entryType: 'post_game_summary', content: 'summary', timestamp: '2026-01-01T00:00:00Z' },
      { entryType: 'thought', content: '   ', timestamp: '2026-01-01T00:00:00Z' },
      { entryType: 'thought', content: 'early', timestamp: '2026-01-01T00:00:00Z' },
    ]);
    expect(list.map(e => e.content)).toEqual(['early', 'late']);
  });
});

describe('anchorEntries', () => {
  it('finds a thought by its position before the move', () => {
    expect(anchorEntries([{ fen: plies[4].fen, myMove: 'Bb5' }], plies, 'white')).toEqual([4]);
  });

  it('takes the recorded move number first, where its move matches', () => {
    expect(anchorEntries([{ moveNumber: 3, moveNotation: 'Bb5' }], plies, 'white')).toEqual([4]);
  });

  it('trusts the game where the position is right but the recorded move isn’t', () => {
    expect(anchorEntries([{ fen: plies[4].fen, myMove: 'Bc4' }], plies, 'white')).toEqual([4]);
  });

  it('looks for each thought only after the one before it', () => {
    // The first thought is at move 3; a second with move 1's position can't be before it
    expect(anchorEntries([
      { fen: plies[4].fen, myMove: 'Bb5' },
      { fen: plies[0].fen, myMove: 'e4' },
    ], plies, 'white')).toEqual([4, null]);
  });

  it('places a question written after the game at its move, without moving the thoughts on', () => {
    // Written last but about move 1, and the thought after it is still found
    expect(anchorEntries([
      { fen: plies[2].fen, myMove: 'Nf3' },
      { moveNumber: 1, moveNotation: 'e4', myMove: 'e4', fen: plies[0].fen, addedAfterGame: true },
      { fen: plies[6].fen, myMove: 'Ba4' },
    ], plies, 'white')).toEqual([2, 0, 6]);
  });

  it('is null for every entry of a game with no moves', () => {
    expect(anchorEntries([{ fen: plies[0].fen }], [], 'white')).toEqual([null]);
  });
});

describe('inGameOrder', () => {
  const card = (name: string, plyIndex: number | null, addedAfterGame = false) => ({ name, plyIndex, addedAfterGame });
  const names = (list: { name: string }[]) => list.map(c => c.name);

  it('leaves thoughts from the game in the order they were written', () => {
    expect(names(inGameOrder([card('a', 4), card('b', null), card('c', 2)]))).toEqual(['a', 'b', 'c']);
  });

  it('puts a question ahead of the first thought on a later move', () => {
    expect(names(inGameOrder([card('t2', 2), card('t6', 6), card('q4', 4, true), card('q0', 0, true)])))
      .toEqual(['q0', 't2', 'q4', 't6']);
  });

  it('puts questions after the last thought at the end, in move order, and any it can’t place last', () => {
    expect(names(inGameOrder([card('qx', null, true), card('q8', 8, true), card('t2', 2), card('q6', 6, true)])))
      .toEqual(['t2', 'q6', 'q8', 'qx']);
  });

  it('steps past a thought it couldn’t place, to the next one it could', () => {
    expect(names(inGameOrder([card('t?', null), card('t6', 6), card('q2', 2, true)])))
      .toEqual(['t?', 'q2', 't6']);
  });
});
