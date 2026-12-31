import { vi, describe, it, expect, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';
import { thoughtEntry, moveEntry, summaryEntry } from '../helpers/fixtures';

vi.mock('@/lib/db', () => ({
  getJournal: vi.fn(),
  getGameJournal: vi.fn(),
  getJournalByDate: vi.fn(),
  saveJournalEntry: vi.fn(),
  deleteJournalEntry: vi.fn(),
  getGame: vi.fn(),
  getAnalysis: vi.fn(),
}));

// The real function, wrapped so one test can make it throw
vi.mock('@/lib/review-eval', async importOriginal => {
  const actual = await importOriginal<typeof import('@/lib/review-eval')>();
  return { ...actual, addMissingReviewEvals: vi.fn(actual.addMissingReviewEvals) };
});

// The real function, wrapped so one test can make it throw
vi.mock('@/lib/summary-accuracy', async importOriginal => {
  const actual = await importOriginal<typeof import('@/lib/summary-accuracy')>();
  return { ...actual, refreshSummaryAccuracy: vi.fn(actual.refreshSummaryAccuracy) };
});

import { GET, POST, DELETE } from '@/app/api/journal/route';
import { getGameJournal, getJournal, getJournalByDate, saveJournalEntry, deleteJournalEntry, getGame, getAnalysis } from '@/lib/db';
import { addMissingReviewEvals } from '@/lib/review-eval';
import { refreshSummaryAccuracy } from '@/lib/summary-accuracy';
import { Chess } from 'chess.js';

const mockGetJournal = vi.mocked(getJournal);
const mockGetGameJournal = vi.mocked(getGameJournal);
const mockGetByDate = vi.mocked(getJournalByDate);
const mockSaveEntry = vi.mocked(saveJournalEntry);
const mockDeleteEntry = vi.mocked(deleteJournalEntry);
const mockGetGame = vi.mocked(getGame);
const mockGetAnalysis = vi.mocked(getAnalysis);

beforeEach(() => {
  vi.clearAllMocks();
  mockGetGame.mockResolvedValue(null);
  mockGetAnalysis.mockResolvedValue(null);
});

// ─── GET — no filter ──────────────────────────────────────────────────────────

describe('GET /api/journal — no date filter', () => {
  it('returns all entries when no query params are supplied', async () => {
    mockGetJournal.mockResolvedValue([thoughtEntry, moveEntry]);
    const req = new NextRequest('http://localhost/api/journal');
    const res = await GET(req);
    const { entries } = await res.json();
    expect(entries).toHaveLength(2);
  });

  it('returns 200', async () => {
    mockGetJournal.mockResolvedValue([]);
    const res = await GET(new NextRequest('http://localhost/api/journal'));
    expect(res.status).toBe(200);
  });
});

// ─── GET — the eval on post-game reviews ──────────────────────────────────────

describe('GET /api/journal — post-game review evals', () => {
  const PGN = '1. e4 e5 2. Nf3 Nc6 3. Bb5 a6';
  const chess = new Chess();
  chess.loadPgn(PGN);
  const plies = chess.history({ verbose: true });

  // One analysis entry per ply; the evaluation of ply i is i / 4.
  const analysis = {
    moves: plies.map((m, i) => ({
      moveNumber: Math.floor(i / 2) + 1, color: i % 2 === 0 ? 'white' : 'black', move: m.san,
      evaluation: i / 4, centipawnLoss: 10, moveQuality: 'good',
    })),
  };

  const reviewed = (over: object = {}) => ({
    id: 5, date: '2026-03-10', gameId: 'game-111', entryType: 'move', content: 'x',
    timestamp: '2026-03-10T10:00:00.000Z', fen: plies[4].before,
    postReview: { content: 'Looking back', timestamp: '2026-05-10T10:00:00.000Z', type: 'manual' },
    ...over,
  });

  const get = async (url = 'http://localhost/api/journal') => (await (await GET(new NextRequest(url))).json()).entries;

  it('adds the eval to a review that was saved without one', async () => {
    mockGetJournal.mockResolvedValue([reviewed()]);
    mockGetGame.mockResolvedValue({ id: 'game-111', pgn: PGN });
    mockGetAnalysis.mockResolvedValue(analysis);

    const [entry] = await get();

    expect(entry.postReview).toMatchObject({
      content: 'Looking back', type: 'manual',
      evalBefore: 0.75, evalAfter: 1, moveQuality: 'good', centipawnLoss: 10,
    });
  });

  it('works for a review on an entry that recorded its move as "0-0" or without a move at all', async () => {
    const castle = '1. e4 e5 2. Nf3 Nc6 3. Bc4 Bc5 4. O-O Nf6';
    const c = new Chess(); c.loadPgn(castle);
    const p = c.history({ verbose: true });
    mockGetJournal.mockResolvedValue([
      reviewed({ id: 1, fen: p[6].before, myMove: '0-0' }),
      reviewed({ id: 2, fen: p[6].before, myMove: null }),
    ]);
    mockGetGame.mockResolvedValue({ id: 'game-111', pgn: castle });
    mockGetAnalysis.mockResolvedValue({ moves: p.map((m, i) => ({ moveNumber: Math.floor(i / 2) + 1, color: i % 2 ? 'black' : 'white', move: m.san, evaluation: i })) });

    const entries = await get();

    expect(entries.map((e: { postReview: { evalAfter: number } }) => e.postReview.evalAfter)).toEqual([6, 6]);
  });

  it('leaves an eval that was saved with the review alone', async () => {
    mockGetJournal.mockResolvedValue([reviewed({ postReview: { content: 'x', timestamp: 't', type: 'manual', evalAfter: 7.7 } })]);

    const [entry] = await get();

    expect(entry.postReview.evalAfter).toBe(7.7);
    expect(mockGetGame).not.toHaveBeenCalled();
    expect(mockGetAnalysis).not.toHaveBeenCalled();
  });

  it('reads no game at all when no review on the page needs an eval', async () => {
    mockGetJournal.mockResolvedValue([thoughtEntry, moveEntry]);

    await get();

    expect(mockGetGame).not.toHaveBeenCalled();
    expect(mockGetAnalysis).not.toHaveBeenCalled();
  });

  it('reads each game once, however many of its reviews are on the page', async () => {
    mockGetJournal.mockResolvedValue([reviewed({ id: 1 }), reviewed({ id: 2 }), reviewed({ id: 3 })]);
    mockGetGame.mockResolvedValue({ id: 'game-111', pgn: PGN });
    mockGetAnalysis.mockResolvedValue(analysis);

    await get();

    expect(mockGetGame).toHaveBeenCalledTimes(1);
    expect(mockGetAnalysis).toHaveBeenCalledTimes(1);
    expect(mockGetGame).toHaveBeenCalledWith('game-111');
  });

  it('reads only the games of the entries it returns', async () => {
    mockGetByDate.mockResolvedValue([
      reviewed({ id: 1, date: '2026-03-10' }),
    ]);
    mockGetGame.mockResolvedValue({ id: 'game-111', pgn: PGN });
    mockGetAnalysis.mockResolvedValue(analysis);

    await get('http://localhost/api/journal?startDate=2026-03-01&endDate=2026-03-31');

    expect(mockGetGame).toHaveBeenCalledTimes(1);
    expect(mockGetGame).toHaveBeenCalledWith('game-111');
  });

  it('also fills in the evals when the journal is filtered to one game', async () => {
    mockGetGameJournal.mockResolvedValue([reviewed()]);
    mockGetGame.mockResolvedValue({ id: 'game-111', pgn: PGN });
    mockGetAnalysis.mockResolvedValue(analysis);

    const [entry] = await get('http://localhost/api/journal?gameId=game-111');

    expect(entry.postReview.evalAfter).toBe(1);
  });

  it('leaves the review as it was when the game has not been analysed', async () => {
    mockGetJournal.mockResolvedValue([reviewed()]);
    mockGetGame.mockResolvedValue({ id: 'game-111', pgn: PGN });
    mockGetAnalysis.mockResolvedValue(null);

    const [entry] = await get();

    expect(entry.postReview).toEqual({ content: 'Looking back', timestamp: '2026-05-10T10:00:00.000Z', type: 'manual' });
  });

  it('still returns the journal, as stored, when a game cannot be read', async () => {
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    mockGetJournal.mockResolvedValue([reviewed(), thoughtEntry]);
    mockGetGame.mockRejectedValue(new Error('redis went away'));

    const res = await GET(new NextRequest('http://localhost/api/journal'));
    const { entries } = await res.json();

    expect(res.status).toBe(200);
    expect(entries).toHaveLength(2);
    expect(entries[0].postReview.evalAfter).toBeUndefined();
    quiet.mockRestore();
  });

  it('does not stop at an entry whose stored data is malformed', async () => {
    mockGetJournal.mockResolvedValue([reviewed({ id: 1, fen: 12345 }), reviewed({ id: 2 })]);
    mockGetGame.mockResolvedValue({ id: 'game-111', pgn: PGN });
    mockGetAnalysis.mockResolvedValue(analysis);

    const res = await GET(new NextRequest('http://localhost/api/journal'));
    const { entries } = await res.json();

    expect(res.status).toBe(200);
    expect(entries[0].postReview.evalAfter).toBeUndefined();
    expect(entries[1].postReview.evalAfter).toBe(1);
  });

  it('returns the journal as stored, rather than failing, if filling in evals goes wrong in any way at all', async () => {
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(addMissingReviewEvals).mockRejectedValueOnce(new Error('something unforeseen'));
    mockGetJournal.mockResolvedValue([reviewed(), thoughtEntry]);

    const res = await GET(new NextRequest('http://localhost/api/journal'));
    const { entries } = await res.json();

    expect(res.status).toBe(200);
    expect(entries).toHaveLength(2);
    expect(entries[0].postReview.evalAfter).toBeUndefined();
    expect(quiet).toHaveBeenCalledWith('[JOURNAL] Could not add review evals:', 'something unforeseen');
    quiet.mockRestore();
  });

  it('never writes anything back to the journal', async () => {
    mockGetJournal.mockResolvedValue([reviewed()]);
    mockGetGame.mockResolvedValue({ id: 'game-111', pgn: PGN });
    mockGetAnalysis.mockResolvedValue(analysis);

    await get();

    expect(mockSaveEntry).not.toHaveBeenCalled();
    expect(mockDeleteEntry).not.toHaveBeenCalled();
  });
});

// ─── GET — the accuracy on post-game summaries ────────────────────────────────
//
// A summary saved its accuracy when it was written, under whatever formula was in
// use then. The journal shows the analysis's current figure for the author's side.
// (summaryEntry: the author had White, saved 87.5%.)

describe('GET /api/journal — accuracy on post-game summaries', () => {
  const get = async (url = 'http://localhost/api/journal') => (await (await GET(new NextRequest(url))).json()).entries;
  const accuracyOf = (e: any) => e.postGameSummary.statistics.accuracy;

  it('shows the analysis’s current accuracy for the author’s side, not the one saved', async () => {
    mockGetJournal.mockResolvedValue([summaryEntry]);
    mockGetGame.mockResolvedValue({ id: 'game-111', pgn: '1. e4 e5' });
    mockGetAnalysis.mockResolvedValue({ whiteAccuracy: 91.2, blackAccuracy: 70.1, moves: [] });

    const [entry] = await get();

    expect(accuracyOf(entry)).toBe(91.2);
  });

  it('keeps the other statistics and the rest of the summary as saved', async () => {
    mockGetJournal.mockResolvedValue([summaryEntry]);
    mockGetGame.mockResolvedValue({ id: 'game-111', pgn: '1. e4 e5' });
    mockGetAnalysis.mockResolvedValue({ whiteAccuracy: 91.2, blackAccuracy: 70.1, moves: [] });

    const [entry] = await get();

    expect(entry.postGameSummary.statistics).toEqual({ ...summaryEntry.postGameSummary!.statistics, accuracy: 91.2 });
    expect(entry.postGameSummary.reflections).toEqual(summaryEntry.postGameSummary!.reflections);
    expect(entry.gameSnapshot).toEqual(summaryEntry.gameSnapshot);
  });

  it('still refreshes it when the game record itself is missing but its analysis is there', async () => {
    mockGetJournal.mockResolvedValue([summaryEntry]);
    mockGetGame.mockResolvedValue(null);
    mockGetAnalysis.mockResolvedValue({ whiteAccuracy: 91.2, blackAccuracy: 70.1, moves: [] });

    expect(accuracyOf((await get())[0])).toBe(91.2);
  });

  it('keeps the saved accuracy when the game has not been analysed', async () => {
    mockGetJournal.mockResolvedValue([summaryEntry]);

    expect(accuracyOf((await get())[0])).toBe(87.5);
  });

  it('reads the game once when it has both a review needing an eval and a summary', async () => {
    const PGN = '1. e4 e5 2. Nf3 Nc6';
    const c = new Chess(); c.loadPgn(PGN);
    const plies = c.history({ verbose: true });
    const review = {
      id: 5, date: '2026-03-10', gameId: 'game-111', entryType: 'move', content: 'x', timestamp: '2026-03-10T10:00:00.000Z',
      fen: plies[2].before, postReview: { content: 'Looking back', timestamp: 't', type: 'manual' },
    };
    mockGetJournal.mockResolvedValue([review, summaryEntry]);
    mockGetGame.mockResolvedValue({ id: 'game-111', pgn: PGN });
    mockGetAnalysis.mockResolvedValue({
      whiteAccuracy: 91.2, blackAccuracy: 70.1,
      moves: plies.map((m, i) => ({ moveNumber: Math.floor(i / 2) + 1, color: i % 2 ? 'black' : 'white', move: m.san, evaluation: i / 4 })),
    });

    const entries = await get();

    expect(mockGetGame).toHaveBeenCalledTimes(1);
    expect(mockGetAnalysis).toHaveBeenCalledTimes(1);
    expect(entries[0].postReview.evalAfter).toBe(0.5); // the review got its eval…
    expect(accuracyOf(entries[1])).toBe(91.2);          // …and the summary its accuracy
  });

  it('does not read any game when no summary or review on the page needs one', async () => {
    mockGetJournal.mockResolvedValue([thoughtEntry, moveEntry]);

    await get();

    expect(mockGetGame).not.toHaveBeenCalled();
    expect(mockGetAnalysis).not.toHaveBeenCalled();
  });

  it('still returns the journal, as saved, if refreshing the accuracy goes wrong', async () => {
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(refreshSummaryAccuracy).mockRejectedValueOnce(new Error('something unforeseen'));
    mockGetJournal.mockResolvedValue([summaryEntry, thoughtEntry]);

    const res = await GET(new NextRequest('http://localhost/api/journal'));
    const { entries } = await res.json();

    expect(res.status).toBe(200);
    expect(entries).toHaveLength(2);
    expect(accuracyOf(entries[0])).toBe(87.5);
    expect(quiet).toHaveBeenCalledWith('[JOURNAL] Could not refresh summary accuracy:', 'something unforeseen');
    quiet.mockRestore();
  });

  it('does not let a failure in the review evals stop the accuracy being refreshed', async () => {
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(addMissingReviewEvals).mockRejectedValueOnce(new Error('evals broke'));
    mockGetJournal.mockResolvedValue([summaryEntry]);
    mockGetGame.mockResolvedValue({ id: 'game-111', pgn: '1. e4 e5' });
    mockGetAnalysis.mockResolvedValue({ whiteAccuracy: 91.2, blackAccuracy: 70.1, moves: [] });

    expect(accuracyOf((await get())[0])).toBe(91.2);
    quiet.mockRestore();
  });

  it('never writes anything back to the journal', async () => {
    mockGetJournal.mockResolvedValue([summaryEntry]);
    mockGetGame.mockResolvedValue({ id: 'game-111', pgn: '1. e4 e5' });
    mockGetAnalysis.mockResolvedValue({ whiteAccuracy: 91.2, blackAccuracy: 70.1, moves: [] });

    await get();

    expect(mockSaveEntry).not.toHaveBeenCalled();
  });
});

// ─── GET — reading only what was asked for ───────────────────────────────────
//
// The whole journal is 89 MB with its images: a filtered view must never read it.

describe('GET /api/journal — filters', () => {
  const get = async (query: string) => (await (await GET(new NextRequest(`http://localhost/api/journal?${query}`))).json()).entries;

  it('reads only the dates asked for', async () => {
    mockGetByDate.mockResolvedValue([thoughtEntry]);
    expect(await get('startDate=2026-03-10&endDate=2026-03-16')).toEqual([thoughtEntry]);
    expect(mockGetByDate).toHaveBeenCalledWith('2026-03-10', '2026-03-16');
    expect(mockGetJournal).not.toHaveBeenCalled();
  });

  it('reads only the game asked for, whatever its dates', async () => {
    mockGetGameJournal.mockResolvedValue([thoughtEntry, moveEntry]);
    expect(await get('gameId=game-111&startDate=2026-01-01&endDate=2026-01-02')).toHaveLength(2);
    expect(mockGetGameJournal).toHaveBeenCalledWith('game-111');
    expect(mockGetJournal).not.toHaveBeenCalled();
    expect(mockGetByDate).not.toHaveBeenCalled();
  });

  it('gives everything when only one end of the range is given', async () => {
    mockGetJournal.mockResolvedValue([thoughtEntry, moveEntry]);
    expect(await get('startDate=2026-03-10')).toHaveLength(2);
  });

  it('leaves out questions written after the game: they belong on the blog, not in the journal', async () => {
    const question = { ...thoughtEntry, id: 99, content: 'What was my move?', addedAfterGame: true };
    mockGetJournal.mockResolvedValue([thoughtEntry, question, moveEntry]);
    const entries = await get('');
    expect(entries.map((e: { id: number }) => e.id)).toEqual([thoughtEntry.id, moveEntry.id]);
  });

  it('leaves them out when filtering by game, too', async () => {
    const question = { ...thoughtEntry, id: 99, content: 'What was my move?', addedAfterGame: true };
    mockGetGameJournal.mockResolvedValue([thoughtEntry, question]);
    const entries = await get('gameId=game-111');
    expect(entries.map((e: { id: number }) => e.id)).toEqual([thoughtEntry.id]);
  });
});

// ─── POST ─────────────────────────────────────────────────────────────────────

describe('POST /api/journal', () => {
  it('assigns a numeric id', async () => {
    mockSaveEntry.mockResolvedValue(undefined);
    const req = new NextRequest('http://localhost/api/journal', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'hello', entryType: 'thought', gameId: null, date: '2026-03-10' }),
    });
    const { entry } = await (await POST(req)).json();
    expect(typeof entry.id).toBe('number');
  });

  it('assigns a timestamp', async () => {
    mockSaveEntry.mockResolvedValue(undefined);
    const req = new NextRequest('http://localhost/api/journal', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'hi', entryType: 'thought', date: '2026-03-10' }),
    });
    const { entry } = await (await POST(req)).json();
    expect(entry.timestamp).toBeTruthy();
  });

  it('body fields are preserved in the saved entry', async () => {
    mockSaveEntry.mockResolvedValue(undefined);
    const req = new NextRequest('http://localhost/api/journal', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'my thought', entryType: 'thought', gameId: 'g1', date: '2026-03-15' }),
    });
    const { entry } = await (await POST(req)).json();
    expect(entry.content).toBe('my thought');
    expect(entry.gameId).toBe('g1');
  });

  it('calls saveJournalEntry once', async () => {
    mockSaveEntry.mockResolvedValue(undefined);
    const req = new NextRequest('http://localhost/api/journal', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'x', date: '2026-03-10' }),
    });
    await POST(req);
    expect(mockSaveEntry).toHaveBeenCalledOnce();
  });
});

// ─── DELETE ───────────────────────────────────────────────────────────────────

describe('DELETE /api/journal', () => {
  it('returns 400 when id query param is missing', async () => {
    const req = new NextRequest('http://localhost/api/journal', { method: 'DELETE' });
    expect((await DELETE(req)).status).toBe(400);
  });

  it('calls deleteJournalEntry with the numeric id', async () => {
    mockDeleteEntry.mockResolvedValue(undefined);
    const req = new NextRequest('http://localhost/api/journal?id=1001', { method: 'DELETE' });
    await DELETE(req);
    expect(mockDeleteEntry).toHaveBeenCalledWith(1001);
  });

  it('returns success:true on valid delete', async () => {
    mockDeleteEntry.mockResolvedValue(undefined);
    const req = new NextRequest('http://localhost/api/journal?id=1001', { method: 'DELETE' });
    const { success } = await (await DELETE(req)).json();
    expect(success).toBe(true);
  });
});
