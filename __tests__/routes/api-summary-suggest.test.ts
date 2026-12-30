import { vi, describe, it, expect, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';
import { gameA, TEST_USERNAME } from '../helpers/fixtures';

vi.mock('@/lib/db', () => ({
  getGame: vi.fn(),
  getGamesJournal: vi.fn(),
  getAllGamesJournal: vi.fn(),
  getAnalysis: vi.fn(),
  getSetting: vi.fn(),
}));
vi.mock('@/lib/model-catalog-server', () => ({ getGatewayCatalog: vi.fn(async () => ({ models: [] })) }));

const fetchMock = vi.fn();
vi.stubGlobal('fetch', fetchMock);

import { POST } from '@/app/api/journal/post-game-summary/suggest/route';
import { getAllGamesJournal, getAnalysis, getGame, getGamesJournal, getSetting } from '@/lib/db';

// gameA: I am White in 1. e4 e5 2. Nf3 Nc6; the engine calls 2. Nf3 a mistake and prefers 2. d4
const analysis = {
  gameId: gameA.id,
  whitePlayer: TEST_USERNAME,
  blackPlayer: 'opponent_a',
  whiteAccuracy: 81,
  blackAccuracy: 90,
  moves: [
    { moveNumber: 1, color: 'white', move: 'e4', evaluation: 0.3, bestMove: 'e2e4', centipawnLoss: 0, moveQuality: 'book' },
    { moveNumber: 1, color: 'black', move: 'e5', evaluation: 0.3, bestMove: 'e7e5', centipawnLoss: 0, moveQuality: 'book' },
    { moveNumber: 2, color: 'white', move: 'Nf3', evaluation: -0.9, bestMove: 'd2d4', centipawnLoss: 120, moveQuality: 'mistake' },
    { moveNumber: 2, color: 'black', move: 'Nc6', evaluation: -0.9, bestMove: 'b8c6', centipawnLoss: 0, moveQuality: 'good' },
  ],
};

const afterE4E5 = 'rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2';
const entries = [
  {
    id: 1, date: '2026-03-10', gameId: gameA.id, entryType: 'thought', content: 'Developing the knight.',
    fen: afterE4E5, myMove: 'Nf3', timestamp: '2026-03-10T10:00:00.000Z',
    postReview: { content: 'Too routine; d4 was stronger.' }, aiReview: { content: 'You played on autopilot.' },
  },
  {
    id: 2, date: '2026-12-29', gameId: gameA.id, entryType: 'thought', content: 'What did I open with?',
    moveNumber: 1, moveNotation: 'e4', myMove: 'e4', addedAfterGame: true, timestamp: '2026-12-29T10:00:00.000Z',
  },
  { id: 3, date: '2026-03-11', gameId: gameA.id, entryType: 'post_game_summary', content: 'x', timestamp: '2026-03-11T10:00:00.000Z' },
];
const pastSummaries = [
  {
    id: 10, date: '2026-01-05', gameId: 'old-1', entryType: 'post_game_summary', content: '', timestamp: '2026-01-05T10:00:00.000Z',
    gameSnapshot: { date: '2026-01-04', opponent: 'early_rival', result: 'loss' },
    postGameSummary: { statistics: { accuracy: 70 }, reflections: { mistakes: 'Autopilot moves in the opening.' } },
  },
  {
    id: 11, date: '2026-02-05', gameId: 'old-2', entryType: 'post_game_summary', content: '', timestamp: '2026-02-05T10:00:00.000Z',
    gameSnapshot: { date: '2026-02-04', opponent: 'later_rival', result: 'win' },
    postGameSummary: { statistics: null, reflections: { whatWentWell: 'Patient endgame.' } },
  },
  // This game's own summary, if it had one, is not an earlier game
  { ...entries[2], postGameSummary: { reflections: { mistakes: 'THIS GAME' } } },
];

const ANSWER = { whatWentWell: '- Solid opening', mistakes: '- 2. Nf3 was routine', lessonsLearned: '- Autopilot again, as against early_rival in January', nextSteps: '- Check central breaks' };
const claudeReply = (text: string, stop = 'end_turn') => ({
  ok: true,
  json: async () => ({ content: [{ type: 'text', text }], stop_reason: stop, usage: { output_tokens: 100 } }),
  text: async () => '',
});

const post = (body: unknown = { gameId: gameA.id }) =>
  POST(new NextRequest('http://localhost/api/journal/post-game-summary/suggest', { method: 'POST', body: JSON.stringify(body) }));
const sentPrompt = () => JSON.parse(fetchMock.mock.calls[0][1].body).messages[0].content as string;

beforeEach(() => {
  vi.clearAllMocks();
  fetchMock.mockReset();
  vi.mocked(getGame).mockResolvedValue({ ...gameA });
  vi.mocked(getGamesJournal).mockResolvedValue(entries.map(e => ({ ...e })) as never);
  vi.mocked(getAllGamesJournal).mockResolvedValue([...entries, ...pastSummaries] as never);
  vi.mocked(getAnalysis).mockResolvedValue(analysis);
  vi.mocked(getSetting).mockImplementation(async (key: string) =>
    key === 'chesscom_username' ? TEST_USERNAME : key === 'ai_model' ? 'claude-sonnet-4-6' : null);
  fetchMock.mockResolvedValue(claudeReply(JSON.stringify(ANSWER)));
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

describe('POST /api/journal/post-game-summary/suggest — the draft', () => {
  it('returns the four sections and the model that wrote them', async () => {
    const response = await post();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ suggestion: ANSWER, model: 'claude-sonnet-4-6' });
  });

  it('asks the model chosen for AI analysis, through Anthropic', async () => {
    await post();
    expect(fetchMock.mock.calls[0][0]).toBe('https://api.anthropic.com/v1/messages');
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).model).toBe('claude-sonnet-4-6');
  });

  it('tells it what I wrote about each move, with the engine’s verdict', async () => {
    await post();
    const prompt = sentPrompt();
    expect(prompt).toContain('### 2. Nf3 (engine: mistake, lost 120 centipawns, the engine preferred d4)');
    expect(prompt).toContain('Developing the knight.');
    expect(prompt).toContain('Too routine; d4 was stronger.');
    expect(prompt).toContain('You played on autopilot.');
    expect(prompt).toContain('I played white against opponent_a');
    expect(prompt).toContain('accuracy 81%');
  });

  it('does not take a question written after the game for thinking from it', async () => {
    await post();
    expect(sentPrompt()).not.toContain('What did I open with?');
  });

  it('lists the engine’s mistakes on my moves', async () => {
    await post();
    expect(sentPrompt()).toContain('- 2. Nf3: mistake, lost 120 centipawns; the engine preferred d4');
  });

  it('gives my summaries of other games, newest first, and not this game’s', async () => {
    await post();
    const prompt = sentPrompt();
    expect(prompt.indexOf('later_rival')).toBeGreaterThan(-1);
    expect(prompt.indexOf('later_rival')).toBeLessThan(prompt.indexOf('early_rival'));
    expect(prompt).toContain('Key mistakes: Autopilot moves in the opening.');
    expect(prompt).toContain('accuracy 70%');
    expect(prompt).not.toContain('THIS GAME');
  });

  it('reads only this game’s entries in full, and the image-free copies for the rest', async () => {
    await post();
    expect(getGamesJournal).toHaveBeenCalledWith([gameA.id]);
    expect(getAllGamesJournal).toHaveBeenCalled();
  });

  it('asks once more with twice the room when the model thought until it was cut off', async () => {
    fetchMock
      .mockResolvedValueOnce(claudeReply('', 'max_tokens'))
      .mockResolvedValueOnce(claudeReply(JSON.stringify(ANSWER)));
    const response = await post();
    expect(response.status).toBe(200);
    const [first, second] = fetchMock.mock.calls.map(call => JSON.parse(call[1].body).max_tokens);
    expect(second).toBe(first * 2);
  });
});

