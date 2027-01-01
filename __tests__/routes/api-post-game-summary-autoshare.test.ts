import { vi, describe, it, expect, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';

vi.mock('@/lib/db', () => ({
  getGamesJournal: vi.fn(),
  getGame: vi.fn(),
  getAnalysis: vi.fn(),
  getSetting: vi.fn(),
  saveJournalEntry: vi.fn(),
  getJournalEntry: vi.fn(),
  publishBlog: vi.fn(),
}));
vi.mock('@/lib/blog-directory-server', () => ({ clearBlogDirectoryCache: vi.fn() }));

import { POST } from '@/app/api/journal/post-game-summary/route';
import { getAnalysis, getGame, getGamesJournal, getSetting, publishBlog, saveJournalEntry } from '@/lib/db';

const USERNAME = 'testuser';

// ── A strong game (score 95): 30 moves, both sides decent, ten commented moves
// (four reviewed), two of my moves engine-flagged, two excellent moves in
// close positions — the same shape as the blog-suggestions route test ──

const strongMoves = Array.from({ length: 60 }, (_, i) => ({
  moveNumber: Math.floor(i / 2) + 1,
  color: i % 2 === 0 ? 'white' : 'black',
  move: `m${i}`,
  evaluation: ((i % 7) - 3) / 10,
  centipawnLoss: 20,
  moveQuality: 'good',
}));
strongMoves[10].moveQuality = 'mistake';
strongMoves[30].moveQuality = 'blunder';
strongMoves[20].moveQuality = 'excellent';
strongMoves[41].moveQuality = 'excellent';

const strongAnalysis = {
  whitePlayer: USERNAME,
  blackPlayer: 'strong_opponent',
  whiteAccuracy: 88,
  blackAccuracy: 76,
  moves: strongMoves,
};

const strongEntries = Array.from({ length: 10 }, (_, i) => ({
  id: 100 + i,
  gameId: 'game-strong',
  entryType: 'thought',
  content: `thinking about move ${i}`,
  fen: `fen-${i}`,
  ...(i < 4 ? { postReview: { content: `review of move ${i}` } } : {}),
}));

const strongGame = {
  id: 'game-strong',
  opponent: 'strong_opponent',
  date: '2026-11-01',
  result: 'win',
  white: USERNAME,
  black: 'strong_opponent',
  pgn: null,
};

// ── A weak game (score 8): a 15-move blowout with nothing written about it ──

const weakAnalysis = {
  whitePlayer: USERNAME,
  blackPlayer: 'weak_opponent',
  whiteAccuracy: 95,
  blackAccuracy: 42,
  moves: Array.from({ length: 30 }, (_, i) => ({
    moveNumber: Math.floor(i / 2) + 1,
    color: i % 2 === 0 ? 'white' : 'black',
    move: `w${i}`,
    evaluation: 5,
    centipawnLoss: 30,
    moveQuality: 'good',
  })),
};

const weakGame = { ...strongGame, id: 'game-weak', opponent: 'weak_opponent', black: 'weak_opponent' };

const post = (gameId: string) =>
  POST(new NextRequest('http://localhost/api/journal/post-game-summary', {
    method: 'POST',
    body: JSON.stringify({ gameId, reflections: { lessonsLearned: 'Something.' } }),
    headers: { 'Content-Type': 'application/json' },
  }));

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(saveJournalEntry).mockResolvedValue(undefined);
  vi.mocked(publishBlog).mockResolvedValue({ token: 'tok' } as never);
  vi.mocked(getGamesJournal).mockResolvedValue([] as never);
  vi.mocked(getSetting).mockImplementation(async (key: string) =>
    key === 'chesscom_username' ? USERNAME : null,
  );
});

