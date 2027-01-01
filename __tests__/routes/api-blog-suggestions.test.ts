import { vi, describe, it, expect, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';

vi.mock('@/lib/db', () => ({
  getGame: vi.fn(),
  getGames: vi.fn(),
  getGamesJournal: vi.fn(),
  getAllGamesJournal: vi.fn(),
  getAnalysis: vi.fn(),
  getAnalyses: vi.fn(),
  getSetting: vi.fn(),
  listPublishedBlogs: vi.fn(),
}));
vi.mock('@/lib/user-id', () => ({ currentUserId: vi.fn(async () => 'user-1') }));
vi.mock('@/lib/model-catalog-server', () => ({ getGatewayCatalog: vi.fn(async () => ({ models: [] })) }));

const fetchMock = vi.fn();
vi.stubGlobal('fetch', fetchMock);

import { GET, POST } from '@/app/api/games/blog-suggestions/route';
import {
  getAllGamesJournal,
  getAnalyses,
  getGame,
  getGames,
  getGamesJournal,
  getAnalysis,
  getSetting,
  listPublishedBlogs,
} from '@/lib/db';

const USERNAME = 'testuser';

// ── A game rich in everything: 30 moves, both sides decent, ten commented
// moves (four reviewed), two of my moves engine-flagged, and two excellent
// moves played while the game was close ──

const goodMoves = Array.from({ length: 60 }, (_, i) => ({
  moveNumber: Math.floor(i / 2) + 1,
  color: i % 2 === 0 ? 'white' : 'black',
  move: `m${i}`,
  evaluation: ((i % 7) - 3) / 10,
  centipawnLoss: 20,
  moveQuality: 'good',
}));
goodMoves[10].moveQuality = 'mistake';
goodMoves[30].moveQuality = 'blunder';
goodMoves[20].moveQuality = 'excellent';
goodMoves[41].moveQuality = 'excellent';

const goodAnalysis = {
  whitePlayer: USERNAME,
  blackPlayer: 'strong_opponent',
  whiteAccuracy: 88,
  blackAccuracy: 76,
  moves: goodMoves,
};

const goodEntries = Array.from({ length: 10 }, (_, i) => ({
  id: 100 + i,
  gameId: 'game-good',
  entryType: 'thought',
  content: `thinking about move ${i}`,
  fen: `fen-${i}`,
  timestamp: `2026-11-01T10:${String(i).padStart(2, '0')}:00.000Z`,
  ...(i < 4 ? { postReview: { content: `review of move ${i}` } } : {}),
}));

const goodGame = {
  id: 'game-good',
  opponent: 'strong_opponent',
  date: '2026-11-01',
  result: 'win',
  white: USERNAME,
  black: 'strong_opponent',
  pgn: null,
  analysisCompleted: true,
};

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

const games = {
  'game-good': goodGame,
  // Already shared to the blog: excluded even though it is a good game
  'game-pub': { ...goodGame, id: 'game-pub', opponent: 'published_opponent' },
  // Already carries a post-game summary (which shares it): excluded
  'game-sum': { ...goodGame, id: 'game-sum', opponent: 'summarised_opponent' },
  // A blowout nobody would want to read about: scored, but below the bar
  'game-weak': { ...goodGame, id: 'game-weak', opponent: 'weak_opponent', white: USERNAME, black: 'weak_opponent' },
  // Still in progress: not a candidate at all
  'game-live': { ...goodGame, id: 'game-live', result: null },
};

const allEntries = [
  ...goodEntries,
  ...Array.from({ length: 10 }, (_, i) => ({ ...goodEntries[i], id: 200 + i, gameId: 'game-pub', fen: `pub-${i}` })),
  { id: 300, gameId: 'game-sum', entryType: 'post_game_summary', content: 'done', timestamp: '2026-11-02T10:00:00.000Z' },
];

const analyses = {
  'game-good': goodAnalysis,
  'game-pub': goodAnalysis,
  'game-sum': goodAnalysis,
  'game-weak': weakAnalysis,
};

const claudeReply = (text: string) => ({
  ok: true,
  json: async () => ({ content: [{ type: 'text', text }], stop_reason: 'end_turn', usage: { output_tokens: 60 } }),
  text: async () => '',
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getGames).mockResolvedValue(games);
  vi.mocked(getAllGamesJournal).mockResolvedValue(allEntries as never);
  vi.mocked(getAnalyses).mockResolvedValue(analyses as never);
  vi.mocked(listPublishedBlogs).mockResolvedValue([{ gameId: 'game-pub', ownerId: 'user-1' }]);
  vi.mocked(getSetting).mockImplementation(async (key: string) =>
    key === 'chesscom_username' ? USERNAME : null,
  );
});

// ── GET: the list ──────────────────────────────────────────────────────────

