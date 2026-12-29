import { NextRequest, NextResponse } from 'next/server';
import { Chess } from 'chess.js';
import { currentUserId } from '@/lib/user-id';
import { getGame, getGamesJournal, getAnalysis, getSetting, getBlogOwner, getBlogByToken, getSharedBlogLink } from '@/lib/db';
import { isBlogToken } from '@/lib/blog-link';
import { PIECE_NOTATION_SETTING, pieceNotation } from '@/lib/figurine';
import { qualitiesByPly, summarizeAnalysis } from '@/lib/analysis-utils';
import type { MoveQualityKey } from '@/lib/analysis-utils';
import { resolveGameDates } from '@/lib/game-dates';
import { ratingsFromPgn } from '@/lib/players';
import { recordVisit } from '@/lib/blog-visits-server';
import { formatSanLine, uciLineToSan } from '@/lib/position-facts';
import { anchorEntries, authorColor, commentEntries, inGameOrder, normSan } from '@/lib/entry-anchors';

// Resolve which game a blog address opens, and whose it is, without requiring the
// viewer to be signed in. `slug` is either a shared game's link token (lib/blog-link.ts),
// which opens it for anyone, or a chess.com game id, which opens it only for:
//   - its author, signed in -- shared or not, so they can preview a draft;
//   - anyone, for a game shared before link tokens existed (its old link is kept).
// Game ids are public and sequential, so by id a reader of one shared game could
// otherwise open all the others. The viewer is returned too, so the visit can be
// logged as the author's own or someone else's.
async function resolveBlog(slug: string): Promise<{ gameId: string; ownerId: string; viewerId: string | null } | null> {
  // The viewer's data id, which is what the stored owner is (see lib/user-id.ts)
  const viewerId = await currentUserId();
  if (isBlogToken(slug)) {
    const shared = await getBlogByToken(slug);
    return shared ? { ...shared, viewerId } : null;
  }
  const publishedOwner = await getBlogOwner(slug);
  if (publishedOwner) {
    if (viewerId === publishedOwner) return { gameId: slug, ownerId: publishedOwner, viewerId };
    return (await getSharedBlogLink(slug))?.byId ? { gameId: slug, ownerId: publishedOwner, viewerId } : null;
  }
  return viewerId ? { gameId: slug, ownerId: viewerId, viewerId } : null;
}

// ─── Types ────────────────────────────────────────────────────────────────────

interface EngineEval {
  moveQuality: string;
  centipawnLoss: number;
  evaluation: number;        // white-POV, pawn units
  bestMoveSan: string | null; // engine's preferred move at the position, when different
  topLine: string | null;    // the engine's line from there in numbered SAN ("6. d4 exd4 7. e5"), when my move wasn't its top move
  depth: number | null;      // search depth of the stored analysis, so a reader's guess can be checked as deeply
}

interface MoveSection {
  type: 'move';
  header: string;              // e.g. "Move 2: Nf3"
  timestamp: string;           // ISO timestamp; client formats to local time
  fen: string | null;
  userColor: 'white' | 'black';
  thinking: string;
  moveNotation: string | null;      // SAN of the move played, e.g. "Nf3"
  opponentLastMove: string | null;  // decoded display string, e.g. "Nc4 (c3-c4)"
  plyIndex: number | null;          // 0-based ply of this move in the game PGN, null if unmatched
  engineEval: EngineEval | null;
  aiReview: string | null;
  postReview: string | null;
  addedAfterGame: boolean;          // a question written after the game, shown before the reader guesses
}

