import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';
import { NextRequest } from 'next/server';
import { gameA, thoughtEntry, moveEntry, analysisA } from '../helpers/fixtures';

vi.mock('@/lib/db', () => ({
  getGame: vi.fn(),
  getGamesJournal: vi.fn(),
  getAnalysis: vi.fn(),
  getSetting: vi.fn(),
  saveAiReview: vi.fn(),
}));

// Stub fetch once at module level so resets are clean across tests.
const fetchMock = vi.fn();
vi.stubGlobal('fetch', fetchMock);

import { GET, POST } from '@/app/api/games/analyze-thinking/route';
import { runThinkingAnalysis } from '@/lib/thinking-analysis-client';
import { getGatewayCatalog, resetModelCatalogCache } from '@/lib/model-catalog-server';
import { getGame, getGamesJournal, getAnalysis, getSetting, saveAiReview } from '@/lib/db';

const mockGetGame = vi.mocked(getGame);
// The route reads only the game's image-free copies, and saves only the review.
const mockGetJournal = vi.mocked(getGamesJournal);
const mockGetAnalysis = vi.mocked(getAnalysis);
const mockGetSetting = vi.mocked(getSetting);
const mockSaveEntry = vi.mocked(saveAiReview);

// ─── Helpers ──────────────────────────────────────────────────────────────────