describe('POST /api/journal/post-game-summary/suggest — when it can’t', () => {
  it('needs a game id', async () => {
    expect((await post({})).status).toBe(400);
  });

  it('answers 404 for a game that isn’t there', async () => {
    vi.mocked(getGame).mockResolvedValue(null);
    expect((await post()).status).toBe(404);
  });

  it('says so when the game has no comments and no engine analysis, without asking a model', async () => {
    vi.mocked(getGamesJournal).mockResolvedValue([]);
    vi.mocked(getAnalysis).mockResolvedValue(null);
    const response = await post();
    expect(response.status).toBe(400);
    expect((await response.json()).error).toMatch(/nothing in this game to draw on/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('passes on the AI service’s error', async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 529, text: async () => JSON.stringify({ error: { message: 'Overloaded' } }) });
    const response = await post();
    expect(response.status).toBe(502);
    expect((await response.json()).error).toContain('Overloaded');
  });

  it('says so when the answer can’t be read', async () => {
    fetchMock.mockResolvedValue(claudeReply('Sorry, I cannot help with that.'));
    const response = await post();
    expect(response.status).toBe(502);
    expect((await response.json()).error).toMatch(/could not be read/);
  });

  it('says what is missing for a model from another vendor with no gateway credential', async () => {
    const saved = process.env.AI_GATEWAY_API_KEY;
    delete process.env.AI_GATEWAY_API_KEY;
    const savedOidc = process.env.VERCEL_OIDC_TOKEN;
    delete process.env.VERCEL_OIDC_TOKEN;
    vi.mocked(getSetting).mockImplementation(async (key: string) =>
      key === 'chesscom_username' ? TEST_USERNAME : key === 'ai_model' ? 'deepseek/deepseek-v4-pro' : null);
    try {
      const response = await post();
      expect(response.status).toBe(502);
      expect((await response.json()).error).toMatch(/AI Gateway/);
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      if (saved !== undefined) process.env.AI_GATEWAY_API_KEY = saved;
      if (savedOidc !== undefined) process.env.VERCEL_OIDC_TOKEN = savedOidc;
    }
  });
});
