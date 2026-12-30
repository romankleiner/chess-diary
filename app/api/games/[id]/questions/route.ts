import { NextRequest, NextResponse } from 'next/server';
import { getGame, getGamesJournal, getSetting, saveJournalEntry } from '@/lib/db';
import { MAX_QUESTION_LENGTH, anchorEntries, authorColor, commentEntries, gamePlies } from '@/lib/entry-anchors';
import { isGameOver } from '@/lib/game-status';
import { getLocalTimestamp } from '@/lib/timestamps';

// POST /api/games/[id]/questions  { ply, content }
//
// A question for blog readers on one of my moves in a finished game, written
// after it, on a move I didn't comment on at the time: "Here I sacrificed to
// seal the game; what was my move?". It is saved as a journal entry the blog
// makes a guess-the-move card of, with the position and the move taken from the
// game, so they can't be wrong. `ply` is the move's 0-based half-move. It is
// filed under today on the Journal page, dated as the Journal page dates entries.
// Change or delete it as any entry, through /api/journal/[id].
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const body = await request.json().catch(() => null);
    const ply = body?.ply;
    const content = typeof body?.content === 'string' ? body.content.trim() : '';
    const answer = typeof body?.answer === 'string' ? body.answer.trim() : '';

    if (!Number.isInteger(ply) || ply < 0) {
      return NextResponse.json({ error: 'Which move is the question about?' }, { status: 400 });
    }
    if (!content) {
      return NextResponse.json({ error: 'The question is empty' }, { status: 400 });
    }
    if (content.length > MAX_QUESTION_LENGTH) {
      return NextResponse.json({ error: `A question can be at most ${MAX_QUESTION_LENGTH} characters` }, { status: 400 });
    }
    if (answer.length > MAX_QUESTION_LENGTH) {
      return NextResponse.json({ error: `An explanation can be at most ${MAX_QUESTION_LENGTH} characters` }, { status: 400 });
    }

    const [game, entries, username] = await Promise.all([
      getGame(id),
      getGamesJournal([id]),
      getSetting('chesscom_username'),
    ]);
    if (!game) return NextResponse.json({ error: 'Game not found' }, { status: 404 });

    // While the game is on, the opponent could read it
    if (!isGameOver(game.result)) {
      return NextResponse.json({ error: 'The game is still being played' }, { status: 409 });
    }

    const plies = gamePlies(game.pgn);
    if (!plies || ply >= plies.length) {
      return NextResponse.json({ error: 'The game has no such move' }, { status: 400 });
    }

    // Readers guess my moves, not my opponent's
    const color = authorColor(game, username);
    if ((ply % 2 === 0 ? 'white' : 'black') !== color) {
      return NextResponse.json({ error: 'That is your opponent’s move' }, { status: 400 });
    }

    // One card a move: where I said something at the time, that is the card
    const own = entries.filter(e => String(e.gameId) === String(id));
    if (anchorEntries(commentEntries(own), plies, color).includes(ply)) {
      return NextResponse.json({ error: 'You already have a comment on that move' }, { status: 409 });
    }

    const move = plies[ply];
    const previous = ply > 0 ? plies[ply - 1] : null;
    const timestamp = getLocalTimestamp();
    const entry: Record<string, unknown> = {
      id: Date.now(),
      date: timestamp.slice(0, 10),
      gameId: id,
      entryType: 'thought',
      content,
      fen: move.fen,
      myMove: move.san,
      moveNotation: move.san,
      moveNumber: Math.floor(ply / 2) + 1,
      // As the Journal page records it: "san|from|to"
      opponentLastMove: previous ? `${previous.san}|${previous.from}|${previous.to}` : null,
      images: null,
      timestamp,
      addedAfterGame: true,
    };
    // Optional explanation of why the move is good, shown after the reader guesses
    if (answer) entry.postReview = { content: answer, timestamp, type: 'manual' };
    await saveJournalEntry(entry);
    return NextResponse.json({ entry });
  } catch (error) {
    console.error('Error saving a question:', error);
    return NextResponse.json({ error: 'Failed to save the question' }, { status: 500 });
  }
}
