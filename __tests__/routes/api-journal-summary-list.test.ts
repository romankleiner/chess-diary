import { vi, describe, it, expect, beforeEach } from 'vitest';

vi.mock('@/lib/db', () => ({ getAllGamesJournal: vi.fn(), getJournal: vi.fn() }));

import { GET } from '@/app/api/journal/summary/route';
import { getAllGamesJournal, getJournal } from '@/lib/db';

const mockGetEntries = vi.mocked(getAllGamesJournal);
beforeEach(() => vi.clearAllMocks());

describe('GET /api/journal/summary', () => {
  it('says which entries have an AI review, without sending the review or the text', async () => {
    mockGetEntries.mockResolvedValue([
      { id: 1, gameId: 'g1', entryType: 'game', content: 'x', aiReview: { content: 'Good idea.' } },
      { id: 2, gameId: 'g1', entryType: 'game', content: 'y' },
      { id: 3, gameId: 'g2', entryType: 'game', content: 'z', aiReview: { content: '' } }, // an empty review is none
      { id: 4, entryType: 'general', content: 'no game' },
    ] as never);

    expect((await (await GET()).json()).entries).toEqual([
      { gameId: 'g1', entryType: 'game', hasAiReview: true },
      { gameId: 'g1', entryType: 'game' },
      { gameId: 'g2', entryType: 'game' },
    ]);
  });

  it('never reads the whole journal, images and all', async () => {
    mockGetEntries.mockResolvedValue([]);
    await GET();
    expect(getJournal).not.toHaveBeenCalled();
  });

  it('answers 500 when the journal cannot be read', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    mockGetEntries.mockRejectedValue(new Error('down'));
    expect((await GET()).status).toBe(500);
  });
});
