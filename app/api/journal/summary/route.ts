import { NextResponse } from 'next/server';
import { getAllGamesJournal } from '@/lib/db';

// Lightweight projection for callers that only need to know which games have
// entries / summaries / AI reviews / thoughts from the game itself, rather than
// only questions written after it (e.g. the games list page). The full journal payload
// carries inline base64 images and can be multi-MB — big enough to time out
// on slow networks. It is not read here either: the image-free copies will do.
export async function GET() {
  try {
    const entries = await getAllGamesJournal();
    const projected = entries
      .filter((e: any) => e.gameId)
      .map((e: any) => ({
        gameId: e.gameId,
        entryType: e.entryType,
        ...(e.aiReview?.content ? { hasAiReview: true } : {}),
        ...(e.addedAfterGame ? { addedAfterGame: true } : {}),
      }));
    return NextResponse.json({ entries: projected });
  } catch (error) {
    console.error('Error fetching journal summary:', error);
    return NextResponse.json({ error: 'Failed to fetch journal summary' }, { status: 500 });
  }
}
