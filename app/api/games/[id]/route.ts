import { NextRequest, NextResponse } from 'next/server';
import { getGame, getGamesJournal } from '@/lib/db';

// GET /api/games/[id] - One game and its journal entries, oldest first.
// The entries come without their images, which the game page doesn't show: they
// are nearly all of the journal's size, and reading it whole takes many seconds.
export async function GET(_request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const [stored, entries] = await Promise.all([getGame(id), getGamesJournal([id])]);
    if (!stored) return NextResponse.json({ error: 'Game not found' }, { status: 404 });

    const game = { ...stored };
    delete game.moves; // the per-move analysis, as in GET /api/games
    entries.sort((a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime());
    return NextResponse.json({ game, entries });
  } catch (error) {
    console.error('Error loading game:', error);
    return NextResponse.json({ error: 'Failed to load game' }, { status: 500 });
  }
}