describe('GET /api/games/blog-suggestions', () => {
  it('scores every finished analysed game, ranked, with templated reasons and no model call', async () => {
    const response = await GET();
    const data = await response.json();

    expect(response.status).toBe(200);
    // The sharing bar the cards prompt against (Settings → "Blog sharing bar";
    // unset here, so the default)
    expect(data.shareThreshold).toBe(90);
    // All four scored games: the good one, the shared one, the summarised one,
    // and the weak one — no cap, no minimum, so every card can show its score
    expect(data.suggestions).toHaveLength(4);
    expect(data.suggestions.map((s: { gameId: string }) => s.gameId)).toEqual([
      'game-good',
      'game-pub',
      'game-sum',
      'game-weak',
    ]);
    const [best, shared, summarised, weak] = data.suggestions;
    expect(best.verdict).toBe('strong');
    expect(best.opponent).toBe('strong_opponent');
    expect(best.breakdown).toEqual({ density: 35, learnings: 20, fight: 20, strongMoves: 20 });
    expect(best.reasonSource).toBe('template');
    expect(best.reason).toContain('10 of 30 moves commented on');
    // Shared and summarised games are marked, so the Games page offers the right action
    expect(shared.shared).toBe(true);
    expect(shared.hasSummary).toBe(false);
    expect(summarised.shared).toBe(false);
    expect(summarised.hasSummary).toBe(true);
    expect(summarised.verdict).toBe('decent');
    expect(weak.verdict).toBe('weak');
    // Deterministic: no model was asked anything
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('excludes games in progress and games with no analysis', async () => {
    vi.mocked(getGames).mockResolvedValue({
      ...games,
      'game-noanalysis': { ...goodGame, id: 'game-noanalysis', opponent: 'never_analysed' },
    });

    const response = await GET();
    const data = await response.json();

    expect(response.status).toBe(200);
    const ids = data.suggestions.map((s: { gameId: string }) => s.gameId);
    expect(ids).not.toContain('game-live');
    expect(ids).not.toContain('game-noanalysis');
    expect(ids).toContain('game-pub');
    expect(ids).toContain('game-sum');
    expect(ids).toContain('game-weak');
  });

  it('returns an empty list when nothing can be scored', async () => {
    vi.mocked(getGames).mockResolvedValue({ 'game-live': games['game-live'] });

    const response = await GET();
    const data = await response.json();

    expect(response.status).toBe(200);
    expect(data.suggestions).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('passes the sharing bar through, and null when it is off', async () => {
    const response = await GET();
    expect(await response.json()).toMatchObject({ shareThreshold: 90 });

    vi.mocked(getSetting).mockImplementation(async (key: string) =>
      key === 'chesscom_username' ? USERNAME : '75',
    );
    const lowered = await GET();
    expect(await lowered.json()).toMatchObject({ shareThreshold: 75 });

    vi.mocked(getSetting).mockImplementation(async (key: string) =>
      key === 'chesscom_username' ? USERNAME : 'off',
    );
    const off = await GET();
    expect(await off.json()).toMatchObject({ shareThreshold: null });
  });
});

// ── POST: one game ─────────────────────────────────────────────────────────

describe('POST /api/games/blog-suggestions', () => {
  const post = (body: unknown = { gameId: 'game-good' }) =>
    POST(new NextRequest('http://localhost/api/games/blog-suggestions', {
      method: 'POST',
      body: JSON.stringify(body),
      headers: { 'Content-Type': 'application/json' },
    }));

  it('assesses the named game', async () => {
    vi.mocked(getGame).mockResolvedValue(goodGame as never);
    vi.mocked(getGamesJournal).mockResolvedValue(goodEntries as never);
    vi.mocked(getAnalysis).mockResolvedValue(goodAnalysis as never);
    fetchMock.mockResolvedValueOnce(
      claudeReply('[{"gameId":"game-good","reason":"Worth writing up: a close, well-commented fight."}]'),
    );

    const response = await post();
    const data = await response.json();

    expect(response.status).toBe(200);
    expect(data.assessment.gameId).toBe('game-good');
    expect(data.assessment.verdict).toBe('strong');
    expect(data.assessment.reason).toBe('Worth writing up: a close, well-commented fight.');
    expect(data.assessment.reasonSource).toBe('ai');
  });

  it('requires a gameId', async () => {
    const response = await post({});
    expect(response.status).toBe(400);
  });

  it('404s a game that isn\'t there', async () => {
    vi.mocked(getGame).mockResolvedValue(null);

    const response = await post({ gameId: 'no-such-game' });
    expect(response.status).toBe(404);
  });

  it('falls back to the templated reason when the model fails', async () => {
    vi.mocked(getGame).mockResolvedValue(goodGame as never);
    vi.mocked(getGamesJournal).mockResolvedValue(goodEntries as never);
    vi.mocked(getAnalysis).mockResolvedValue(goodAnalysis as never);
    fetchMock.mockRejectedValueOnce(new Error('no network'));

    const response = await post();
    const data = await response.json();

    expect(response.status).toBe(200);
    expect(data.assessment.reasonSource).toBe('template');
  });
});