function makeReq(body: object) {
  return new NextRequest('http://localhost/api/games/analyze-thinking', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

function stubFetchSuccess(text = 'AI analysis of the position.') {
  fetchMock.mockResolvedValue({
    ok: true,
    json: async () => ({ content: [{ text }] }),
    text: async () => '',
  });
}

function stubFetchFailure(status = 500) {
  fetchMock.mockResolvedValue({
    ok: false,
    status,
    text: async () => 'error',
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  fetchMock.mockReset();
  mockSaveEntry.mockResolvedValue(true);
  mockGetSetting.mockImplementation(async (key: string) => {
    if (key === 'chesscom_username') return 'testuser';
    if (key === 'ai_analysis_verbosity') return 'detailed';
    if (key === 'ai_model') return 'claude-sonnet-4-6';
    return null;
  });
});

// ─── Validation ───────────────────────────────────────────────────────────────

describe('POST /api/games/analyze-thinking — validation', () => {
  it('returns 400 when gameId is missing', async () => {
    const res = await POST(makeReq({}));
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/gameId/i);
  });

  it('returns 404 when the game does not exist', async () => {
    mockGetGame.mockResolvedValue(null);
    mockGetJournal.mockResolvedValue([]);
    mockGetAnalysis.mockResolvedValue(null);
    const res = await POST(makeReq({ gameId: 'ghost' }));
    expect(res.status).toBe(404);
  });

  it('returns 404 when no journal entries exist for the game', async () => {
    mockGetGame.mockResolvedValue(gameA);
    mockGetJournal.mockResolvedValue([]); // no entries for this game
    mockGetAnalysis.mockResolvedValue(analysisA);
    const res = await POST(makeReq({ gameId: gameA.id }));
    expect(res.status).toBe(404);
    expect((await res.json()).error).toMatch(/no journal entries/i);
  });
});

// ─── needsEngineAnalysis ──────────────────────────────────────────────────────

describe('POST /api/games/analyze-thinking — needsEngineAnalysis', () => {
  it('returns needsEngineAnalysis:true when no engine analysis and reanalyzeEngine not set', async () => {
    mockGetGame.mockResolvedValue(gameA);
    mockGetJournal.mockResolvedValue([thoughtEntry]);
    mockGetAnalysis.mockResolvedValue(null);
    const res = await POST(makeReq({ gameId: gameA.id }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.needsEngineAnalysis).toBe(true);
  });

  it('does NOT return needsEngineAnalysis when engine analysis exists', async () => {
    mockGetGame.mockResolvedValue(gameA);
    mockGetJournal.mockResolvedValue([{ ...thoughtEntry }]);
    mockGetAnalysis.mockResolvedValue(analysisA);
    stubFetchSuccess();
    const res = await POST(makeReq({ gameId: gameA.id }));
    const body = await res.json();
    expect(body.needsEngineAnalysis).toBeUndefined();
  });
});

// ─── Empty-content skip ───────────────────────────────────────────────────────

describe('POST /api/games/analyze-thinking — empty content skip', () => {
  it('skips the entry and returns success without calling Anthropic', async () => {
    const emptyEntry = { ...thoughtEntry, content: '   ' };
    mockGetGame.mockResolvedValue(gameA);
    mockGetJournal.mockResolvedValue([emptyEntry]);
    mockGetAnalysis.mockResolvedValue(analysisA);
    stubFetchSuccess();

    const res = await POST(makeReq({ gameId: gameA.id, entryIndex: 0 }));
    expect(res.status).toBe(200);
    expect((await res.json()).success).toBe(true);
    // fetch should not have been called for the Anthropic API
    expect(vi.mocked(fetch)).not.toHaveBeenCalled();
  });

  it('does not call saveJournalEntry when skipping an empty entry (early return)', async () => {
    const emptyEntry = { ...thoughtEntry, content: '' };
    mockGetGame.mockResolvedValue(gameA);
    mockGetJournal.mockResolvedValue([emptyEntry]);
    mockGetAnalysis.mockResolvedValue(analysisA);

    await POST(makeReq({ gameId: gameA.id, entryIndex: 0 }));
    // Route returns early for empty content — saveJournalEntry is not reached
    expect(mockSaveEntry).not.toHaveBeenCalled();
  });
});

// ─── aiReview saved on success ────────────────────────────────────────────────

describe('POST /api/games/analyze-thinking — aiReview persistence', () => {
  // Use fresh spread copies each time to prevent the route's `entry.aiReview = ...`
  // mutation from leaking across tests via the shared fixture object.
  beforeEach(() => {
    mockGetGame.mockResolvedValue({ ...gameA });
    mockGetJournal.mockResolvedValue([{ ...thoughtEntry }]);
    mockGetAnalysis.mockResolvedValue({ ...analysisA });
  });

  it('saves aiReview.content on a successful Anthropic response', async () => {
    stubFetchSuccess('Knight on f3 controls key squares.');
    await POST(makeReq({ gameId: gameA.id, entryIndex: 0 }));

    const saved = mockSaveEntry.mock.calls[0][0];
    expect(saved.aiReview).toBeDefined();
    expect(saved.aiReview.content).toBe('Knight on f3 controls key squares.');
  });

  it('aiReview includes model and timestamp', async () => {
    stubFetchSuccess('Some analysis.');
    await POST(makeReq({ gameId: gameA.id, entryIndex: 0 }));

    const saved = mockSaveEntry.mock.calls[0][0];
    expect(saved.aiReview.model).toBe('claude-sonnet-4-6');
    expect(saved.aiReview.timestamp).toBeTruthy();
  });

  it('leaves the entry untouched when Anthropic returns an error', async () => {
    stubFetchFailure();
    await POST(makeReq({ gameId: gameA.id, entryIndex: 0 }));

    expect(mockSaveEntry).not.toHaveBeenCalled();
  });

  it('saves the review by entry id, never the image-free copy it read', async () => {
    stubFetchSuccess('A comment.');
    await POST(makeReq({ gameId: gameA.id, entryIndex: 0 }));

    expect(mockSaveEntry).toHaveBeenCalledOnce();
    expect(Object.keys(mockSaveEntry.mock.calls[0][0]).sort()).toEqual(['aiReview', 'id']);
    expect(mockSaveEntry.mock.calls[0][0].id).toBe(thoughtEntry.id);
  });

  it('reads only this game’s entries, not the whole journal', async () => {
    stubFetchSuccess('A comment.');
    await POST(makeReq({ gameId: gameA.id, entryIndex: 0 }));

    expect(mockGetJournal).toHaveBeenCalledWith([String(gameA.id)]);
  });

  it('reports an entry deleted while it was being analysed', async () => {
    stubFetchSuccess('A comment.');
    mockSaveEntry.mockResolvedValue(false);
    const body = await (await POST(makeReq({ gameId: gameA.id, entryIndex: 0 }))).json();

    expect(body.entryStatus).toBe('failed');
    expect(body.retryable).toBe(false);
    expect(body.error).toMatch(/deleted/);
  });
});

// ─── maxTokens by verbosity ───────────────────────────────────────────────────

describe('POST /api/games/analyze-thinking — maxTokens by verbosity', () => {
  beforeEach(() => {
    mockGetGame.mockResolvedValue(gameA);
    mockGetJournal.mockResolvedValue([thoughtEntry]);
    mockGetAnalysis.mockResolvedValue(analysisA);
    stubFetchSuccess();
  });

  async function getMaxTokensFor(verbosity: string): Promise<number> {
    vi.clearAllMocks();
    fetchMock.mockReset();
    mockGetGame.mockResolvedValue(gameA);
    mockGetJournal.mockResolvedValue([{ ...thoughtEntry }]);
    mockGetAnalysis.mockResolvedValue(analysisA);
    mockSaveEntry.mockResolvedValue(true);
    mockGetSetting.mockImplementation(async (key: string) => {
      if (key === 'ai_analysis_verbosity') return verbosity;
      if (key === 'chesscom_username') return 'testuser';
      if (key === 'ai_model') return 'claude-sonnet-4-6';
      return null;
    });
    stubFetchSuccess();
    await POST(makeReq({ gameId: gameA.id, entryIndex: 0 }));
    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    return body.max_tokens;
  }

  it('uses 300 tokens for brief verbosity', async () => {
    expect(await getMaxTokensFor('brief')).toBe(300);
  });

  it('uses 500 tokens for concise verbosity', async () => {
    expect(await getMaxTokensFor('concise')).toBe(500);
  });

  it('uses 1200 tokens for detailed verbosity', async () => {
    expect(await getMaxTokensFor('detailed')).toBe(1200);
  });

  it('uses 2000 tokens for extensive verbosity', async () => {
    expect(await getMaxTokensFor('extensive')).toBe(2000);
  });

  it('falls back to 500 tokens for an unknown verbosity value', async () => {
    expect(await getMaxTokensFor('turbo')).toBe(500);
  });

  it('uses 1200 tokens when verbosity setting is null (defaults to detailed)', async () => {
    vi.clearAllMocks();
    fetchMock.mockReset();
    mockGetGame.mockResolvedValue(gameA);
    mockGetJournal.mockResolvedValue([{ ...thoughtEntry }]);
    mockGetAnalysis.mockResolvedValue(analysisA);
    mockSaveEntry.mockResolvedValue(true);
    mockGetSetting.mockImplementation(async (key: string) => {
      if (key === 'chesscom_username') return 'testuser';
      if (key === 'ai_model') return 'claude-sonnet-4-6';
      return null; // verbosity not set
    });
    stubFetchSuccess();
    await POST(makeReq({ gameId: gameA.id, entryIndex: 0 }));
    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body.max_tokens).toBe(1200);
  });
});

// ─── Response shape ───────────────────────────────────────────────────────────

describe('POST /api/games/analyze-thinking — response shape', () => {
  beforeEach(() => {
    mockGetGame.mockResolvedValue(gameA);
    mockGetJournal.mockResolvedValue([{ ...thoughtEntry }]);
    mockGetAnalysis.mockResolvedValue(analysisA);
    stubFetchSuccess();
  });

  it('returns success:true, completed, nextEntryIndex, and totalEntries', async () => {
    const res = await POST(makeReq({ gameId: gameA.id, entryIndex: 0 }));
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(typeof body.completed).toBe('boolean');
    expect(typeof body.nextEntryIndex).toBe('number');
    expect(typeof body.totalEntries).toBe('number');
  });

  it('completed is true when processing the last entry', async () => {
    const res = await POST(makeReq({ gameId: gameA.id, entryIndex: 0 }));
    // Only one entry total, so completed should be true
    expect((await res.json()).completed).toBe(true);
  });

  it('completed is false when more entries remain', async () => {
    mockGetJournal.mockResolvedValue([{ ...thoughtEntry }, { ...moveEntry }]);
    const res = await POST(makeReq({ gameId: gameA.id, entryIndex: 0 }));
    expect((await res.json()).completed).toBe(false);
  });

  it('nextEntryIndex is always entryIndex + 1', async () => {
    const res = await POST(makeReq({ gameId: gameA.id, entryIndex: 0 }));
    expect((await res.json()).nextEntryIndex).toBe(1);
  });
});

// ─── Grounding and line verification ─────────────────────────────────────────

// White to move after 1. e4 e5 2. Nf3 Nc6 — matches gameA.pgn.
const RUY_FEN = 'r1bqkbnr/pppp1ppp/2n5/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R w KQkq - 2 3';

const textResponse = (text: string) => ({
  ok: true,
  json: async () => ({ content: [{ type: 'text', text }] }),
  text: async () => '',
});

const requestBody = (callIndex = 0) => JSON.parse(fetchMock.mock.calls[callIndex][1].body);

describe('POST /api/games/analyze-thinking — grounding and line verification', () => {
  beforeEach(() => {
    mockGetGame.mockResolvedValue({ ...gameA });
    mockGetJournal.mockResolvedValue([{ ...thoughtEntry, fen: RUY_FEN, myMove: 'Bb5' }]);
    mockGetAnalysis.mockResolvedValue({ ...analysisA });
  });

  const run = () => POST(makeReq({ gameId: gameA.id, entryIndex: 0 }));
  const savedContent = () => mockSaveEntry.mock.calls[0][0].aiReview.content;

  describe('prompt', () => {
    it('includes verified position facts, the real move history and the marker rules', async () => {
      fetchMock.mockResolvedValue(textResponse('Fine.'));
      await run();

      const prompt = requestBody().messages[0].content;
      expect(prompt).toContain('Verified position facts');
      expect(prompt).toContain('Side to move: White');
      expect(prompt).toContain('Game moves so far:\n1. e4 e5 2. Nf3 Nc6');
      expect(prompt).toContain('[[line: Nxe5 Nxe5 d4]]');
    });

    it('skips grounding when the entry has no FEN', async () => {
      mockGetJournal.mockResolvedValue([{ ...thoughtEntry }]);
      fetchMock.mockResolvedValue(textResponse('Fine.'));
      await run();

      const prompt = requestBody().messages[0].content;
      expect(prompt).not.toContain('Verified position facts');
      expect(prompt).not.toContain('[[line:');
    });

    it('shows the engine best move and main line in SAN instead of UCI', async () => {
      mockGetAnalysis.mockResolvedValue({
        ...analysisA,
        moves: [
          {
            moveNumber: 3,
            color: 'white',
            move: 'Bb5',
            evaluation: 0.3,
            centipawnLoss: 20,
            moveQuality: 'good',
            bestMove: 'f3e5',
            principalVariation: ['f3e5', 'c6e5', 'd2d4'],
          },
        ],
      });
      fetchMock.mockResolvedValue(textResponse('Fine.'));
      await run();

      const prompt = requestBody().messages[0].content;
      expect(prompt).toContain("Engine's best move: Nxe5");
      expect(prompt).toContain("Engine's main line: 3. Nxe5 Nxe5 4. d4");
      expect(prompt).not.toContain('f3e5');
    });
  });

  describe('verification', () => {
    it('resolves legal markers into canonical numbered SAN with a single API call', async () => {
      fetchMock.mockResolvedValue(textResponse('Consider [[line: Bb5 a6 Ba4]] next.'));
      await run();

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(savedContent()).toBe('Consider 3. Bb5 a6 4. Ba4 next.');
    });

    it('keeps a marked move the game already played as history, with no correction call', async () => {
      // Black's last move before this position was 2...Nc6; replayed from here it can't be legal
      fetchMock.mockResolvedValue(textResponse('After [[line: Nc6]] the e5-pawn is defended.'));
      await run();

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(savedContent()).toBe('After 2... Nc6 the e5-pawn is defended.');
    });

    it('names the opponent’s last move in the prompt', async () => {
      fetchMock.mockResolvedValue(textResponse('Fine.'));
      await run();

      expect(requestBody().messages[0].content).toContain('the opponent\'s last move (2... Nc6)');
    });

    it('leaves a response without markers exactly as written', async () => {
      fetchMock.mockResolvedValue(textResponse('A plain analysis.\n\nWith two paragraphs.'));
      await run();

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(savedContent()).toBe('A plain analysis.\n\nWith two paragraphs.');
    });

    it('retries once with a correction when a line is illegal, and saves the corrected text', async () => {
      // The knight on f3 blocks the queen, so Qh5 is illegal here.
      fetchMock
        .mockResolvedValueOnce(textResponse('Try [[line: Qh5]] to hit e5.'))
        .mockResolvedValueOnce(textResponse('Try [[line: Nxe5]] to win a pawn.'));
      await run();

      expect(fetchMock).toHaveBeenCalledTimes(2);

      const retry = requestBody(1);
      expect(retry.messages.map((m: any) => m.role)).toEqual(['user', 'assistant', 'user']);
      expect(retry.messages[0].content).toBe(requestBody(0).messages[0].content);
      expect(retry.messages[1].content).toBe('Try [[line: Qh5]] to hit e5.');
      expect(retry.messages[2].content).toContain('("Qh5") is not legal');
      expect(retry.messages[2].content).toContain('Legal moves there:');

      expect(savedContent()).toBe('Try Nxe5 to win a pawn.');
    });

    it('replaces lines that are still illegal after the retry, and never retries twice', async () => {
      fetchMock
        .mockResolvedValueOnce(textResponse('Try [[line: Qh5]].'))
        .mockResolvedValueOnce(textResponse('Try [[line: Qh5]] again.'));
      await run();

      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(savedContent()).toBe('Try [illegal line removed] again.');
    });

    it('keeps the first result when the retry is worse', async () => {
      fetchMock
        .mockResolvedValueOnce(textResponse('First: [[line: Qh5]].'))
        .mockResolvedValueOnce(textResponse('Second: [[line: Qh5]] and [[line: Qg4]].'));
      await run();

      expect(savedContent()).toBe('First: [illegal line removed].');
    });

    it('keeps the first result with placeholders when the retry call fails', async () => {
      fetchMock
        .mockResolvedValueOnce(textResponse('Try [[line: Qh5]].'))
        .mockResolvedValueOnce({ ok: false, status: 500, text: async () => 'boom' });
      await run();

      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(savedContent()).toBe('Try [illegal line removed].');
    });

    it('accepts a line that starts after the move the player made', async () => {
      // Player played Bb5; the model starts its line with Black's reply.
      fetchMock.mockResolvedValue(textResponse('Then [[line: a6 Ba4]] follows.'));
      await run();

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(savedContent()).toBe('Then 3... a6 4. Ba4 follows.');
    });
  });

  describe('API response handling', () => {
    it('extracts the text block when a thinking block comes first', async () => {
      fetchMock.mockResolvedValue({
        ok: true,
        json: async () => ({
          content: [
            { type: 'thinking', thinking: '' },
            { type: 'text', text: 'The analysis.' },
          ],
        }),
        text: async () => '',
      });
      await run();

      expect(savedContent()).toBe('The analysis.');
    });

    it('joins multiple text blocks', async () => {
      fetchMock.mockResolvedValue({
        ok: true,
        json: async () => ({ content: [{ type: 'text', text: 'Part one. ' }, { type: 'text', text: 'Part two.' }] }),
        text: async () => '',
      });
      await run();

      expect(savedContent()).toBe('Part one. Part two.');
    });
  });

  describe('max_tokens headroom for thinking models', () => {
    async function maxTokensFor(model: string): Promise<number> {
      vi.clearAllMocks();
      fetchMock.mockReset();
      mockGetGame.mockResolvedValue({ ...gameA });
      mockGetJournal.mockResolvedValue([{ ...thoughtEntry }]);
      mockGetAnalysis.mockResolvedValue({ ...analysisA });
      mockSaveEntry.mockResolvedValue(true);
      mockGetSetting.mockImplementation(async (key: string) => {
        if (key === 'chesscom_username') return 'testuser';
        if (key === 'ai_analysis_verbosity') return 'detailed';
        if (key === 'ai_model') return model;
        return null;
      });
      fetchMock.mockResolvedValue(textResponse('Fine.'));
      await run();
      return requestBody().max_tokens;
    }

    it('adds 6000 tokens for models that think by default', async () => {
      expect(await maxTokensFor('claude-sonnet-5')).toBe(7200);
      expect(await maxTokensFor('claude-opus-5-5')).toBe(7200);
      expect(await maxTokensFor('claude-fable-5')).toBe(7200);
      expect(await maxTokensFor('claude-mythos-5')).toBe(7200);
    });

    it('leaves other models at the verbosity limit', async () => {
      expect(await maxTokensFor('claude-opus-4-8')).toBe(1200);
      expect(await maxTokensFor('claude-sonnet-4-6')).toBe(1200);
      expect(await maxTokensFor('claude-haiku-4-5')).toBe(1200);
    });
  });
});

// ─── Reporting what happened to each entry ───────────────────────────────────
//
// The client analyses one entry per request. A failed AI call used to come back
// as a plain success, so a move could end up with no comment and nothing said
// so. Every response now carries entryStatus (and the reason when it failed).

describe('POST /api/games/analyze-thinking — entry outcome', () => {
  beforeEach(() => {
    mockGetGame.mockResolvedValue({ ...gameA });
    mockGetJournal.mockResolvedValue([{ ...thoughtEntry }]);
    mockGetAnalysis.mockResolvedValue({ ...analysisA });
  });

  const run = (entryIndex = 0) => POST(makeReq({ gameId: gameA.id, entryIndex }));

  const failureResponse = (status: number, body: unknown = 'error') => ({
    ok: false,
    status,
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  });

  it('reports "analyzed" when the AI comment was produced', async () => {
    fetchMock.mockResolvedValue(textResponse('A comment.'));
    const body = await (await run()).json();

    expect(body.success).toBe(true);
    expect(body.entryStatus).toBe('analyzed');
    expect(body.error).toBeUndefined();
  });

  it('reports "skipped" for an entry with no text to analyse', async () => {
    mockGetJournal.mockResolvedValue([{ ...thoughtEntry, content: '  ' }]);
    const body = await (await run()).json();

    expect(body.entryStatus).toBe('skipped');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([429, 500, 502, 529])('reports a %i from the AI service as a retryable failure', async status => {
    fetchMock.mockResolvedValue(failureResponse(status));
    const body = await (await run()).json();

    expect(body.success).toBe(true); // the request itself worked; the client reads entryStatus
    expect(body.entryStatus).toBe('failed');
    expect(body.retryable).toBe(true);
    expect(body.error).toContain(String(status));
    expect(mockSaveEntry).not.toHaveBeenCalled();
  });

  it.each([400, 401, 404])('reports a %i as a failure retrying cannot fix, with the service’s reason', async status => {
    fetchMock.mockResolvedValue(failureResponse(status, { error: { message: 'model: claude-nope not found' } }));
    const body = await (await run()).json();

    expect(body.entryStatus).toBe('failed');
    expect(body.retryable).toBe(false);
    expect(body.error).toContain(String(status));
    expect(body.error).toContain('model: claude-nope not found');
  });

  it('reports a network error as a retryable failure', async () => {
    fetchMock.mockRejectedValue(new Error('fetch failed'));
    const body = await (await run()).json();

    expect(body.entryStatus).toBe('failed');
    expect(body.retryable).toBe(true);
    expect(body.error).toContain('fetch failed');
  });

  it('reports a timed-out AI call as not worth retrying, and says what to do', async () => {
    fetchMock.mockRejectedValue(Object.assign(new Error('The operation timed out'), { name: 'TimeoutError' }));
    const body = await (await run()).json();

    expect(body.entryStatus).toBe('failed');
    expect(body.retryable).toBe(false);
    expect(body.error).toMatch(/^The AI request timed out after \d+s; try a lower reasoning effort or a faster model in Settings$/);
  });

  it('gives the AI call nearly five minutes', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    fetchMock.mockResolvedValue(textResponse('A comment.'));
    await run();
    const [ms] = timeout.mock.calls[0];
    expect(ms).toBeGreaterThan(280_000);
    expect(ms).toBeLessThanOrEqual(290_000);
    timeout.mockRestore();
  });

  it('puts a deadline on the AI call so a hung request cannot outlive the function', async () => {
    fetchMock.mockResolvedValue(textResponse('A comment.'));
    await run();

    expect(fetchMock.mock.calls[0][1].signal).toBeInstanceOf(AbortSignal);
  });

  it('leaves a failed entry as it was and keeps the run going', async () => {
    fetchMock.mockResolvedValue(failureResponse(529));
    mockGetJournal.mockResolvedValue([{ ...thoughtEntry }, { ...moveEntry }]);
    const body = await (await run(0)).json();

    expect(mockSaveEntry).not.toHaveBeenCalled();
    expect(body.completed).toBe(false);
    expect(body.nextEntryIndex).toBe(1);
  });
});

// ─── Stable entry order ──────────────────────────────────────────────────────
//
// entryIndex is a position in a list rebuilt from Redis on every request, so
// the order has to be identical each time or entries get skipped / repeated.

describe('POST /api/games/analyze-thinking — entry order', () => {
  const early = { ...thoughtEntry, id: 1, timestamp: '2026-03-10T10:00:00.000', content: 'first' };
  const middle = { ...thoughtEntry, id: 2, timestamp: '2026-03-10T11:00:00.000', content: 'second' };
  const late = { ...thoughtEntry, id: 3, timestamp: '2026-03-10T12:00:00.000', content: 'third' };

  beforeEach(() => {
    mockGetGame.mockResolvedValue({ ...gameA });
    mockGetAnalysis.mockResolvedValue({ ...analysisA });
    fetchMock.mockResolvedValue(textResponse('A comment.'));
  });

  const analysedIds = async (journal: any[]) => {
    const ids: number[] = [];
    for (let entryIndex = 0; entryIndex < journal.length; entryIndex++) {
      mockSaveEntry.mockClear();
      mockGetJournal.mockResolvedValue(journal.map(e => ({ ...e })));
      await POST(makeReq({ gameId: gameA.id, entryIndex }));
      ids.push(mockSaveEntry.mock.calls[0][0].id);
    }
    return ids;
  };

  it('walks the entries oldest-first regardless of the order Redis returns them in', async () => {
    expect(await analysedIds([late, early, middle])).toEqual([1, 2, 3]);
    expect(await analysedIds([middle, late, early])).toEqual([1, 2, 3]);
  });

  it('visits every entry exactly once even if the stored order differs between requests', async () => {
    const orders = [[late, early, middle], [early, middle, late], [middle, early, late]];
    const visited: number[] = [];
    for (let entryIndex = 0; entryIndex < 3; entryIndex++) {
      mockSaveEntry.mockClear();
      mockGetJournal.mockResolvedValue(orders[entryIndex].map(e => ({ ...e })));
      await POST(makeReq({ gameId: gameA.id, entryIndex }));
      visited.push(mockSaveEntry.mock.calls[0][0].id);
    }
    expect([...visited].sort()).toEqual([1, 2, 3]);
  });

  it('breaks timestamp ties by id', async () => {
    const a = { ...early, id: 10 };
    const b = { ...early, id: 5 };
    expect(await analysedIds([a, b])).toEqual([5, 10]);
  });

  it('leaves out questions written after the game for blog readers: there is no thinking from the game to review', async () => {
    const question = { ...thoughtEntry, id: 9, timestamp: '2026-03-10T10:30:00.000', content: 'What did I play?', addedAfterGame: true };
    mockGetJournal.mockResolvedValue([{ ...late }, { ...question }, { ...early }]);
    const ids: number[] = [];
    for (let entryIndex = 0; entryIndex < 3; entryIndex++) {
      mockSaveEntry.mockClear();
      await POST(makeReq({ gameId: gameA.id, entryIndex }));
      ids.push(...mockSaveEntry.mock.calls.map(call => call[0].id));
    }
    expect(ids).toEqual([1, 3]);
    const counted = await GET(new NextRequest(`http://localhost/api/games/analyze-thinking?gameId=${gameA.id}`));
    expect((await counted.json()).total).toBe(2);
  });

  it('treats an index past the end as finished instead of failing', async () => {
    mockGetJournal.mockResolvedValue([{ ...early }]);
    const res = await POST(makeReq({ gameId: gameA.id, entryIndex: 7 }));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.completed).toBe(true);
    expect(body.entryStatus).toBe('skipped');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

// ─── Time budget ─────────────────────────────────────────────────────────────

describe('POST /api/games/analyze-thinking — time budget', () => {
  const RUY_FEN = 'r1bqkbnr/pppp1ppp/2n5/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R w KQkq - 2 3';

  beforeEach(() => {
    mockGetGame.mockResolvedValue({ ...gameA });
    mockGetJournal.mockResolvedValue([{ ...thoughtEntry, fen: RUY_FEN, myMove: 'Bb5' }]);
    mockGetAnalysis.mockResolvedValue({ ...analysisA });
  });

  it('skips the verification retry when too little time is left, keeping the first answer', async () => {
    let now = 1_000_000;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      // The first AI call "takes" 285 s of the 290 s budget; Qh5 is illegal here.
      fetchMock.mockResolvedValue({
        ok: true,
        json: async () => {
          now += 285_000;
          return { content: [{ type: 'text', text: 'Try [[line: Qh5]].' }] };
        },
        text: async () => '',
      });

      const body = await (await POST(makeReq({ gameId: gameA.id, entryIndex: 0 }))).json();

      expect(fetchMock).toHaveBeenCalledTimes(1); // no correction retry
      expect(body.entryStatus).toBe('analyzed');
      expect(mockSaveEntry.mock.calls[0][0].aiReview.content).toBe('Try [illegal line removed].');
    } finally {
      clock.mockRestore();
    }
  });

  it('still does the verification retry after a slow first answer, with time to spare', async () => {
    let now = 1_000_000;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      // 4½ minutes for the first answer still leaves 20 s of the 290 s budget.
      fetchMock
        .mockResolvedValueOnce({
          ok: true,
          json: async () => {
            now += 270_000;
            return { content: [{ type: 'text', text: 'Try [[line: Qh5]].' }] };
          },
          text: async () => '',
        })
        .mockResolvedValueOnce(textResponse('Try [[line: Nxe5]].'));

      await POST(makeReq({ gameId: gameA.id, entryIndex: 0 }));

      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(mockSaveEntry.mock.calls[0][0].aiReview.content).toBe('Try Nxe5.');
    } finally {
      clock.mockRestore();
    }
  });

  it('still does the verification retry when there is plenty of time', async () => {
    fetchMock
      .mockResolvedValueOnce(textResponse('Try [[line: Qh5]].'))
      .mockResolvedValueOnce(textResponse('Try [[line: Nxe5]].'));

    await POST(makeReq({ gameId: gameA.id, entryIndex: 0 }));

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(mockSaveEntry.mock.calls[0][0].aiReview.content).toBe('Try Nxe5.');
  });
});

// ─── Client and server together ──────────────────────────────────────────────
//
// The client (lib/thinking-analysis-client.ts) and this route are written
// separately, so unit tests on each side alone would not notice a mismatched
// field name. Here the real client drives the real route, and only the AI
// service itself misbehaves.

describe('analyze-thinking — real client driving the real route', () => {
  const entries = [
    { ...thoughtEntry, id: 1, timestamp: '2026-03-10T10:00:00.000', content: 'first' },
    { ...thoughtEntry, id: 2, timestamp: '2026-03-10T11:00:00.000', content: 'second' },
    { ...thoughtEntry, id: 3, timestamp: '2026-03-10T12:00:00.000', content: '' }, // nothing to analyse
    { ...thoughtEntry, id: 4, timestamp: '2026-03-10T13:00:00.000', content: 'fourth' },
  ];

  /** The client's fetch, answered by the real route instead of the network. */
  const fetchViaRoute = async (url: unknown, init?: RequestInit) =>
    (await POST(
      new NextRequest(`http://localhost${url}`, { method: 'POST', headers: init?.headers, body: init?.body as string })
    )) as unknown as Response;

  beforeEach(() => {
    mockGetGame.mockResolvedValue({ ...gameA });
    mockGetAnalysis.mockResolvedValue({ ...analysisA });
    mockGetJournal.mockImplementation(async () => entries.map(e => ({ ...e })));
  });

  const sleep = vi.fn(async (_ms: number) => {});

  const savedEntries = () => new Map(mockSaveEntry.mock.calls.map(([entry]) => [entry.id, entry]));

  it('comments every entry it can, retries a transient AI failure, and reports the one that cannot work', async () => {
    let secondEntryAttempts = 0;
    fetchMock.mockImplementation(async (_url: string, init: RequestInit) => {
      const prompt: string = JSON.parse(init.body as string).messages[0].content;
      if (prompt.includes('"first"')) return textResponse('Comment 1');
      if (prompt.includes('"second"')) {
        secondEntryAttempts++;
        // Overloaded the first time, fine the second.
        return secondEntryAttempts === 1
          ? { ok: false, status: 529, text: async () => JSON.stringify({ error: { message: 'Overloaded' } }) }
          : textResponse('Comment 2');
      }
      // Entry 4: a permanent problem — retrying cannot help.
      return { ok: false, status: 400, text: async () => JSON.stringify({ error: { message: 'bad model' } }) };
    });

    const result = await runThinkingAnalysis({ gameId: gameA.id, fetchFn: fetchViaRoute as typeof fetch, sleepFn: sleep });

    expect(result).toEqual({
      total: 4,
      analyzed: 2,
      skipped: 1,
      failures: [{ index: 3, error: expect.stringContaining('bad model') }],
    });

    const saved = savedEntries();
    expect(saved.get(1)!.aiReview.content).toBe('Comment 1');
    expect(saved.get(2)!.aiReview.content).toBe('Comment 2'); // got there on the retry
    expect(saved.has(3)).toBe(false); // skipped: the route returns before touching an empty entry
    expect(saved.has(4)).toBe(false); // failed: left as it was, and reported rather than silent

    // 1 (first) + 2 (second: 529, then ok) + 0 (skipped) + 1 (fourth: 400, not retried)
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it('a retry pass fills in only the entry that was missing', async () => {
    fetchMock.mockResolvedValue(textResponse('Late comment'));

    const retry = await runThinkingAnalysis({
      gameId: gameA.id,
      indices: [3],
      fetchFn: fetchViaRoute as typeof fetch,
      sleepFn: sleep,
    });

    expect(retry).toEqual({ total: 4, analyzed: 1, skipped: 0, failures: [] });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(savedEntries().get(4)!.aiReview.content).toBe('Late comment');
  });

  it('carries on past an entry whose request keeps failing, instead of abandoning the rest', async () => {
    // Redis hiccup on the third request only: the route answers 500 with JSON.
    let requests = 0;
    mockGetJournal.mockImplementation(async () => {
      requests++;
      if (requests >= 3 && requests <= 5) throw new Error('Command timed out');
      return entries.map(e => ({ ...e }));
    });
    fetchMock.mockResolvedValue(textResponse('A comment.'));

    const result = await runThinkingAnalysis({ gameId: gameA.id, fetchFn: fetchViaRoute as typeof fetch, sleepFn: sleep, concurrency: 1 });

    // Requests 3–5 are the three attempts at entry index 2 (the empty one). It is
    // reported as failed, and entry 4 is still analysed afterwards.
    expect(result.failures.map(f => f.index)).toEqual([2]);
    expect(result.analyzed).toBe(3);
    expect(savedEntries().get(4)!.aiReview.content).toBe('A comment.');
  });
});

// ─── Replies cut off at the token limit ──────────────────────────────────────
//
// The model list now updates itself, so a model released tomorrow may think by
// default (and spend max_tokens on thinking) without being named in the route.
// The route reacts to a truncated reply instead of trying to predict it.

describe('POST /api/games/analyze-thinking — cut-off replies', () => {
  const RUY_FEN = 'r1bqkbnr/pppp1ppp/2n5/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R w KQkq - 2 3';
  const FUTURE_MODEL = 'claude-sonnet-9'; // not known to the route

  const cutOff = (text: string) => ({
    ok: true,
    json: async () => ({ content: [{ type: 'text', text }], stop_reason: 'max_tokens' }),
    text: async () => '',
  });

  const useModel = (model: string) =>
    mockGetSetting.mockImplementation(async (key: string) => {
      if (key === 'chesscom_username') return 'testuser';
      if (key === 'ai_analysis_verbosity') return 'detailed';
      if (key === 'ai_model') return model;
      return null;
    });

  const run = () => POST(makeReq({ gameId: gameA.id, entryIndex: 0 }));

  beforeEach(() => {
    mockGetGame.mockResolvedValue({ ...gameA });
    mockGetJournal.mockResolvedValue([{ ...thoughtEntry }]);
    mockGetAnalysis.mockResolvedValue({ ...analysisA });
    useModel(FUTURE_MODEL);
  });

  it('asks again once with extra room when a reply is cut off', async () => {
    fetchMock
      .mockResolvedValueOnce(cutOff('The player considered e4 and'))
      .mockResolvedValueOnce(textResponse('The player considered e4 and rightly played it.'));

    const body = await (await run()).json();

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(requestBody(0).max_tokens).toBe(1200);
    expect(requestBody(1).max_tokens).toBe(7200); // 1200 + 6000 of room to think
    expect(body.entryStatus).toBe('analyzed');
    expect(mockSaveEntry.mock.calls[0][0].aiReview.content).toBe('The player considered e4 and rightly played it.');
  });

  it('does not ask again when the reply finished normally', async () => {
    fetchMock.mockResolvedValue(textResponse('A complete analysis.'));
    await run();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('does not ask again for models that already get the extra room', async () => {
    useModel('claude-sonnet-5');
    fetchMock.mockResolvedValue(cutOff('Still cut off'));

    await run();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(requestBody(0).max_tokens).toBe(7200);
    expect(mockSaveEntry.mock.calls[0][0].aiReview.content).toBe('Still cut off');
  });

  it('keeps the cut-off reply, still counted as analysed, if the bigger request fails', async () => {
    fetchMock
      .mockResolvedValueOnce(cutOff('Half an analysis'))
      .mockResolvedValueOnce({ ok: false, status: 529, text: async () => 'overloaded' });

    const body = await (await run()).json();

    expect(body.entryStatus).toBe('analyzed');
    expect(mockSaveEntry.mock.calls[0][0].aiReview.content).toBe('Half an analysis');
  });

  it('does not ask again when too little time is left', async () => {
    let now = 1_000_000;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      fetchMock.mockResolvedValue({
        ok: true,
        json: async () => {
          now += 285_000;
          return { content: [{ type: 'text', text: 'Cut off' }], stop_reason: 'max_tokens' };
        },
        text: async () => '',
      });

      await run();

      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      clock.mockRestore();
    }
  });

  it('carries the larger budget into the move-correction retry that follows', async () => {
    mockGetJournal.mockResolvedValue([{ ...thoughtEntry, fen: RUY_FEN, myMove: 'Bb5' }]);
    fetchMock
      .mockResolvedValueOnce(cutOff('Try [[line: Qh5]]')) // cut off…
      .mockResolvedValueOnce(textResponse('Try [[line: Qh5]] now.')) // …complete, but Qh5 is illegal here
      .mockResolvedValueOnce(textResponse('Try [[line: Nxe5]] now.')); // the correction

    await run();

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(requestBody(2).max_tokens).toBe(7200);
    expect(mockSaveEntry.mock.calls[0][0].aiReview.content).toBe('Try Nxe5 now.');
  });

  // A thinking model can spend the whole budget reasoning and give no answer.
  describe('with no answer at all', () => {
    const THINKER = 'claude-sonnet-5'; // gets the headroom up front: 1200 + 6000

    beforeEach(() => useModel(THINKER));

    it('asks once more with twice the room, and saves that answer', async () => {
      fetchMock.mockResolvedValueOnce(cutOff('')).mockResolvedValueOnce(textResponse('At last, a comment.'));

      const body = await (await run()).json();

      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(requestBody(0).max_tokens).toBe(7200);
      expect(requestBody(1).max_tokens).toBe(14400);
      expect(body.entryStatus).toBe('analyzed');
      expect(mockSaveEntry.mock.calls[0][0].aiReview.content).toBe('At last, a comment.');
    });

    it('never saves an empty review, and says why', async () => {
      fetchMock.mockResolvedValue(cutOff('  \n'));

      const body = await (await run()).json();

      expect(fetchMock).toHaveBeenCalledTimes(2); // asked again once, not more
      expect(mockSaveEntry).not.toHaveBeenCalled();
      expect(body.entryStatus).toBe('failed');
      expect(body.retryable).toBe(false);
      expect(body.error).toBe(
        'The model spent its whole budget of 14400 tokens thinking and gave no answer; ' +
          'try a lower reasoning effort or another model in Settings'
      );
    });

    it('does not ask again when too little time is left', async () => {
      let now = 1_000_000;
      const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
      try {
        fetchMock.mockResolvedValue({
          ok: true,
          json: async () => {
            now += 285_000;
            return { content: [], stop_reason: 'max_tokens' };
          },
          text: async () => '',
        });

        const body = await (await run()).json();

        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(body.error).toMatch(/whole budget of 7200 tokens/);
        expect(mockSaveEntry).not.toHaveBeenCalled();
      } finally {
        clock.mockRestore();
      }
    });

    it('reports the second attempt’s own error if it fails', async () => {
      fetchMock
        .mockResolvedValueOnce(cutOff(''))
        .mockRejectedValueOnce(Object.assign(new Error('The operation timed out'), { name: 'TimeoutError' }));

      const body = await (await run()).json();

      expect(body.error).toMatch(/^The AI request timed out/);
      expect(mockSaveEntry).not.toHaveBeenCalled();
    });

    it('treats an empty answer that was not cut off as a failure worth retrying', async () => {
      fetchMock.mockResolvedValue(textResponse(''));

      const body = await (await run()).json();

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(body.entryStatus).toBe('failed');
      expect(body.retryable).toBe(true);
      expect(body.error).toBe('The model returned an empty answer');
      expect(mockSaveEntry).not.toHaveBeenCalled();
    });
  });

  describe('a correction that is worse than the first answer', () => {
    beforeEach(() => {
      useModel('claude-sonnet-5');
      mockGetJournal.mockResolvedValue([{ ...thoughtEntry, fen: RUY_FEN, myMove: 'Bb5' }]);
    });

    it('keeps the first answer when the correction is empty', async () => {
      fetchMock
        .mockResolvedValueOnce(textResponse('Try [[line: Qh5]] now.')) // Qh5 is illegal here
        .mockResolvedValueOnce(textResponse(''));

      await run();

      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(mockSaveEntry.mock.calls[0][0].aiReview.content).toBe('Try [illegal line removed] now.');
    });

    it('keeps the first answer when the correction is cut off', async () => {
      fetchMock
        .mockResolvedValueOnce(textResponse('Try [[line: Qh5]] now, and the plan is clear.'))
        .mockResolvedValueOnce(cutOff('Try'));

      await run();

      expect(mockSaveEntry.mock.calls[0][0].aiReview.content).toBe(
        'Try [illegal line removed] now, and the plan is clear.'
      );
    });

    it('takes a cut-off correction when the first answer was cut off too', async () => {
      fetchMock
        .mockResolvedValueOnce(cutOff('Try [[line: Qh5]] and'))
        .mockResolvedValueOnce(cutOff('Try [[line: Nxe5]] and'));

      await run();

      expect(mockSaveEntry.mock.calls[0][0].aiReview.content).toBe('Try Nxe5 and');
    });
  });
});

// ─── Other vendors' models, through Vercel AI Gateway ────────────────────────

describe('POST /api/games/analyze-thinking — models through AI Gateway', () => {
  const RUY_FEN = 'r1bqkbnr/pppp1ppp/2n5/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R w KQkq - 2 3';
  const GEMINI = 'google/gemini-4-neon';

  const chatReply = (content: string, finish_reason = 'stop') => ({
    ok: true,
    status: 200,
    json: async () => ({ choices: [{ message: { role: 'assistant', content }, finish_reason }] }),
    text: async () => '',
  });

  const ENV_KEYS = ['AI_GATEWAY_API_KEY', 'VERCEL_OIDC_TOKEN'] as const;
  const savedEnv: Record<string, string | undefined> = {};

  const useModel = (model: string) =>
    mockGetSetting.mockImplementation(async (key: string) => {
      if (key === 'chesscom_username') return 'testuser';
      if (key === 'ai_analysis_verbosity') return 'detailed';
      if (key === 'ai_model') return model;
      return null;
    });

  const run = (headers: Record<string, string> = {}) =>
    POST(
      new NextRequest('http://localhost/api/games/analyze-thinking', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify({ gameId: gameA.id, entryIndex: 0 }),
      })
    );

  const call = (i = 0) => ({
    url: String(fetchMock.mock.calls[i][0]),
    headers: fetchMock.mock.calls[i][1].headers,
    body: JSON.parse(fetchMock.mock.calls[i][1].body),
  });

  beforeEach(async () => {
    for (const key of ENV_KEYS) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
    // Have the gateway's model list cached already, so that only chat calls are counted below
    resetModelCatalogCache();
    fetchMock.mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ data: [{ id: GEMINI, owned_by: 'google', type: 'language' }] }) });
    await getGatewayCatalog();
    fetchMock.mockReset();
    mockGetGame.mockResolvedValue({ ...gameA });
    mockGetJournal.mockResolvedValue([{ ...thoughtEntry }]);
    mockGetAnalysis.mockResolvedValue({ ...analysisA });
    useModel(GEMINI);
  });
  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
    resetModelCatalogCache();
  });

  it('sends the request to the gateway with the credential, and saves the answer under the model id', async () => {
    process.env.AI_GATEWAY_API_KEY = 'gw-key';
    fetchMock.mockResolvedValue(chatReply('Gemini thinks your plan was sound.'));

    const body = await (await run()).json();

    expect(fetchMock).toHaveBeenCalledOnce();
    const { url, headers, body: sent } = call();
    expect(url).toBe('https://ai-gateway.vercel.sh/v1/chat/completions');
    expect(headers.Authorization).toBe('Bearer gw-key');
    expect(headers['x-api-key']).toBeUndefined(); // the Anthropic key never goes to the gateway
    expect(sent.model).toBe(GEMINI);
    expect(sent.messages).toHaveLength(1);
    expect(sent.messages[0].role).toBe('user');
    expect(sent.messages[0].content).toContain(thoughtEntry.content);
    expect(body.entryStatus).toBe('analyzed');
    expect(mockSaveEntry.mock.calls[0][0].aiReview).toMatchObject({
      content: 'Gemini thinks your plan was sound.',
      model: GEMINI,
    });
  });

  it('gives gateway models room to think on top of the verbosity limit', async () => {
    process.env.AI_GATEWAY_API_KEY = 'gw-key';
    fetchMock.mockResolvedValue(chatReply('Fine.'));
    await run();
    expect(call().body.max_tokens).toBe(17200); // 1200 (detailed) + 16000
  });

  it('uses the token Vercel adds to the request when there is no key', async () => {
    fetchMock.mockResolvedValue(chatReply('Fine.'));
    await run({ 'x-vercel-oidc-token': 'oidc-from-vercel' });
    expect(call().headers.Authorization).toBe('Bearer oidc-from-vercel');
  });

  it('uses the pulled local token in development', async () => {
    process.env.VERCEL_OIDC_TOKEN = 'local-oidc';
    fetchMock.mockResolvedValue(chatReply('Fine.'));
    await run();
    expect(call().headers.Authorization).toBe('Bearer local-oidc');
  });

  it('fails the entry clearly, without calling anything, when there is no gateway credential', async () => {
    const body = await (await run()).json();

    expect(fetchMock).not.toHaveBeenCalled();
    expect(body.entryStatus).toBe('failed');
    expect(body.retryable).toBe(false);
    expect(body.error).toMatch(/Vercel AI Gateway.*AI_GATEWAY_API_KEY/);
    expect(mockSaveEntry).not.toHaveBeenCalled(); // left as it was, like any failed entry
  });

  it('reports running out of gateway credit as a failure not worth retrying', async () => {
    process.env.AI_GATEWAY_API_KEY = 'gw-key';
    fetchMock.mockResolvedValue({
      ok: false,
      status: 402,
      text: async () => JSON.stringify({ error: { message: 'No positive credit balance' } }),
    });

    const body = await (await run()).json();

    expect(body).toMatchObject({ entryStatus: 'failed', retryable: false });
    expect(body.error).toContain('No positive credit balance');
    expect(body.error).toContain('Vercel dashboard');
  });

  it('reports a gateway rate limit as worth retrying', async () => {
    process.env.AI_GATEWAY_API_KEY = 'gw-key';
    fetchMock.mockResolvedValue({ ok: false, status: 429, text: async () => 'slow down' });

    const body = await (await run()).json();
    expect(body).toMatchObject({ entryStatus: 'failed', retryable: true });
  });

  it('sends the move-correction retry through the gateway too', async () => {
    process.env.AI_GATEWAY_API_KEY = 'gw-key';
    mockGetJournal.mockResolvedValue([{ ...thoughtEntry, fen: RUY_FEN, myMove: 'Bb5' }]);
    fetchMock
      .mockResolvedValueOnce(chatReply('Try [[line: Qh5]] to hit e5.')) // Qh5 is illegal here
      .mockResolvedValueOnce(chatReply('Try [[line: Nxe5]] to win a pawn.'));

    await run();

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(call(1).url).toBe('https://ai-gateway.vercel.sh/v1/chat/completions');
    expect(call(1).body.messages.map((m: { role: string }) => m.role)).toEqual(['user', 'assistant', 'user']);
    expect(call(1).body.max_tokens).toBe(17200);
    expect(mockSaveEntry.mock.calls[0][0].aiReview.content).toBe('Try Nxe5 to win a pawn.');
  });

  it('keeps a cut-off gateway answer without asking again (it already had the extra room)', async () => {
    process.env.AI_GATEWAY_API_KEY = 'gw-key';
    fetchMock.mockResolvedValue(chatReply('Cut off mid', 'length'));

    const body = await (await run()).json();

    expect(fetchMock).toHaveBeenCalledOnce();
    expect(body.entryStatus).toBe('analyzed');
    expect(mockSaveEntry.mock.calls[0][0].aiReview.content).toBe('Cut off mid');
  });

  it('still sends Claude models straight to Anthropic, even with a gateway credential', async () => {
    process.env.AI_GATEWAY_API_KEY = 'gw-key';
    useModel('claude-sonnet-5');
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ content: [{ text: 'Fine.' }] }), text: async () => '' });

    await run({ 'x-vercel-oidc-token': 'oidc' });

    expect(call().url).toBe('https://api.anthropic.com/v1/messages');
    expect(call().headers.Authorization).toBeUndefined();
  });
});

