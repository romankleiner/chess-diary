import { vi, describe, it, expect, beforeEach } from 'vitest';

vi.mock('@/lib/db', () => ({ getJournal: vi.fn() }));

import { GET } from '@/app/api/journal/summary/route';
import { getJournal } from '@/lib/db';

const mockGetJournal = vi.mocked(getJournal);
beforeEach(() => vi.clearAllMocks());

describe('GET /api/journal/summary', () => {
  it('says which entries have an AI review, without sending the review, the text or the images', async () => {
    mockGetJournal.mockResolvedValue([
      { id: 1, gameId: 'g1', entryType: 'game', content: 'x', images: ['data:'], aiReview: { content: 'Good idea.' } },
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

  it('answers 500 when the journal cannot be read', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    mockGetJournal.mockRejectedValue(new Error('down'));
    expect((await GET()).status).toBe(500);
  });
});
