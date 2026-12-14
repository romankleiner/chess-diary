import { NextRequest, NextResponse } from 'next/server';
import { getGamesJournal, getGame, getAnalysis, getSetting, saveJournalEntry, getJournalEntry, publishBlog } from '@/lib/db';
import { computeStatistics } from '@/lib/analysis-utils';
import { getLocalTimestamp } from '@/lib/timestamps';
import { clearBlogDirectoryCache } from '@/lib/blog-directory-server';
import { isGameOver } from '@/lib/game-status';

/** The game's post-game summary, if it has one: read from that game's image-free copies, not the whole journal. */
async function findSummary(gameId: string) {
  const entries = await getGamesJournal([String(gameId)]);
  return entries.find(e => e.entryType === 'post_game_summary') ?? null;
}

// GET: Check if a post-game summary exists for a gameId
export async function GET(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url);
    const gameId = searchParams.get('gameId');

    if (!gameId) {
      return NextResponse.json({ error: 'gameId required' }, { status: 400 });
    }

    return NextResponse.json({ summary: await findSummary(gameId) });
  } catch (error) {
    console.error('Error fetching post-game summary:', error);
    return NextResponse.json({ error: 'Failed to fetch summary' }, { status: 500 });
  }
}

// POST: Create a new post-game summary
export async function POST(request: NextRequest) {
  try {
    const body = await request.json();
    const { gameId, reflections } = body;

    if (!gameId) {
      return NextResponse.json({ error: 'gameId required' }, { status: 400 });
    }

    const [existing, game, gameAnalysis, username] = await Promise.all([
      findSummary(gameId),
      getGame(gameId),
      getAnalysis(gameId),
      getSetting('chesscom_username'),
    ]);

    // Prevent duplicates
    if (existing) {
      return NextResponse.json(
        { error: 'Post-game summary already exists for this game' },
        { status: 409 }
      );
    }

    const statistics = gameAnalysis
      ? computeStatistics(gameAnalysis, username?.toLowerCase() || '')
      : null;

    const today = new Date().toISOString().split('T')[0];

    const entry = {
      id: Date.now(),
      timestamp: getLocalTimestamp(),
      date: today,
      gameId,
      entryType: 'post_game_summary',
      content: reflections?.lessonsLearned || reflections?.whatWentWell || reflections?.overall || '',
      postGameSummary: {
        statistics,
        reflections: {
          // Free text with no heading, shown first (optional)
          ...(reflections?.overall ? { overall: reflections.overall } : {}),
          whatWentWell: reflections?.whatWentWell || '',
          mistakes: reflections?.mistakes || '',
          lessonsLearned: reflections?.lessonsLearned || '',
          nextSteps: reflections?.nextSteps || '',
        },
      },
      gameSnapshot: game
        ? {
            opponent: game.opponent,
            result: game.result,
            date: game.date,
            white: game.white,
            black: game.black,
            url: game.url || null,
          }
        : null,
    };

    await saveJournalEntry(entry);

    // The summary means the review is finished, so the game's blog is ready:
    // share it, which lists it in the author's directory too. Only on creation
    // -- editing the summary later never re-shares a game the author un-shared.
    // A failure here leaves the summary saved; "Share link" still works.
    let published = false;
    if (game && isGameOver(game.result)) {
      try {
        await publishBlog(gameId);
        clearBlogDirectoryCache();
        published = true;
      } catch (error) {
        console.error('Error publishing the blog after a post-game summary:', error);
      }
    }

    return NextResponse.json({ success: true, entry, published });
  } catch (error) {
    console.error('Error creating post-game summary:', error);
    return NextResponse.json({ error: 'Failed to create summary' }, { status: 500 });
  }
}

// PUT: Update reflections on an existing post-game summary
export async function PUT(request: NextRequest) {
  try {
    const body = await request.json();
    const { id, reflections } = body;

    if (!id) {
      return NextResponse.json({ error: 'Entry id required' }, { status: 400 });
    }

    const entry = await getJournalEntry(id);

    if (!entry) {
      return NextResponse.json({ error: 'Entry not found' }, { status: 404 });
    }

    entry.postGameSummary.reflections = {
      ...entry.postGameSummary.reflections,
      ...reflections,
    };
    entry.content =
      reflections?.lessonsLearned ||
      reflections?.whatWentWell ||
      entry.content;

    await saveJournalEntry(entry);

    return NextResponse.json({ success: true, entry });
  } catch (error) {
    console.error('Error updating post-game summary:', error);
    return NextResponse.json({ error: 'Failed to update summary' }, { status: 500 });
  }
}