// ─── Reasoning effort ────────────────────────────────────────────────────────

describe('POST /api/games/analyze-thinking — reasoning effort', () => {
  const CHAT_URL = 'https://ai-gateway.vercel.sh/v1/chat/completions';
  const MODELS_URL = 'https://ai-gateway.vercel.sh/v1/models';
  const ANTHROPIC_URL = 'https://api.anthropic.com/v1/messages';

  const gatewayEntry = (id: string, efforts?: string[], maxTokens = 384_000) => ({
    id,
    owned_by: id.split('/')[0],
    name: id,
    type: 'language',
    released: 1_790_000_000,
    modalities: { output: ['text'] },
    pricing: { input: '0.000001', output: '0.000002' },
    max_tokens: maxTokens,
    ...(efforts ? { reasoning_options: [{ type: 'effort', values: efforts }] } : {}),
  });
  const GATEWAY_LIST = {
    data: [
      gatewayEntry('minimax/minimax-m4', ['low', 'medium', 'high', 'xhigh', 'max']),
      gatewayEntry('moonshotai/kimi-k3.1-pro', ['low', 'high', 'max']),
      gatewayEntry('mistral/ministral-14b'),
      gatewayEntry('deepseek/deepseek-v3.2', ['low', 'medium', 'high'], 8_000),
    ],
  };

  const savedKey = process.env.AI_GATEWAY_API_KEY;

  const useSettings = (model: string, effort: string | null) =>
    mockGetSetting.mockImplementation(async (key: string) => {
      if (key === 'chesscom_username') return 'testuser';
      if (key === 'ai_analysis_verbosity') return 'detailed';
      if (key === 'ai_model') return model;
      if (key === 'ai_reasoning_effort') return effort;
      return null;
    });

  /** Answers by URL: the gateway's model list, its chat endpoint and Anthropic's. */
  function serve({ modelsFail = false } = {}) {
    fetchMock.mockImplementation(async (url: unknown) => {
      const json = (body: unknown) => ({ ok: true, status: 200, json: async () => body, text: async () => '' });
      if (url === MODELS_URL) {
        if (modelsFail) throw new TypeError('fetch failed');
        return json(GATEWAY_LIST);
      }
      if (url === CHAT_URL) return json({ choices: [{ message: { content: 'Fine.' }, finish_reason: 'stop' }] });
      if (url === ANTHROPIC_URL) return json({ content: [{ type: 'text', text: 'Fine.' }] });
      throw new Error(`unexpected fetch ${url}`);
    });
  }

  const sent = (url: string) => {
    const match = fetchMock.mock.calls.find(([u]) => u === url);
    return match ? JSON.parse(match[1].body) : undefined;
  };
  const run = () => POST(makeReq({ gameId: gameA.id, entryIndex: 0 }));

  beforeEach(() => {
    resetModelCatalogCache();
    process.env.AI_GATEWAY_API_KEY = 'gw-key';
    mockGetGame.mockResolvedValue({ ...gameA });
    mockGetJournal.mockResolvedValue([{ ...thoughtEntry }]);
    mockGetAnalysis.mockResolvedValue({ ...analysisA });
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    if (savedKey === undefined) delete process.env.AI_GATEWAY_API_KEY;
    else process.env.AI_GATEWAY_API_KEY = savedKey;
    resetModelCatalogCache();
  });

  it('asks a Claude model that accepts it for the chosen effort', async () => {
    useSettings('claude-sonnet-5', 'low');
    serve();
    await run();
    expect(sent(ANTHROPIC_URL).output_config).toEqual({ effort: 'low' });
    expect(fetchMock.mock.calls.some(([u]) => u === MODELS_URL)).toBe(false); // no need to look anything up
  });

  it('does not send an effort to an older Claude model, which would reject it', async () => {
    useSettings('claude-haiku-4-5', 'low');
    serve();
    const body = await (await run()).json();
    expect(sent(ANTHROPIC_URL)).not.toHaveProperty('output_config');
    expect(body.entryStatus).toBe('analyzed');
  });

  it('leaves the effort to the model when none is chosen', async () => {
    useSettings('minimax/minimax-m4', '');
    serve();
    await run();
    expect(sent(CHAT_URL)).not.toHaveProperty('reasoning');
  });

  it('sends a gateway model the chosen level when it has it', async () => {
    useSettings('minimax/minimax-m4', 'low');
    serve();
    await run();
    expect(sent(CHAT_URL).reasoning).toEqual({ effort: 'low' });
  });

  it('sends a gateway model the nearest level it has', async () => {
    useSettings('moonshotai/kimi-k3.1-pro', 'medium');
    serve();
    await run();
    expect(sent(CHAT_URL).reasoning).toEqual({ effort: 'low' });
  });

  it('sends no effort to a gateway model without levels', async () => {
    useSettings('mistral/ministral-14b', 'low');
    serve();
    await run();
    expect(sent(CHAT_URL)).not.toHaveProperty('reasoning');
  });

  it('still analyses, at the model’s default, when the gateway list cannot be fetched', async () => {
    useSettings('minimax/minimax-m4', 'low');
    serve({ modelsFail: true });
    const body = await (await run()).json();
    expect(sent(CHAT_URL)).not.toHaveProperty('reasoning');
    expect(body.entryStatus).toBe('analyzed');
  });

  it('looks the gateway list up once, not for every entry', async () => {
    useSettings('minimax/minimax-m4', 'high');
    serve();
    await run();
    await run();
    expect(fetchMock.mock.calls.filter(([u]) => u === MODELS_URL)).toHaveLength(1);
    expect(fetchMock.mock.calls.filter(([u]) => u === CHAT_URL)).toHaveLength(2);
  });

  it('ignores a saved value that is not one of the levels offered', async () => {
    useSettings('claude-sonnet-5', 'max');
    serve();
    await run();
    expect(sent(ANTHROPIC_URL)).not.toHaveProperty('output_config');
  });

  // Room to think on top of the verbosity limit (1200 for "detailed"), scaled
  // by the effort the model is actually sent.
  describe('thinking room', () => {
    it.each([
      ['low', 1200 + 4000],
      ['medium', 1200 + 6000],
      ['high', 1200 + 12000],
      ['', 1200 + 6000], // the model's default
    ])('gives a thinking model at effort "%s" %i tokens', async (effort, budget) => {
      useSettings('claude-sonnet-5', effort);
      serve();
      await run();
      expect(sent(ANTHROPIC_URL).max_tokens).toBe(budget);
    });

    it('follows the level a gateway model is sent, not the one chosen', async () => {
      useSettings('moonshotai/kimi-k3.1-pro', 'medium'); // Kimi has no medium: sent low
      serve();
      await run();
      expect(sent(CHAT_URL).reasoning).toEqual({ effort: 'low' });
      expect(sent(CHAT_URL).max_tokens).toBe(1200 + 16000);
    });

    it.each([
      ['low', 1200 + 16000],
      ['medium', 1200 + 16000],
      ['high', 1200 + 32000],
      ['', 1200 + 16000],
    ])('gives other vendors’ models, which think for longer, far more at effort "%s": %i tokens', async (effort, budget) => {
      useSettings('minimax/minimax-m4', effort);
      serve();
      await run();
      expect(sent(CHAT_URL).max_tokens).toBe(budget);
    });

    it('never asks for more than the model can write, and doesn’t ask again when there is no more room to give', async () => {
      useSettings('deepseek/deepseek-v3.2', 'high');
      fetchMock.mockImplementation(async (url: unknown) => ({
        ok: true,
        status: 200,
        text: async () => '',
        json: async () => (url === MODELS_URL ? GATEWAY_LIST : { choices: [{ message: { content: '' }, finish_reason: 'length' }] }),
      }));
      const body = await (await run()).json();

      const budgets = fetchMock.mock.calls.filter(([u]) => u === CHAT_URL).map(([, init]) => JSON.parse(init.body).max_tokens);
      expect(budgets).toEqual([8000]);
      expect(body).toMatchObject({ entryStatus: 'failed', retryable: false });
      expect(body.error).toMatch(/whole budget of 8000 tokens/);
    });

    it('gives the usual amount to a model that is sent no effort', async () => {
      useSettings('mistral/ministral-14b', 'high'); // no effort levels
      serve();
      await run();
      expect(sent(CHAT_URL).max_tokens).toBe(1200 + 16000);
    });

    it('gives a model that does not think by default no extra room, until a reply is cut off', async () => {
      useSettings('claude-opus-4-6', 'low');
      fetchMock.mockImplementation(async (url: unknown, init: RequestInit) => {
        const { max_tokens } = JSON.parse(String(init.body));
        expect(url).toBe(ANTHROPIC_URL);
        return {
          ok: true,
          status: 200,
          text: async () => '',
          json: async () =>
            max_tokens === 1200
              ? { content: [{ type: 'text', text: 'Cut' }], stop_reason: 'max_tokens' }
              : { content: [{ type: 'text', text: 'Whole.' }] },
        };
      });
      await run();
      const budgets = fetchMock.mock.calls.map(([, init]) => JSON.parse(init.body).max_tokens);
      expect(budgets).toEqual([1200, 1200 + 4000]);
    });
  });
});

