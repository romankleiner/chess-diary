'use client';

import { Fragment, useEffect, useMemo, useState } from 'react';
import { useParams, useRouter } from 'next/navigation';
import Link from 'next/link';
import { displayCpLoss, getMoveQuality } from '@/lib/analysis-utils';
import { countPlies, isGameOver } from '@/lib/game-status';
import { bestMovesToSan } from '@/lib/position-facts';
import { anchorEntries, authorColor, commentEntries, gamePlies, plyOf } from '@/lib/entry-anchors';
import { Figurines, PieceNotationProvider } from '@/components/Figurines';
import { MoveNotePanel, type NoteEntry } from '@/components/MoveNotePanel';
import { PIECE_NOTATION_SETTING, pieceNotation, type PieceNotation } from '@/lib/figurine';

interface MoveAnalysis {
  moveNumber: number;
  color: 'white' | 'black';
  move: string;
  evaluation: number;
  bestMove: string;
  centipawnLoss: number;
  /** What the grade counts of centipawnLoss (less where the game was already decided) */
  gradedLoss?: number;
  moveQuality: string;
}

interface GameAnalysis {
  gameId: string;
  analyzedAt: string;
  whitePlayer: string;
  blackPlayer: string;
  whiteAccuracy: number;
  blackAccuracy: number;
  moves: MoveAnalysis[];
}

interface Game {
  id: string;
  white: string;
  black: string;
  opponent: string;
  date: string;
  result: string;
  pgn?: string;
}