// ─── Handler ──────────────────────────────────────────────────────────────────

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id: slug } = await params;

    const blog = await resolveBlog(slug);
    if (!blog) {
      return NextResponse.json(
        { error: 'This blog post hasn’t been shared by its author.' },
        { status: 404 }
      );
    }
    const { gameId, ownerId, viewerId } = blog;

    // Only this game's journal entries, without their pasted images: the whole
    // journal is ~80 MB of images the blog never shows (see lib/journal-copies.ts)
    const [game, journalEntries, analysis, username, storedNotation] = await Promise.all([
      getGame(gameId, ownerId),
      getGamesJournal([gameId], ownerId),
      getAnalysis(gameId, ownerId),
      getSetting('chesscom_username', ownerId),
      getSetting(PIECE_NOTATION_SETTING, ownerId),
    ]);

    if (!game) {
      return NextResponse.json({ error: 'Game not found' }, { status: 404 });
    }

    // Every blog page loads through here once, so this is where a game's views are logged
    await recordVisit(ownerId, request.headers, {
      page: 'game',
      gameId,
      viewer: viewerId === ownerId ? 'owner' : 'visitor',
    });

    const userColor = authorColor(game, username);

    // ── This game's entries, oldest first ─────────────────────────────────

    const gameEntries = journalEntries
      .filter((e: any) => e.gameId === gameId)
      .sort((a: any, b: any) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime());

    const summaryEntry = gameEntries.find((e: any) => e.entryType === 'post_game_summary');
    const moveEntries: any[] = commentEntries(gameEntries);

    // Parse the game PGN once so each entry can be anchored to its ply
    // (used by the client-side game walkthrough).
    let pgnSans: string[] = [];
    let pgnFens: string[] = [];     // pgnFens[p] = position before ply p
    // moveQualities[p] = the engine's verdict on ply p, which colours the move
    // list once the reader is past it
    let moveQualities: (MoveQualityKey | null)[] = [];
    try {
      if (game.pgn) {
        const chess = new Chess();
        chess.loadPgn(game.pgn);
        const verbose = chess.history({ verbose: true });
        pgnSans    = verbose.map((m: any) => m.san as string);
        pgnFens    = verbose.map((m: any) => m.before as string);
        moveQualities = qualitiesByPly(analysis?.moves, verbose);
      }
    } catch { /* unparseable PGN → sections stay unanchored */ }

    // The ply each entry is about (lib/entry-anchors.ts), as the game review page marks them
    const anchors = anchorEntries(
      moveEntries,
      pgnSans.map((san, p) => ({ san, fen: pgnFens[p] })),
      userColor,
    );

    // ── Build per-entry sections ──────────────────────────────────────────

    const sections: MoveSection[] = inGameOrder(moveEntries
      .map((entry: any, i: number) => {
        const time     = entry.timestamp as string;
        const notation = entry.moveNotation || entry.myMove || '';

        // Format date as "March 10, 2026" from entry.date (YYYY-MM-DD), avoiding
        // timezone shifts by splitting manually instead of using new Date().
        const entryDateLabel = (() => {
          const d = (entry.date || entry.timestamp?.slice(0, 10) || '').split('-').map(Number);
          if (d.length !== 3 || !d[0]) return entry.date || '';
          const months = [
            'January','February','March','April','May','June',
            'July','August','September','October','November','December',
          ];
          return `${months[d[1] - 1]} ${d[2]}, ${d[0]}`;
        })();

        const plyIndex = anchors[i];

        // The PGN is authoritative about what was actually played
        const playedSan = plyIndex !== null ? pgnSans[plyIndex] : (notation || null);

        // Fullmove number: recorded on the entry, or derived from the anchor
        const moveNumber = entry.moveNumber ?? (plyIndex !== null ? Math.floor(plyIndex / 2) + 1 : null);

        const header = moveNumber
          ? (playedSan ? `Move ${moveNumber}: ${playedSan}` : `Move ${moveNumber}`)
          : entryDateLabel;

        // Match to engine analysis by fullmove number + SAN notation + color
        let engineEval: EngineEval | null = null;
        if (moveNumber && playedSan && Array.isArray(analysis?.moves)) {
          const hit = analysis.moves.find(
            (m: any) =>
              m.moveNumber === moveNumber &&
              (!m.color || m.color === userColor) &&
              typeof m.move === 'string' &&
              normSan(m.move) === normSan(playedSan)
          );
          if (hit) {
            // Convert UCI bestMove ("e2e4", "g1f3", "e7e8q") to SAN — but only
            // when the user did NOT already play the best move (centipawnLoss > 0).
            let bestMoveSan: string | null = null;
            if (
              hit.centipawnLoss > 0 &&
              typeof hit.bestMove === 'string' &&
              plyIndex !== null &&
              pgnFens[plyIndex]
            ) {
              const uci  = hit.bestMove;
              const from = uci.slice(0, 2);
              const to   = uci.slice(2, 4);
              const promo = uci.length === 5 ? uci.slice(4, 5) : undefined;
              try {
                const c = new Chess(pgnFens[plyIndex]);
                const m = c.move({ from, to, ...(promo && { promotion: promo as any }) });
                if (m) bestMoveSan = m.san;
              } catch { /* malformed bestMove → omit */ }
            }

            // The engine's whole line, not just its first move. The stored line
            // is only trusted if it starts with the best move; otherwise fall
            // back to the best move alone. A line that turns illegal partway
            // is cut short rather than dropped.
            let topLine: string | null = null;
            if (bestMoveSan && plyIndex !== null && pgnFens[plyIndex]) {
              const stored: string[] = Array.isArray(hit.principalVariation)
                ? hit.principalVariation.map(String)
                : typeof hit.principalVariation === 'string'
                  ? hit.principalVariation.split(/\s+/).filter(Boolean)
                  : [];
              const line = stored.length > 0 && stored[0] === hit.bestMove ? stored : [hit.bestMove];
              const { sans } = uciLineToSan(pgnFens[plyIndex], line);
              if (sans.length > 0) topLine = formatSanLine(pgnFens[plyIndex], sans, { bareSingle: false });
            }

            engineEval = {
              moveQuality:   hit.moveQuality,
              centipawnLoss: hit.centipawnLoss,
              evaluation:    hit.evaluation,
              bestMoveSan,
              topLine,
              depth:         typeof analysis?.depth === 'number' ? analysis.depth : null,
            };
          }
        }

        // Decode opponentLastMove from pipe format "san|from|to" → "Nc4 (c3-c4)"
        const opponentLastMove = (() => {
          const raw = entry.opponentLastMove as string | undefined;
          if (!raw) return null;
          const parts = raw.split('|');
          if (parts.length === 3) return `${parts[0]} (${parts[1]}-${parts[2]})`;
          return parts[0] || null;
        })();

        return {
          type: 'move' as const,
          header,
          timestamp: time,
          fen:              entry.fen        ?? null,
          userColor,
          thinking:         entry.content.trim(),
          moveNotation:     playedSan,
          opponentLastMove,
          plyIndex,
          engineEval,
          aiReview:         entry.aiReview?.content  ?? null,
          postReview:       entry.postReview?.content ?? null,
          addedAfterGame:   entry.addedAfterGame === true,
        };
      }));

    // ── Build summary from the user's own post-game summary entry ─────────
    // No Claude call — use what the user actually wrote.

    let summary = '';
    if (summaryEntry) {
      const parts: string[] = [];

      // Note: summaryEntry.content is NOT independent free text — the
      // post-game-summary API always sets it to a copy of lessonsLearned (or
      // whatWentWell as a fallback), purely so generic journal-list UI has a
      // non-empty preview to show. Including it here would duplicate whatever
      // reflection field it was copied from, so only the structured
      // reflections below feed the summary.
      const r = summaryEntry.postGameSummary?.reflections;
      if (r) {
        // Free text comes first, with no heading of its own
        if (r.overall)        parts.push(r.overall);
        if (r.whatWentWell)   parts.push(`**What went well:** ${r.whatWentWell}`);
        if (r.mistakes)       parts.push(`**Key mistakes:** ${r.mistakes}`);
        if (r.lessonsLearned) parts.push(`**Lessons learned:** ${r.lessonsLearned}`);
        if (r.nextSteps)      parts.push(`**Next steps:** ${r.nextSteps}`);
      }

      summary = parts.join('\n\n');
    }

    console.log(`[BLOG-POST] Game ${gameId}: ${sections.length} sections, summary from user entry (${summary.length} chars)`);

    return NextResponse.json({
      sections,
      summary,
      pgn: game.pgn || '',
      userColor,
      analysisSummary: summarizeAnalysis(analysis),
      moveQualities,
      // The author's choice of figurines or letters, for every reader
      pieceNotation: pieceNotation(storedNotation),
      gameMeta: {
        white:       game.white       || '',
        black:       game.black       || '',
        // Each player's rating in this game, from the PGN's WhiteElo / BlackElo tags
        ...ratingsFromPgn(game.pgn),
        result:      game.result      ?? null,
        date:        game.date        || '',
        // The day the game began (from its PGN) and the day it ended, called out
        // separately: a daily game can run for days. `date` above is the end date.
        ...resolveGameDates({ pgn: game.pgn, endDate: game.date, finished: !!game.result }),
        timeControl: game.timeControl || '',
      },
    });
  } catch (error) {
    console.error('[BLOG-POST] Error:', error);
    return NextResponse.json(
      { error: error instanceof Error ? error.message : 'Failed to generate blog post' },
      { status: 500 }
    );
  }
}