// ─── Counting the entries up front ───────────────────────────────────────────

describe('GET /api/games/analyze-thinking — entry count', () => {
  const get = (query: string) => GET(new NextRequest(`http://localhost/api/games/analyze-thinking${query}`));

  it('counts the entries a run will go through, from the game’s image-free copies', async () => {
    mockGetJournal.mockResolvedValue([
      { ...thoughtEntry, id: 1 },
      { ...thoughtEntry, id: 2, content: '' }, // empty: still a step of the run (skipped)
      { ...thoughtEntry, id: 3 },
    ]);
    const response = await get(`?gameId=${gameA.id}`);
    expect(await response.json()).toEqual({ total: 3 });
    expect(mockGetJournal).toHaveBeenCalledWith([String(gameA.id)]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('agrees with what the analysis itself reports', async () => {
    const entries = [{ ...thoughtEntry, id: 1 }, { ...moveEntry, id: 2, gameId: gameA.id }];
    mockGetJournal.mockImplementation(async () => entries.map(e => ({ ...e })));
    mockGetGame.mockResolvedValue({ ...gameA });
    mockGetAnalysis.mockResolvedValue({ ...analysisA });
    fetchMock.mockResolvedValue(textResponse('A comment.'));

    const { total } = await (await get(`?gameId=${gameA.id}`)).json();
    const body = await (await POST(makeReq({ gameId: gameA.id, entryIndex: 0 }))).json();
    expect(total).toBe(body.totalEntries);
  });

  it('needs a game id', async () => {
    expect((await get('')).status).toBe(400);
  });

  it('answers 500 when the entries cannot be read', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    mockGetJournal.mockRejectedValue(new Error('redis down'));
    expect((await get(`?gameId=${gameA.id}`)).status).toBe(500);
  });
});
