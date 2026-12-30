import { vi, describe, it, expect, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';
import { gameA, gameB, TEST_USERNAME } from '../helpers/fixtures';

vi.mock('@/lib/db', () => ({
  getGame: vi.fn(),
  getGamesJournal: vi.fn(),
  getSetting: vi.fn(),
  saveJournalEntry: vi.fn(),
}));

import { POST } from '@/app/api/games/[id]/questions/route';
import { getGame, getGamesJournal, getSetting, saveJournalEntry } from '@/lib/db';
import { MAX_QUESTION_LENGTH } from '@/lib/entry-anchors';

// gameA: I am White in 1. e4 e5 2. Nf3 Nc6 (plies 0 e4, 1 e5, 2 Nf3, 3 Nc6)
const post = (body: unknown, id = gameA.id) =>
  POST(
    new NextRequest(`http://localhost/api/games/${id}/questions`, { method: 'POST', body: JSON.stringify(body) }),
    { params: Promise.resolve({ id }) },
  );

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getGame).mockImplementation(async (id: string) => (id === gameA.id ? { ...gameA } : id === gameB.id ? { ...gameB } : null));
  vi.mocked(getGamesJournal).mockResolvedValue([]);
  vi.mocked(getSetting).mockImplementation(async (key: string) => (key === 'chesscom_username' ? TEST_USERNAME : null));
});

describe('POST /api/games/[id]/questions — saving a question', () => {
  it('saves it as a journal entry about that move, with the position and move taken from the game', async () => {
    const response = await post({ ply: 2, content: '  Where does the knight go?  ' });
    expect(response.status).toBe(200);
    const { entry } = await response.json();

    expect(entry).toMatchObject({
      gameId: gameA.id,
      entryType: 'thought',
      content: 'Where does the knight go?',
      fen: 'rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2',
      myMove: 'Nf3',
      moveNotation: 'Nf3',
      moveNumber: 2,
      opponentLastMove: 'e5|e7|e5',
      addedAfterGame: true,
    });
    expect(entry.date).toBe(entry.timestamp.slice(0, 10));
    expect(saveJournalEntry).toHaveBeenCalledWith(entry);
  });

  it('works for Black’s moves when I was Black', async () => {
    const { entry } = await (await post({ ply: 1, content: 'How do I answer?' }, gameB.id)).json();
    expect(entry).toMatchObject({ myMove: 'd5', moveNumber: 1, opponentLastMove: 'd4|d2|d4' });
  });

  it('has no opponent’s move before White’s first', async () => {
    const { entry } = await (await post({ ply: 0, content: 'How do I open?' })).json();
    expect(entry.opponentLastMove).toBeNull();
  });

  it('reads only this game’s entries', async () => {
    await post({ ply: 2, content: 'Q?' });
    expect(getGamesJournal).toHaveBeenCalledWith([gameA.id]);
  });

  it('stores an optional explanation on postReview, shown after the reader guesses', async () => {
    const response = await post({ ply: 2, content: 'Q?', answer: '  Nf3 develops with a tempo on the pawn.  ' });
    const { entry } = await response.json();
    expect(entry.postReview).toEqual({
      content: 'Nf3 develops with a tempo on the pawn.',
      timestamp: entry.timestamp,
      type: 'manual',
    });
  });

  it('leaves postReview off when no explanation is given', async () => {
    const { entry } = await (await post({ ply: 2, content: 'Q?' })).json();
    expect(entry.postReview).toBeUndefined();
    const { entry: blank } = await (await post({ ply: 2, content: 'Q?', answer: '   ' })).json();
    expect(blank.postReview).toBeUndefined();
  });

  it('refuses an explanation that is too long', async () => {
    const response = await post({ ply: 2, content: 'Q?', answer: 'x'.repeat(MAX_QUESTION_LENGTH + 1) });
    expect(response.status).toBe(400);
    expect(saveJournalEntry).not.toHaveBeenCalled();
    expect((await response.json()).error).toMatch(/explanation/i);
  });
});

describe('POST /api/games/[id]/questions — what it refuses', () => {
  const refuses = async (body: unknown, status: number, id = gameA.id) => {
    const response = await post(body, id);
    expect(response.status).toBe(status);
    expect(saveJournalEntry).not.toHaveBeenCalled();
    return (await response.json()).error as string;
  };

  it('a move I already commented on during the game', async () => {
    vi.mocked(getGamesJournal).mockResolvedValue([{
      id: 1, date: '2026-03-10', gameId: gameA.id, entryType: 'thought', content: 'Developing.',
      fen: 'rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq e6 0 2', myMove: 'Nf3',
      timestamp: '2026-03-10T10:00:00.000Z',
    }]);
    expect(await refuses({ ply: 2, content: 'Q?' }, 409)).toMatch(/already have a comment/);
  });

  it('a move that already has a question', async () => {
    vi.mocked(getGamesJournal).mockResolvedValue([{
      id: 1, date: '2026-03-10', gameId: gameA.id, entryType: 'thought', content: 'Q1?',
      moveNumber: 2, moveNotation: 'Nf3', myMove: 'Nf3', addedAfterGame: true,
      timestamp: '2026-03-10T10:00:00.000Z',
    }]);
    await refuses({ ply: 2, content: 'Q2?' }, 409);
  });

  it('but not a move whose only entry is the post-game summary, or is empty', async () => {
    vi.mocked(getGamesJournal).mockResolvedValue([
      { id: 1, date: '2026-03-10', gameId: gameA.id, entryType: 'thought', content: ' ', moveNumber: 2, moveNotation: 'Nf3', timestamp: '2026-03-10T10:00:00.000Z' },
      { id: 2, date: '2026-03-10', gameId: gameA.id, entryType: 'post_game_summary', content: 'Lessons', timestamp: '2026-03-10T11:00:00.000Z' },
    ]);
    expect((await post({ ply: 2, content: 'Q?' })).status).toBe(200);
  });

  it('my opponent’s move', async () => {
    expect(await refuses({ ply: 1, content: 'Q?' }, 400)).toMatch(/opponent/);
  });

  it('a game still being played, whose opponent could read it', async () => {
    vi.mocked(getGame).mockResolvedValue({ ...gameA, result: '' });
    await refuses({ ply: 2, content: 'Q?' }, 409);
  });

  it('a move the game doesn’t have', async () => {
    await refuses({ ply: 4, content: 'Q?' }, 400);
    await refuses({ ply: -2, content: 'Q?' }, 400);
    await refuses({ ply: 1.5, content: 'Q?' }, 400);
    await refuses({ content: 'Q?' }, 400);
  });

  it('an empty question, or one too long', async () => {
    await refuses({ ply: 2, content: '   ' }, 400);
    await refuses({ ply: 2 }, 400);
    await refuses({ ply: 2, content: 'x'.repeat(MAX_QUESTION_LENGTH + 1) }, 400);
  });

  it('a game that isn’t there', async () => {
    await refuses({ ply: 2, content: 'Q?' }, 404, 'nope');
  });

  it('answers 500 when the database fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(saveJournalEntry).mockRejectedValue(new Error('down'));
    expect((await post({ ply: 2, content: 'Q?' })).status).toBe(500);
  });
});