describe('POST /api/journal/post-game-summary (auto-sharing)', () => {
  it('shares a strong game when the threshold is unset (the default)', async () => {
    vi.mocked(getGamesJournal).mockResolvedValue(strongEntries as never);
    vi.mocked(getGame).mockResolvedValue(strongGame as never);
    vi.mocked(getAnalysis).mockResolvedValue(strongAnalysis as never);

    const response = await post('game-strong');
    const data = await response.json();

    expect(response.status).toBe(200);
    expect(data.success).toBe(true);
    expect(data.published).toBe(true);
    expect(publishBlog).toHaveBeenCalledWith('game-strong');
    expect(data.share).toEqual({ score: 95, threshold: 90 });
  });

  it('does not share a weak game below the threshold', async () => {
    vi.mocked(getGame).mockResolvedValue(weakGame as never);
    vi.mocked(getAnalysis).mockResolvedValue(weakAnalysis as never);

    const response = await post('game-weak');
    const data = await response.json();

    expect(response.status).toBe(200);
    expect(data.published).toBe(false);
    expect(publishBlog).not.toHaveBeenCalled();
    expect(data.share).toEqual({ score: 8, threshold: 90 });
  });

  it('never shares automatically when the setting is off', async () => {
    vi.mocked(getGamesJournal).mockResolvedValue(strongEntries as never);
    vi.mocked(getGame).mockResolvedValue(strongGame as never);
    vi.mocked(getAnalysis).mockResolvedValue(strongAnalysis as never);
    vi.mocked(getSetting).mockImplementation(async (key: string) =>
      key === 'chesscom_username' ? USERNAME : 'off',
    );

    const response = await post('game-strong');
    const data = await response.json();

    expect(data.published).toBe(false);
    expect(publishBlog).not.toHaveBeenCalled();
    expect(data.share).toEqual({ score: 95, threshold: null });
  });

  it('shares every finished game when the threshold is 0', async () => {
    vi.mocked(getGame).mockResolvedValue(weakGame as never);
    vi.mocked(getAnalysis).mockResolvedValue(weakAnalysis as never);
    vi.mocked(getSetting).mockImplementation(async (key: string) =>
      key === 'chesscom_username' ? USERNAME : '0',
    );

    const response = await post('game-weak');
    const data = await response.json();

    expect(data.published).toBe(true);
    expect(publishBlog).toHaveBeenCalledWith('game-weak');
    expect(data.share).toEqual({ score: 8, threshold: 0 });
  });

  it('shares a weak game when the author lowered the threshold to it', async () => {
    vi.mocked(getGame).mockResolvedValue(weakGame as never);
    vi.mocked(getAnalysis).mockResolvedValue(weakAnalysis as never);
    vi.mocked(getSetting).mockImplementation(async (key: string) =>
      key === 'chesscom_username' ? USERNAME : '5',
    );

    const response = await post('game-weak');
    const data = await response.json();

    expect(data.published).toBe(true);
    expect(data.share).toEqual({ score: 8, threshold: 5 });
  });

  it('decides nothing for a game that is not over', async () => {
    vi.mocked(getGame).mockResolvedValue({ ...strongGame, result: null } as never);
    vi.mocked(getAnalysis).mockResolvedValue(strongAnalysis as never);

    const response = await post('game-strong');
    const data = await response.json();

    expect(data.published).toBe(false);
    expect(publishBlog).not.toHaveBeenCalled();
    expect(data.share).toBeNull();
  });

  it('scores from the game\'s own entries, which a duplicate summary refuses', async () => {
    vi.mocked(getGame).mockResolvedValue(strongGame as never);
    vi.mocked(getAnalysis).mockResolvedValue(strongAnalysis as never);
    vi.mocked(getGamesJournal).mockResolvedValue([
      { id: 999, gameId: 'game-strong', entryType: 'post_game_summary', content: 'already there' },
    ] as never);

    const response = await post('game-strong');

    expect(response.status).toBe(409);
    expect(saveJournalEntry).not.toHaveBeenCalled();
    expect(publishBlog).not.toHaveBeenCalled();
  });
});
