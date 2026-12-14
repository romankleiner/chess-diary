import { vi, describe, it, expect, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';
import { gameA, gameB } from '../helpers/fixtures';

vi.mock('@/lib/db', () => ({
  getSetting: vi.fn(),
  getGames: vi.fn(),
  saveGame: vi.fn(),
}));

vi.mock('@/lib/chesscom', () => ({
  fetchPlayerGames: vi.fn(),
  fetchActiveGames: vi.fn(),
  parseChessComGame: vi.fn(),
}));

import { POST } from '@/app/api/games/fetch/route';
import { getSetting, getGames, saveGame } from '@/lib/db';
import { fetchPlayerGames, fetchActiveGames, parseChessComGame } from '@/lib/chesscom';

const mockGetSetting = vi.mocked(getSetting);
const mockGetGames = vi.mocked(getGames);
const mockSaveGame = vi.mocked(saveGame);
const mockFetchArchived = vi.mocked(fetchPlayerGames);
const mockFetchActive = vi.mocked(fetchActiveGames);
const mockParse = vi.mocked(parseChessComGame);

function makeReq(params: Record<string, string> = {}) {
  const url = new URL('http://localhost/api/games/fetch');
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  return new NextRequest(url, { method: 'POST' });
}

beforeEach(() => {
  vi.clearAllMocks();
  mockSaveGame.mockResolvedValue(undefined);
  mockFetchActive.mockResolvedValue({ games: [] });
  mockGetGames.mockResolvedValue({}); // no games stored yet
});

// ─── validation ───────────────────────────────────────────────────────────────

describe('POST /api/games/fetch — validation', () => {
  it('returns 400 when chesscom_username is not configured', async () => {
    mockGetSetting.mockResolvedValue(null);
    mockFetchArchived.mockResolvedValue({ games: [] });
    const res = await POST(makeReq());
    expect(res.status).toBe(400);
  });
});

// ─── deduplication ────────────────────────────────────────────────────────────

describe('POST /api/games/fetch — deduplication', () => {
  it('removes games with duplicate IDs before saving', async () => {
    mockGetSetting.mockResolvedValue('testuser');
    const rawGame = { url: 'https://www.chess.com/game/daily/111' };
    // API returns the same raw game twice (e.g. from two months)
    mockFetchArchived.mockResolvedValue({ games: [rawGame, rawGame] });
    mockParse.mockReturnValue(gameA); // both parse to the same id

    const res = await POST(makeReq());
    expect(res.status).toBe(200);
    // saveGame should only be called once for the deduplicated game
    expect(mockSaveGame).toHaveBeenCalledOnce();
  });
});

// ─── preserves analysisCompleted ─────────────────────────────────────────────

describe('POST /api/games/fetch — preserves analysisCompleted', () => {
  it('keeps analysisCompleted:true from an existing game even if new data says false', async () => {
    mockGetSetting.mockResolvedValue('testuser');
    mockFetchArchived.mockResolvedValue({ games: [{}] });
    mockParse.mockReturnValue({ ...gameA, analysisCompleted: false });
    // Existing game in DB already has analysis (existing games are read in one getGames() call)
    mockGetGames.mockResolvedValue({ [gameA.id]: { ...gameA, analysisCompleted: true } });

    await POST(makeReq());
    const [, savedGame] = mockSaveGame.mock.calls[0];
    expect(savedGame.analysisCompleted).toBe(true);
  });

  it('keeps analysisCompleted:false when neither existing nor new game has it', async () => {
    mockGetSetting.mockResolvedValue('testuser');
    mockFetchArchived.mockResolvedValue({ games: [{}] });
    mockParse.mockReturnValue({ ...gameA, analysisCompleted: false });
    mockGetGames.mockResolvedValue({});

    await POST(makeReq());
    const [, savedGame] = mockSaveGame.mock.calls[0];
    expect(savedGame.analysisCompleted).toBe(false);
  });

  it('keeps analysisDepth and analysisEngine from the existing game', async () => {
    mockGetSetting.mockResolvedValue('testuser');
    mockFetchArchived.mockResolvedValue({ games: [{}] });
    mockParse.mockReturnValue({ ...gameA, analysisCompleted: false });
    mockGetGames.mockResolvedValue({
      [gameA.id]: { ...gameA, analysisCompleted: true, analysisDepth: 18, analysisEngine: 'Stockfish' },
    });

    await POST(makeReq());
    const [, savedGame] = mockSaveGame.mock.calls[0];
    expect(savedGame.analysisDepth).toBe(18);
    expect(savedGame.analysisEngine).toBe('Stockfish');
  });

  it('saves the game under its own id', async () => {
    mockGetSetting.mockResolvedValue('testuser');
    mockFetchArchived.mockResolvedValue({ games: [{}] });
    mockParse.mockReturnValue(gameA);

    await POST(makeReq());
    const [savedId] = mockSaveGame.mock.calls[0];
    expect(savedId).toBe(gameA.id);
  });
});

// ─── batched read of existing games ───────────────────────────────────────────

describe('POST /api/games/fetch — existing games are read in one batch', () => {
  it('calls getGames once for the whole fetch rather than once per game', async () => {
    mockGetSetting.mockResolvedValue('testuser');
    mockFetchArchived.mockResolvedValue({ games: [{}, {}] });
    mockParse.mockReturnValueOnce(gameA).mockReturnValueOnce(gameB).mockReturnValue(gameA);

    await POST(makeReq());
    expect(mockSaveGame).toHaveBeenCalledTimes(2); // two distinct games saved…
    expect(mockGetGames).toHaveBeenCalledOnce();   // …from a single read of existing ones
  });
});

// ─── completed vs. active duplicates ──────────────────────────────────────────

describe('POST /api/games/fetch — completed beats active', () => {
  it('keeps the completed version when Chess.com lists a finished game as active too', async () => {
    mockGetSetting.mockResolvedValue('testuser');
    // Same game id from the monthly archive (finished) and the active-games endpoint (still listed).
    const finished = { ...gameA, result: '1-0' };
    const stillActive = { ...gameA, result: null };
    mockFetchArchived.mockResolvedValue({ games: [{ kind: 'archived' }] });
    mockFetchActive.mockResolvedValue({ games: [{ kind: 'active' }] });
    mockParse.mockImplementation((raw: any) => (raw.kind === 'active' ? stillActive : finished));

    await POST(makeReq());
    expect(mockSaveGame).toHaveBeenCalledOnce();
    const [, savedGame] = mockSaveGame.mock.calls[0];
    expect(savedGame.result).toBe('1-0');
  });
});

// ─── success response ─────────────────────────────────────────────────────────

describe('POST /api/games/fetch — response shape', () => {
  it('returns success:true and a games array', async () => {
    mockGetSetting.mockResolvedValue('testuser');
    mockFetchArchived.mockResolvedValue({ games: [{}] });
    mockParse.mockReturnValue(gameA);

    const { success, games, newGames } = await (await POST(makeReq())).json();
    expect(success).toBe(true);
    expect(Array.isArray(games)).toBe(true);
    expect(typeof newGames).toBe('number');
  });
});

// ─── what is new ──────────────────────────────────────────────────────────────
//
// A fetch brings back two months of games however often it is run, so the number
// of games it returned says nothing about how many are new.

describe('POST /api/games/fetch — counts', () => {
  const game = (id: string, result: string | null) => ({ ...gameA, id, result });
  /** Chess.com lists these, and these are stored already. */
  const fetchWith = async (listed: ReturnType<typeof game>[], stored: ReturnType<typeof game>[]) => {
    mockGetSetting.mockResolvedValue('testuser');
    mockFetchArchived.mockResolvedValue({ games: listed });
    mockParse.mockImplementation((raw: unknown) => raw as typeof gameA);
    mockGetGames.mockResolvedValue(Object.fromEntries(stored.map(g => [g.id, g])));
    return (await POST(makeReq())).json();
  };

  it('counts no games as new when all of them are stored already', async () => {
    const games = [game('1', 'win'), game('2', 'loss'), game('3', null)];
    expect(await fetchWith(games, games)).toMatchObject({ newGames: 0, finishedGames: 0, activeGames: 1 });
  });

  it('counts the games not stored before, and those that have finished since', async () => {
    const listed = [game('1', 'win'), game('2', 'loss'), game('3', null), game('4', null), game('5', 'draw')];
    const stored = [game('1', 'win'), game('2', null), game('3', null)];
    // 4 and 5 are new; 2 was in progress. 5 is new, not "finished" as well.
    expect(await fetchWith(listed, stored)).toMatchObject({ newGames: 2, finishedGames: 1, activeGames: 2 });
  });

  it('does not say how many are in progress when Chess.com did not', async () => {
    mockFetchActive.mockRejectedValue(new Error('down'));
    expect(await fetchWith([game('1', 'win')], [])).toMatchObject({ newGames: 1, activeGames: null });
  });

  it('reports a failure, rather than no new games, when Chess.com cannot be reached', async () => {
    mockGetSetting.mockResolvedValue('testuser');
    mockFetchArchived.mockRejectedValue(new Error('down'));
    mockFetchActive.mockRejectedValue(new Error('down'));
    const res = await POST(makeReq());
    expect(res.status).toBe(502);
    expect((await res.json()).error).toMatch(/Chess\.com/);
    expect(mockSaveGame).not.toHaveBeenCalled();
  });
});