export default function GameAnalysisPage() {
  const params = useParams();
  const router = useRouter();
  const gameId = params.id as string;
  
  const [analysis, setAnalysis] = useState<GameAnalysis | null>(null);
  const [game, setGame] = useState<Game | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  // The game's journal entries, without their images, and the move whose notes are open
  const [entries, setEntries] = useState<NoteEntry[]>([]);
  const [username, setUsername] = useState<string | null>(null);
  const [openPly, setOpenPly] = useState<number | null>(null);
  // Figurines or letters, as chosen on the Settings page; figurines if it can't be read
  const [notation, setNotation] = useState<PieceNotation>('figurines');

  useEffect(() => {
    loadAnalysis();
  }, [gameId]);

  // The engine's best moves as a player writes them: Rc3, not c1c3
  const moves = useMemo(() => {
    const stored = analysis?.moves ?? [];
    const best = bestMovesToSan(game?.pgn, stored);
    return stored.map((move, i) => ({ ...move, bestMove: best[i] }));
  }, [analysis, game]);

  // Which of my moves I commented on during the game, and which have a question
  // for blog readers written since, found as the blog finds them
  const plies = useMemo(() => gamePlies(game?.pgn), [game]);
  const color = game ? authorColor(game, username) : 'white';
  const marks = useMemo(() => {
    const byPly = new Map<number, { thoughts: NoteEntry[]; question: NoteEntry | null }>();
    if (!plies) return byPly;
    const comments = commentEntries(entries);
    anchorEntries(comments, plies, color).forEach((ply, i) => {
      if (ply === null) return;
      const mark = byPly.get(ply) ?? { thoughts: [], question: null };
      if (comments[i].addedAfterGame) mark.question = comments[i];
      else mark.thoughts.push(comments[i]);
      byPly.set(ply, mark);
    });
    return byPly;
  }, [entries, plies, color]);
  const canAsk = !!plies && isGameOver(game?.result);
  const myMoveCount = plies ? plies.filter((_, p) => (p % 2 === 0 ? 'white' : 'black') === color).length : 0;
  const thoughtCount = [...marks.values()].filter(m => m.thoughts.length > 0).length;
  const questionCount = [...marks.values()].filter(m => m.question && m.thoughts.length === 0).length;

  const loadAnalysis = async () => {
    setLoadError(null);
    try {
      // The game with its entries, its analysis, and the settings, in parallel
      // and each with a generous timeout
      const [gameResponse, analysisResponse, settingsResponse] = await Promise.all([
        fetch(`/api/games/${encodeURIComponent(gameId)}`, { signal: AbortSignal.timeout(15000) }),
        fetch(`/api/games/${gameId}/analysis`, { signal: AbortSignal.timeout(15000) }),
        fetch('/api/settings', { signal: AbortSignal.timeout(15000) }).catch(() => null),
      ]);

      const [gameData, analysisData, settingsData] = await Promise.all([
        gameResponse.json(),
        analysisResponse.json(),
        settingsResponse?.ok ? settingsResponse.json().catch(() => null) : null,
      ]);

      setGame(gameData.game ?? null);
      setEntries(gameData.entries ?? []);
      setUsername(settingsData?.settings?.chesscom_username ?? null);
      setNotation(pieceNotation(settingsData?.settings?.[PIECE_NOTATION_SETTING]));

      if (analysisData.analysis) {
        setAnalysis(analysisData.analysis);
      } else {
        setLoadError('No analysis found for this game. Run engine analysis first.');
      }
    } catch (error) {
      console.error('Error loading analysis:', error);
      const msg = error instanceof Error ? error.message : String(error);
      setLoadError(
        msg.includes('timed out') || msg.includes('abort') || msg.includes('Abort')
          ? 'Request timed out — the server may be slow. Try refreshing.'
          : `Failed to load analysis: ${msg}`
      );
    } finally {
      setLoading(false);
    }
  };

  const getMoveQualityColor = (quality: string) => {
    switch (quality) {
      case 'book':      return 'bg-purple-100 text-purple-800 dark:bg-purple-900 dark:text-purple-200';
      case 'excellent': return 'bg-green-100 text-green-800 dark:bg-green-900 dark:text-green-200';
      case 'good':      return 'bg-blue-100 text-blue-800 dark:bg-blue-900 dark:text-blue-200';
      case 'inaccuracy': return 'bg-yellow-100 text-yellow-800 dark:bg-yellow-900 dark:text-yellow-200';
      case 'mistake':   return 'bg-orange-100 text-orange-800 dark:bg-orange-900 dark:text-orange-200';
      case 'blunder':   return 'bg-red-100 text-red-800 dark:bg-red-900 dark:text-red-200';
      default:          return 'bg-gray-100 text-gray-800';
    }
  };

  // The centipawns lost, coloured by the move's category. The category is graded
  // (a loss counts for less where the game is already decided), so it goes by
  // moveQuality rather than by the raw number.
  const getLossTextColor = (quality: string) => {
    switch (quality) {
      case 'book':
      case 'excellent':  return 'text-green-600';
      case 'good':       return 'text-blue-600';
      case 'inaccuracy': return 'text-yellow-600';
      case 'mistake':    return 'text-orange-600';
      default:           return 'text-red-600';
    }
  };

  /**
   * "Counted as 35 cp: the game was already decided", where that made the move's
   * category milder than the loss alone would. (Near level the grade differs from
   * the loss by a few cp, which is no reason to say anything.)
   */
  const gradedNote = (move: MoveAnalysis) =>
    typeof move.gradedLoss === 'number' && move.moveQuality !== 'book' && getMoveQuality(move.centipawnLoss) !== move.moveQuality
      ? `Counted as ${move.gradedLoss} cp: the game was already decided`
      : undefined;

  const formatEval = (evaluation: number) => {
    if (Math.abs(evaluation) >= 100) {
      // Mate score
      const mateIn = evaluation > 0 ? '+M' : '-M';
      return mateIn;
    }
    // Already in pawn units
    const pawns = evaluation.toFixed(2);
    return evaluation > 0 ? `+${pawns}` : pawns;
  };

  // 💭 where I commented on the move during the game, ❓ where it has a question
  // for blog readers, + to write one; each opens the move's notes under its row.
  // Only on my moves: those are what blog readers guess.
  const noteMark = (move: MoveAnalysis) => {
    if (move.color !== color) return null;
    const ply = plyOf(move.moveNumber, move.color);
    const mark = marks.get(ply);
    const open = openPly === ply;
    const toggle = () => setOpenPly(open ? null : ply);
    const base = 'ml-1.5 align-middle rounded px-1 leading-none';
    if (mark?.thoughts.length) {
      return (
        <button onClick={toggle} aria-expanded={open} className={`${base} hover:bg-purple-100 dark:hover:bg-purple-900`}
          title={`Your comment during the game: ${mark.thoughts[0].content.slice(0, 200)}`}>
          💭
        </button>
      );
    }
    if (mark?.question) {
      return (
        <button onClick={toggle} aria-expanded={open} className={`${base} hover:bg-purple-100 dark:hover:bg-purple-900`}
          title={`Your question for blog readers: ${mark.question.content.slice(0, 200)}`}>
          ❓
        </button>
      );
    }
    if (!canAsk) return null;
    return (
      <button onClick={toggle} aria-expanded={open}
        className={`${base} text-gray-400 hover:text-purple-700 hover:bg-purple-100 dark:hover:text-purple-300 dark:hover:bg-purple-900 font-semibold`}
        title="Ask blog readers to find this move" aria-label="Add a question for blog readers on this move">
        +
      </button>
    );
  };

  const moveCells = (move: MoveAnalysis | undefined) => move ? (
    <>
      <td className="px-4 py-3 whitespace-nowrap text-sm font-semibold border-l border-gray-300 dark:border-gray-600">
        <span className={`px-2 py-1 rounded text-xs font-semibold ${getMoveQualityColor(move.moveQuality)}`}>
          <Figurines>{move.move}</Figurines>
        </span>
        {noteMark(move)}
      </td>
      <td className="px-4 py-3 whitespace-nowrap text-sm text-gray-500">
        <Figurines>{move.bestMove || '-'}</Figurines>
      </td>
      <td className="px-4 py-3 whitespace-nowrap text-sm font-mono">
        {formatEval(move.evaluation)}
      </td>
      <td className="px-4 py-3 whitespace-nowrap text-sm">
        {(() => {
          const shown = displayCpLoss(move.centipawnLoss);
          const title = shown.clipped
            ? `${move.centipawnLoss} cp (clipped — a mate missed)`
            : gradedNote(move);
          return (
            <span className={`font-semibold ${getLossTextColor(move.moveQuality)}`} title={title}>
              {shown.value}{shown.clipped ? '+' : ''}
            </span>
          );
        })()}
      </td>
    </>
  ) : (
    <>
      <td className="px-4 py-3 border-l border-gray-300 dark:border-gray-600"></td>
      <td className="px-4 py-3"></td>
      <td className="px-4 py-3"></td>
      <td className="px-4 py-3"></td>
    </>
  );

  // The open move's notes, under its row
  const notePanel = (move: MoveAnalysis | undefined) => {
    if (!move || !plies) return null;
    const ply = plyOf(move.moveNumber, move.color);
    if (openPly !== ply || !plies[ply]) return null;
    const mark = marks.get(ply);
    return (
      <tr>
        <td colSpan={9} className="px-4 pb-4 pt-1 bg-purple-50/50 dark:bg-purple-900/10">
          <MoveNotePanel
            key={ply}
            gameId={gameId}
            ply={ply}
            san={plies[ply].san}
            thoughts={mark?.thoughts ?? []}
            question={mark?.question ?? null}
            onSaved={entry => {
              setEntries(prev => [...prev.filter(e => e.id !== entry.id), entry]);
              setOpenPly(null);
            }}
            onDeleted={id => {
              setEntries(prev => prev.filter(e => e.id !== id));
              setOpenPly(null);
            }}
            onClose={() => setOpenPly(null)}
          />
        </td>
      </tr>
    );
  };

  if (loading) {
    return <div className="text-center py-8">Loading analysis...</div>;
  }

  if (loadError) {
    return (
      <div className="max-w-4xl mx-auto p-6">
        <Link href="/games" className="text-blue-600 hover:underline mb-4 inline-block">
          ← Back to Games
        </Link>
        <div className="bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800 rounded-lg p-4 text-center">
          <p className="text-red-700 dark:text-red-300 font-medium mb-2">Could not load analysis</p>
          <p className="text-red-600 dark:text-red-400 text-sm mb-3">{loadError}</p>
          <button
            onClick={loadAnalysis}
            className="px-4 py-2 bg-red-600 hover:bg-red-700 text-white rounded text-sm font-medium"
          >
            Retry
          </button>
        </div>
      </div>
    );
  }

  if (!analysis || !game) {
    return <div className="text-center py-8">Analysis not found</div>;
  }

  return (
    <PieceNotationProvider notation={notation}>
    <div className="space-y-6">
      <div className="flex items-center gap-4">
        <Link href="/games" className="text-blue-600 hover:underline">
          ← Back to Games
        </Link>
      </div>

      <div className="bg-white dark:bg-gray-800 rounded-lg shadow p-6">
        <h2 className="text-2xl font-bold mb-4">Game Analysis</h2>

        {/* An analysis can be short of moves: the engine service failing to answer
            used to skip them, and a run stopped part way keeps what it did */}
        {(() => {
          const total = countPlies(game.pgn);
          const done = analysis.moves.length;
          return game.pgn && done < total ? (
            <p role="alert" className="mb-4 rounded-md border border-amber-300 dark:border-amber-700 bg-amber-50 dark:bg-amber-900/30 px-4 py-3 text-sm text-amber-900 dark:text-amber-100">
              ⚠ Only {done} of {total} moves were evaluated: the engine service didn&apos;t answer for the rest,
              so the accuracy and categories below cover only those. Analyse the game again from the Games page to fill them in.
            </p>
          ) : null;
        })()}

        <div className="grid grid-cols-2 gap-4 mb-6">
          <div>
            <p className="text-sm text-gray-500">White</p>
            <p className="font-semibold">{game.white}</p>
            <p className="text-lg font-bold text-blue-600">Accuracy: {analysis.whiteAccuracy}%</p>
          </div>
          <div>
            <p className="text-sm text-gray-500">Black</p>
            <p className="font-semibold">{game.black}</p>
            <p className="text-lg font-bold text-blue-600">Accuracy: {analysis.blackAccuracy}%</p>
          </div>
        </div>

        <div className="text-sm text-gray-500 mb-2">
          <p>Result: <span className="font-semibold">{game.result}</span></p>
          <p>Date: {game.date}</p>
          <p>Analyzed: {new Date(analysis.analyzedAt).toLocaleString()}</p>
        </div>

        {/* Where I said something, and where a blog reader could still be asked */}
        {plies && (
          <p className="mt-4 text-sm text-gray-600 dark:text-gray-300">
            💭 You commented on {thoughtCount} of your {myMoveCount} moves during the game
            {questionCount > 0 && <> · ❓ {questionCount} {questionCount === 1 ? 'question' : 'questions'} for blog readers since</>}
            {canAsk && (
              <span className="text-gray-500 dark:text-gray-400">
                {' '}· click <span className="font-semibold">+</span> by any other move of yours to ask readers to find it
              </span>
            )}
          </p>
        )}
      </div>

      <div className="bg-white dark:bg-gray-800 rounded-lg shadow overflow-hidden">
        <table className="min-w-full divide-y divide-gray-200 dark:divide-gray-700">
          <thead className="bg-gray-50 dark:bg-gray-900">
            <tr>
              <th className="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">
                #
              </th>
              <th colSpan={4} className="px-4 py-3 text-center text-xs font-medium text-gray-500 uppercase tracking-wider border-l border-gray-300 dark:border-gray-600">
                White
              </th>
              <th colSpan={4} className="px-4 py-3 text-center text-xs font-medium text-gray-500 uppercase tracking-wider border-l border-gray-300 dark:border-gray-600">
                Black
              </th>
            </tr>
            <tr>
              <th className="px-4 py-2 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">
                Move
              </th>
              <th className="px-4 py-2 text-left text-xs font-medium text-gray-500 uppercase tracking-wider border-l border-gray-300 dark:border-gray-600">
                Played
              </th>
              <th className="px-4 py-2 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">
                Best
              </th>
              <th className="px-4 py-2 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">
                Eval
              </th>
              <th className="px-4 py-2 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">
                CP Loss
              </th>
              <th className="px-4 py-2 text-left text-xs font-medium text-gray-500 uppercase tracking-wider border-l border-gray-300 dark:border-gray-600">
                Played
              </th>
              <th className="px-4 py-2 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">
                Best
              </th>
              <th className="px-4 py-2 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">
                Eval
              </th>
              <th className="px-4 py-2 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">
                CP Loss
              </th>
            </tr>
          </thead>
          <tbody className="bg-white dark:bg-gray-800 divide-y divide-gray-200 dark:divide-gray-700">
            {(() => {
              // Group moves by move number
              const movesByNumber: Record<number, { white?: MoveAnalysis; black?: MoveAnalysis }> = {};
              
              moves.forEach(move => {
                if (!movesByNumber[move.moveNumber]) {
                  movesByNumber[move.moveNumber] = {};
                }
                movesByNumber[move.moveNumber][move.color] = move;
              });
              
              return Object.entries(movesByNumber).map(([moveNum, pair]) => (
                <Fragment key={moveNum}>
                  <tr>
                    <td className="px-4 py-3 whitespace-nowrap text-sm font-medium">
                      {moveNum}.
                    </td>
                    {moveCells(pair.white)}
                    {moveCells(pair.black)}
                  </tr>
                  {notePanel(pair.white)}
                  {notePanel(pair.black)}
                </Fragment>
              ));
            })()}
          </tbody>
        </table>
      </div>

      <div className="bg-blue-50 dark:bg-blue-900 rounded-lg p-4 text-sm">
        <p className="font-semibold mb-2">Move Quality Legend:</p>
        <div className="grid grid-cols-2 md:grid-cols-6 gap-2">
          <div><span className="px-2 py-1 rounded bg-purple-100 text-purple-800 text-xs">Book</span> Opening theory</div>
          <div><span className="px-2 py-1 rounded bg-green-100 text-green-800 text-xs">Excellent</span> ≤25 CP loss</div>
          <div><span className="px-2 py-1 rounded bg-blue-100 text-blue-800 text-xs">Good</span> ≤50 CP loss</div>
          <div><span className="px-2 py-1 rounded bg-yellow-100 text-yellow-800 text-xs">Inaccuracy</span> ≤100 CP loss</div>
          <div><span className="px-2 py-1 rounded bg-orange-100 text-orange-800 text-xs">Mistake</span> ≤200 CP loss</div>
          <div><span className="px-2 py-1 rounded bg-red-100 text-red-800 text-xs">Blunder</span> &gt;200 CP loss</div>
        </div>
        <p className="mt-3 text-gray-700 dark:text-gray-300">
          A loss counts for less when the game is already won or lost: a pawn given away at +5 counts about
          a third as much as one given away at 0.00. The categories and the accuracy go by that; the CP column
          shows what was actually lost.
        </p>
      </div>
    </div>
    </PieceNotationProvider>
  );
}
