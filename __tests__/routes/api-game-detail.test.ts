import { vi, describe, it, expect, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';
import { gameA, moveEntry, thoughtEntry } from '../helpers/fixtures';

// getGames and getJournal are mocked only so tests can assert the route never calls them.
vi.mock('@/lib/db', () => ({
  getGame: vi.fn(),
  getGamesJournal: vi.fn(),
  getGames: vi.fn(),
  getJournal: vi.fn(),
}));

import { GET } from '@/app/api/games/[id]/route';
import { getGame, getGames, getGamesJournal, getJournal } from '@/lib/db';

const get = (id: string) => GET(new NextRequest(`http://localhost/api/games/${id}`), { params: Promise.resolve({ id }) });

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getGame).mockResolvedValue({ ...gameA, moves: [{ move: 'e4' }] });
  vi.mocked(getGamesJournal).mockResolvedValue([{ ...moveEntry }, { ...thoughtEntry }]);
});

describe('GET /api/games/[id]', () => {
  it('returns the game without its per-move analysis, and its entries oldest first', async () => {
    const body = await (await get(gameA.id)).json();
    expect(body.game).toEqual(gameA);
    expect(body.entries.map((e: { id: number }) => e.id)).toEqual([thoughtEntry.id, moveEntry.id]);
  });

  it('reads that one game only, never the whole journal or every game', async () => {
    await get(gameA.id);
    expect(getGame).toHaveBeenCalledWith(gameA.id);
    expect(getGamesJournal).toHaveBeenCalledWith([gameA.id]);
    expect(getJournal).not.toHaveBeenCalled();
    expect(getGames).not.toHaveBeenCalled();
  });

  it('answers 404 for a game that isn’t there', async () => {
    vi.mocked(getGame).mockResolvedValue(null);
    expect((await get('nope')).status).toBe(404);
  });

  it('answers 500 when the database fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(getGamesJournal).mockRejectedValue(new Error('down'));
    expect((await get(gameA.id)).status).toBe(500);
  });
});
