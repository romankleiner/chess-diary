'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import PostGameSummaryForm from '@/components/PostGameSummaryForm';
import BlogPostModal from '@/components/BlogPostModal';
import { countThinkingEntries, mergeRetry, runThinkingAnalysis, summarizeRun } from '@/lib/thinking-analysis-client';
import { runEngineAnalysis } from '@/lib/engine-analysis-client';
import { SHORT_GAME_MOVES, describeFetch, splitVeryShortGames } from '@/lib/game-status';

interface Game {
  id: string;
  opponent: string;
  date: string;
  result: string | null;
  white: string;
  black: string;
  pgn?: string;
  analysisCompleted?: boolean;
  analysisDepth?: number;
  analysisEngine?: string;
}

function getResultBadge(result: string | null): { label: string; className: string } | null {
  switch (result?.toLowerCase()) {
    case 'win':
      return { label: 'Win', className: 'bg-green-100 dark:bg-green-900/40 text-green-800 dark:text-green-200 border border-green-300 dark:border-green-700' };
    case 'loss':
      return { label: 'Loss', className: 'bg-red-100 dark:bg-red-900/40 text-red-800 dark:text-red-200 border border-red-300 dark:border-red-700' };
    case 'draw':
      return { label: 'Draw', className: 'bg-yellow-100 dark:bg-yellow-900/40 text-yellow-800 dark:text-yellow-200 border border-yellow-300 dark:border-yellow-700' };
    default:
      return null;
  }
}

export default function GamesPage() {
  const [games, setGames] = useState<Game[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [fetching, setFetching] = useState(false);
  const [analyzing, setAnalyzing] = useState<string | null>(null);
  const [analysisProgress, setAnalysisProgress] = useState<{ current: number; total: number } | null>(null);
  const [toast, setToast] = useState<{ message: string; show: boolean }>({ message: '', show: false });
  const [analyzingThinking, setAnalyzingThinking] = useState<string | null>(null);
  const [thinkingProgress, setThinkingProgress] = useState<{ current: number; total: number } | null>(null);
  const [gamesWithEntries, setGamesWithEntries] = useState<Set<string>>(new Set());
  // Games with thoughts from the game itself, which AI analysis reviews (not only questions written after it)
  const [gamesWithThoughts, setGamesWithThoughts] = useState<Set<string>>(new Set());
  // Games with at least one AI review, whose button offers to do it again
  const [gamesWithAiReviews, setGamesWithAiReviews] = useState<Set<string>>(new Set());
  // Whether the journal could be read, so it is known which games have entries
  const [entriesKnown, setEntriesKnown] = useState(false);

  // ── Blog score state ─────────────────────────────────────────────────────
  interface BlogScore {
    gameId: string;
    score: number;
    verdict: 'strong' | 'decent' | 'weak';
    reason: string;
    /** Already shared to the blog; already carrying a post-game summary */
    shared?: boolean;
    hasSummary?: boolean;
  }

  const loadGames = async () => {
    setLoadError(null);
    try {
      // Fetch games and journal summary in parallel — one Redis call each.
      // /api/journal/summary returns only {gameId, entryType, hasAiReview} per entry,
      // avoiding shipping full entries (with inline base64 images) just to derive the
      // "has entries" / "has summary" / "has AI reviews" sets rendered on this page.
      const [gamesResponse, journalResponse] = await Promise.all([
        fetch('/api/games', { signal: AbortSignal.timeout(15000) }),
        fetch('/api/journal/summary', { signal: AbortSignal.timeout(15000) }),
      ]);

      if (!gamesResponse.ok) {
        throw new Error(`Server returned ${gamesResponse.status}`);
      }

      const [gamesData, journalData] = await Promise.all([
        gamesResponse.json(),
        journalResponse.ok ? journalResponse.json() : Promise.resolve({ entries: [] }),
      ]);

      const loadedGames: Game[] = gamesData.games || [];
      setGames(loadedGames);
      console.log('[FRONTEND] Games reloaded');

      // Derive the sets from the single journal payload
      const entries: any[] = journalData.entries || [];
      const withSummaries = new Set<string>(
        entries
          .filter(e => e.entryType === 'post_game_summary')
          .map(e => String(e.gameId))
          .filter(Boolean)
      );
      const withEntries = new Set<string>(
        entries
          .map(e => e.gameId)
          .filter(Boolean)
          .map((id: any) => String(id))
      );
      setExistingSummaries(withSummaries);
      setGamesWithEntries(withEntries);
      setGamesWithThoughts(new Set(
        entries
          .filter(e => e.gameId && !e.addedAfterGame)
          .map(e => String(e.gameId))
      ));
      setGamesWithAiReviews(new Set(entries.filter(e => e.hasAiReview).map(e => String(e.gameId))));
      setEntriesKnown(journalResponse.ok);
    } catch (error) {
      console.error('[FRONTEND] Error loading games:', error);
      const msg = error instanceof Error ? error.message : String(error);
      setLoadError(msg.includes('timed out') || msg.includes('abort') || msg.includes('Abort')
        ? 'Request timed out — the server may be slow or unreachable. Try refreshing.'
        : `Failed to load games: ${msg}`);
    } finally {
      setLoading(false);
    }
  };

  // The bloggability score of every finished, analysed game, by game id — shown
  // as an indicator on each game's card
  const [blogScores, setBlogScores] = useState<Record<string, BlogScore>>({});
  // The sharing bar those scores are judged against (Settings → "Blog sharing
  // bar", 90 by default): at or above it a game is worth sharing, below it a
  // shared one is worth taking down. Null — the bar is off, or not loaded yet —
  // means no prompts, just the scores.
  const [blogShareBar, setBlogShareBar] = useState<number | null>(null);

  // Finished games of under five moves with nothing written about them (aborted or
  // abandoned, typically) are left out of the list unless asked for
  const [showVeryShort, setShowVeryShort] = useState(false);
  const { kept, veryShort } = useMemo(
    () => splitVeryShortGames(games, entriesKnown ? gamesWithEntries : null),
    [games, gamesWithEntries, entriesKnown],
  );
  const listedGames = showVeryShort ? games : kept;

  // ── Blog post state ────────────────────────────────────────────────────
  const [showBlogModal, setShowBlogModal] = useState<string | null>(null);
  const [blogGameData, setBlogGameData] = useState<{ opponent: string; result: string | null } | null>(null);
  // ──────────────────────────────────────────────────────────────────────

  // ── Post-game summary state ────────────────────────────────────────────
  const [showSummaryForm, setShowSummaryForm] = useState<string | null>(null);
  const [summaryGameData, setSummaryGameData] = useState<{
    gameId: string;
    gameSnapshot: { opponent: string; result: string; date: string; white: string; black: string };
    statistics: null;
  } | null>(null);
  const [existingSummaries, setExistingSummaries] = useState<Set<string>>(new Set());
  // ──────────────────────────────────────────────────────────────────────

  // Ref to the analysis progress interval so it can be cleared on unmount
  const analyzeIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  // Guard: don't start a new progress poll while one is still in flight
  const pollInFlightRef = useRef(false);

  const showToast = (message: string) => {
    setToast({ message, show: true });
    setTimeout(() => setToast({ message: '', show: false }), 3000);
  };

  useEffect(() => {
    loadGames();
    // The bloggability score of every finished, analysed game: deterministic,
    // no model involved, so it loads with the page and the indicators just
    // appear beside the games. A failure leaves the indicators off, that's all.
    (async () => {
      try {
        const response = await fetch('/api/games/blog-suggestions', { signal: AbortSignal.timeout(30000) });
        const data = await response.json().catch(() => ({}));
        if (response.ok && Array.isArray(data.suggestions)) {
          setBlogScores(Object.fromEntries(data.suggestions.map((s: BlogScore) => [s.gameId, s])));
          setBlogShareBar(typeof data.shareThreshold === 'number' ? data.shareThreshold : null);
        }
      } catch (err) {
        console.error('[FRONTEND] Error loading blog scores:', err);
      }
    })();
  }, []);

  // Clear the progress-poll interval when the component unmounts (e.g. the user
  // navigates away mid-analysis) so it doesn't keep firing in the background.
  useEffect(() => {
    return () => {
      if (analyzeIntervalRef.current) clearInterval(analyzeIntervalRef.current);
    };
  }, []);

  const fetchFromChessCom = async () => {
    setFetching(true);
    try {
      const response = await fetch('/api/games/fetch', { method: 'POST' });
      const data = await response.json();
      if (data.success) {
        showToast(`✅ ${describeFetch(data)}`);
        await loadGames();
      } else {
        alert(data.error || 'Fetch failed');
      }
    } catch (error) {
      alert('Failed to fetch games');
    } finally {
      setFetching(false);
    }
  };

  const analyzeGame = async (gameId: string) => {
    setAnalyzing(gameId);
    setAnalysisProgress(null);
    pollInFlightRef.current = false;

    try {
      // Poll the in-memory progress endpoint every 2 s.
      // The in-flight guard prevents concurrent polls from piling up when the
      // server is slow (e.g. during Stockfish analysis locally).
      analyzeIntervalRef.current = setInterval(async () => {
        if (pollInFlightRef.current) return;
        pollInFlightRef.current = true;
        try {
          const res = await fetch(`/api/games/${gameId}/analysis/progress`, {
            signal: AbortSignal.timeout(5000),
          });
          const d = await res.json();
          if ((d.total ?? 0) > 0) setAnalysisProgress({ current: d.current, total: d.total });
        } catch {
          // swallow — progress display is best-effort
        } finally {
          pollInFlightRef.current = false;
        }
      }, 2000);

      const run = await runEngineAnalysis(gameId, { onWait: message => showToast(`⏳ ${message}`) });
      if (run.completed) showToast(`✅ Analysis complete!`);
      else alert(run.message);
      await loadGames();
    } catch (error) {
      console.error('[FRONTEND] Error analyzing game:', error);
      alert(`Failed to analyze game: ${error instanceof Error ? error.message : 'Unknown error'}`);
    } finally {
      if (analyzeIntervalRef.current) {
        clearInterval(analyzeIntervalRef.current);
        analyzeIntervalRef.current = null;
      }
      setAnalyzing(null);
      setAnalysisProgress(null);
    }
  };

  const analyzeThinking = async (gameId: string) => {
    const game = games.find(g => g.id === gameId);
    if (!game?.analysisCompleted) {
      if (!confirm('Engine analysis is required first. Would you like to run it now?')) return;
      await analyzeGame(gameId);
      return;
    }
    const question = gamesWithAiReviews.has(gameId)
      ? 'This will analyze all your journal entries for this game again and replace the AI comments they have. Continue?'
      : 'This will analyze all your journal entries for this game using AI. Continue?';
    if (!confirm(question)) return;

    setAnalyzingThinking(gameId);
    setThinkingProgress(null);

    try {
      // One request per entry, three at a time. runThinkingAnalysis retries transient failures (not timeouts),
      // keeps going past an entry it can't analyse, and reports which ones failed
      // — a failed move used to be indistinguishable from a successful one.
      const onProgress = (current: number, total: number) => setThinkingProgress({ current, total });
      // Ask for the number of entries up front: the bar can show it at once, and
      // the run can start on several entries without waiting for the first.
      const total = await countThinkingEntries(gameId);
      if (total) onProgress(0, total);
      let result = await runThinkingAnalysis({ gameId, total, onProgress });

      if (!result.fatal && result.failures.length > 0) {
        const retryNow = confirm(
          `${result.failures.length} of ${result.total} entries could not be analyzed:\n${result.failures[0].error}\n\nRetry those now?`
        );
        if (retryNow) {
          onProgress(0, result.failures.length);
          const retry = await runThinkingAnalysis({
            gameId,
            indices: result.failures.map(f => f.index),
            onProgress,
          });
          result = mergeRetry(result, retry);
        }
      }

      if (result.analyzed > 0) setGamesWithAiReviews(prev => new Set(prev).add(gameId));

      const summary = summarizeRun(result);
      if (summary.ok) showToast(summary.message);
      else alert(summary.message);
    } catch (error) {
      alert(`Failed to analyze thinking: ${error instanceof Error ? error.message : 'Unknown error'}`);
    } finally {
      setAnalyzingThinking(null);
      setThinkingProgress(null);
    }
  };

  const openPostGameSummary = (game: Game) => {
    setSummaryGameData({
      gameId: game.id,
      gameSnapshot: {
        opponent: game.opponent,
        result: game.result ?? '',
        date: game.date,
        white: game.white,
        black: game.black,
      },
      statistics: null,
    });
    setShowSummaryForm(game.id);
  };

  // Put a game's blog up (it becomes public, listed in the directory), or take
  // it down again — the actions the score's suggestion offers
  const shareGame = async (gameId: string) => {
    try {
      const response = await fetch(`/api/games/${gameId}/share`, { method: 'POST' });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || `Server returned ${response.status}`);
      setBlogScores(prev => ({ ...prev, [gameId]: { ...prev[gameId], shared: true } }));
      showToast('The game is now on your blog');
    } catch (err) {
      showToast(`Could not share the game: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const unshareGame = async (gameId: string) => {
    try {
      const response = await fetch(`/api/games/${gameId}/share`, { method: 'DELETE' });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || `Server returned ${response.status}`);
      setBlogScores(prev => ({ ...prev, [gameId]: { ...prev[gameId], shared: false } }));
      showToast('The game is no longer on your blog');
    } catch (err) {
      showToast(`Could not un-share the game: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  if (loading) {
    return (
      <div className="max-w-4xl mx-auto p-6">
        <p className="text-center text-gray-600">Loading games...</p>
      </div>
    );
  }

  if (loadError) {
    return (
      <div className="max-w-4xl mx-auto p-6">
        <div className="bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800 rounded-lg p-4 text-center">
          <p className="text-red-700 dark:text-red-300 font-medium mb-2">Could not load games</p>
          <p className="text-red-600 dark:text-red-400 text-sm mb-3">{loadError}</p>
          <button
            onClick={loadGames}
            className="px-4 py-2 bg-red-600 hover:bg-red-700 text-white rounded text-sm font-medium"
          >
            Retry
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="max-w-4xl mx-auto p-6">
      {/* Toast notification */}
      {toast.show && (
        <div className="fixed top-4 right-4 bg-green-500 text-white px-6 py-3 rounded-lg shadow-lg z-50">
          {toast.message}
        </div>
      )}

      <div className="flex justify-between items-center mb-6">
        <h1 className="text-3xl font-bold">My Games</h1>
        <button
          onClick={fetchFromChessCom}
          disabled={fetching}
          className="px-4 py-2 bg-blue-500 text-white rounded hover:bg-blue-600 disabled:bg-gray-400 text-sm flex items-center gap-1"
        >
          {fetching ? 'Fetching...' : 'Fetch from Chess.com'}
        </button>
      </div>



      {veryShort.length > 0 && (
        <p className="mb-4 text-sm text-gray-600 dark:text-gray-400">
          {showVeryShort ? 'Including ' : ''}
          {veryShort.length} very short {veryShort.length === 1 ? 'game' : 'games'}
          {showVeryShort ? '' : ' hidden'}: finished in under {SHORT_GAME_MOVES} moves, with nothing
          written about {veryShort.length === 1 ? 'it' : 'them'}.{' '}
          <button
            type="button"
            onClick={() => setShowVeryShort(shown => !shown)}
            className="font-medium text-blue-600 dark:text-blue-400 hover:underline"
          >
            {showVeryShort ? 'Hide' : 'Show'} {veryShort.length === 1 ? 'it' : 'them'}
          </button>
        </p>
      )}

      {games.length === 0 ? (
        <p className="text-center text-gray-600">
          No games found. Click &quot;Fetch from Chess.com&quot; to import your games.
        </p>
      ) : (
        <div className="space-y-4">
          {listedGames.map((game) => {
            const badge = getResultBadge(game.result);
            return (
              <div
                key={game.id}
                className="border rounded-lg p-4 hover:shadow-md transition-shadow dark:border-gray-700"
              >
                {/* Top row: result badge + game info */}
                <div className="flex items-start gap-3">
                  {badge ? (
                    <div className={`shrink-0 mt-0.5 w-12 py-1 rounded-md text-xs font-bold text-center ${badge.className}`}>
                      {badge.label}
                    </div>
                  ) : (
                    <div className="shrink-0 mt-0.5 w-12 py-1 rounded-md text-xs font-bold text-center bg-gray-100 dark:bg-gray-700 text-gray-400 dark:text-gray-500 border border-gray-200 dark:border-gray-600">
                      —
                    </div>
                  )}
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <h3 className="text-base font-semibold">
                        {game.white} vs {game.black}
                      </h3>
                      {game.analysisCompleted && (
                        <span className="text-xs bg-green-100 dark:bg-green-900 text-green-800 dark:text-green-200 px-2 py-0.5 rounded-full whitespace-nowrap">
                          ✓ Analyzed (depth {game.analysisDepth ?? '?'})
                        </span>
                      )}
                      {blogScores[game.id] && (
                        <span
                          title={`Blog score ${blogScores[game.id].score}/100 — ${blogScores[game.id].reason}`}
                          className={`text-xs px-2 py-0.5 rounded-full whitespace-nowrap ${
                            blogScores[game.id].verdict === 'strong'
                              ? 'bg-purple-100 dark:bg-purple-900 text-purple-700 dark:text-purple-300'
                              : blogScores[game.id].verdict === 'decent'
                                ? 'bg-blue-100 dark:bg-blue-900 text-blue-700 dark:text-blue-300'
                                : 'bg-gray-100 dark:bg-gray-700 text-gray-500 dark:text-gray-400'
                          }`}
                        >
                          ✍ Blog {blogScores[game.id].score}/100
                        </span>
                      )}
                    </div>
                    <p className="text-sm text-gray-500 dark:text-gray-400 mt-0.5">
                      {new Date(game.date).toLocaleDateString()}
                    </p>
                  </div>
                </div>

                {/* The score's suggestion, against the sharing bar: share a game
                    at or above it that isn't shared, take down a shared one
                    below it */}
                {(() => {
                  const blogScore = blogScores[game.id];
                  if (!blogScore || blogShareBar === null) return null;
                  if (!blogScore.shared && blogScore.score >= blogShareBar) {
                    return (
                      <div className="mt-2 flex items-center gap-2 flex-wrap text-sm">
                        <span className="text-green-700 dark:text-green-300">
                          Worth sharing ({blogScore.score}/100)
                        </span>
                        {blogScore.hasSummary ? (
                          <button
                            onClick={() => shareGame(game.id)}
                            className="px-3 py-1 bg-purple-600 hover:bg-purple-700 text-white rounded text-sm"
                          >
                            Share it
                          </button>
                        ) : (
                          <button
                            onClick={() => openPostGameSummary(game)}
                            className="px-3 py-1 bg-purple-600 hover:bg-purple-700 text-white rounded text-sm"
                          >
                            Write summary
                          </button>
                        )}
                      </div>
                    );
                  }
                  if (blogScore.shared && blogScore.score < blogShareBar) {
                    return (
                      <div className="mt-2 flex items-center gap-2 flex-wrap text-sm">
                        <span className="text-amber-700 dark:text-amber-300">
                          Below your sharing bar ({blogScore.score}/100) — worth taking down?
                        </span>
                        <button
                          onClick={() => unshareGame(game.id)}
                          className="px-3 py-1 bg-gray-200 dark:bg-gray-700 hover:bg-gray-300 dark:hover:bg-gray-600 rounded text-sm"
                        >
                          Un-share
                        </button>
                      </div>
                    );
                  }
                  return null;
                })()}

                {/* Analysis progress bar */}
                {analyzing === game.id && analysisProgress && (
                  <div className="mt-2">
                    <div className="flex items-center gap-2 text-sm text-gray-600">
                      <span>Analyzing...</span>
                      <span>{analysisProgress.current}/{analysisProgress.total} moves</span>
                    </div>
                    <div className="w-full bg-gray-200 rounded-full h-2 mt-1">
                      <div
                        className="bg-blue-500 h-2 rounded-full transition-all"
                        style={{ width: `${(analysisProgress.current / analysisProgress.total) * 100}%` }}
                      />
                    </div>
                  </div>
                )}

                {/* AI Thinking progress bar */}
                {analyzingThinking === game.id && (
                  <div className="mt-2">
                    <div className="flex items-center justify-between text-sm text-gray-600 dark:text-gray-400">
                      <span>AI analyzing entries...</span>
                      {thinkingProgress && thinkingProgress.total > 0 ? (
                        <span>
                          {thinkingProgress.current >= thinkingProgress.total
                            ? 'Finishing...'
                            : `${thinkingProgress.current} of ${thinkingProgress.total} done`}
                        </span>
                      ) : (
                        <span>Starting...</span>
                      )}
                    </div>
                    <div className="w-full bg-gray-200 dark:bg-gray-700 rounded-full h-2 mt-1 overflow-hidden">
                      <div
                        className={`h-2 rounded-full transition-all duration-500 ${
                          thinkingProgress && thinkingProgress.total > 0
                            ? 'bg-cyan-500'
                            : 'bg-cyan-400 animate-pulse'
                        }`}
                        style={{
                          width: thinkingProgress && thinkingProgress.total > 0
                            ? `${Math.max(4, (thinkingProgress.current / thinkingProgress.total) * 100)}%`
                            : '100%',
                        }}
                      />
                    </div>
                  </div>
                )}

                {/* Bottom row: action buttons */}
                <div className="flex flex-wrap gap-2 mt-3">
                  <Link
                    href={`/games/${game.id}`}
                    className="px-3 py-1 bg-gray-200 dark:bg-gray-700 rounded hover:bg-gray-300 dark:hover:bg-gray-600 text-sm"
                  >
                    View
                  </Link>
                  {game.result !== null && (game.analysisCompleted ? (
                    <>
                      <Link
                        href={`/games/${game.id}/analysis`}
                        className="px-3 py-1 bg-green-500 text-white rounded hover:bg-green-600 text-sm"
                      >
                        View Analysis
                      </Link>
                      <button
                        onClick={() => analyzeGame(game.id)}
                        disabled={analyzing === game.id}
                        className="px-3 py-1 bg-orange-500 text-white rounded hover:bg-orange-600 disabled:bg-gray-400 text-sm"
                      >
                        Re-run engine
                      </button>
                    </>
                  ) : (
                    <button
                      onClick={() => analyzeGame(game.id)}
                      disabled={analyzing === game.id}
                      className="px-3 py-1 bg-blue-500 text-white rounded hover:bg-blue-600 disabled:bg-gray-400 text-sm flex items-center gap-1"
                    >
                      {analyzing === game.id ? (
                        <>
                          <span className="animate-spin">⚙️</span>
                          Analyzing...
                        </>
                      ) : (
                        'Analyze'
                      )}
                    </button>
                  ))}
                  {game.result !== null && game.analysisCompleted && gamesWithEntries.has(game.id) && (
                    <>
                      {gamesWithThoughts.has(game.id) && (
                      <button
                        onClick={() => analyzeThinking(game.id)}
                        disabled={analyzingThinking === game.id}
                        className="px-3 py-1 bg-cyan-500 text-white rounded hover:bg-cyan-600 disabled:bg-gray-400 text-sm flex items-center gap-1"
                      >
                        {analyzingThinking === game.id ? (
                          <>
                            <span className="animate-spin">⚙️</span>
                            AI...
                          </>
                        ) : gamesWithAiReviews.has(game.id) ? (
                          '🧠 Re-analyze with AI'
                        ) : (
                          '🧠 Analyze Thinking'
                        )}
                      </button>
                      )}
                      {game.analysisCompleted && !existingSummaries.has(game.id) && (
                        <button
                          onClick={() => openPostGameSummary(game)}
                          className="px-3 py-1 bg-blue-500 text-white rounded hover:bg-blue-600 text-sm flex items-center gap-1"
                        >
                          🏁 Summary
                        </button>
                      )}
                      {game.analysisCompleted && existingSummaries.has(game.id) && (
                        <Link
                          href="/journal"
                          className="px-3 py-1 bg-blue-100 dark:bg-blue-900 text-blue-700 dark:text-blue-300 rounded hover:bg-blue-200 dark:hover:bg-blue-800 text-sm"
                        >
                          🏁 View Summary
                        </Link>
                      )}
                    </>
                  )}
                  {game.result !== null && game.analysisCompleted && gamesWithEntries.has(game.id) && (
                    <button
                      onClick={() => {
                        setShowBlogModal(game.id);
                        setBlogGameData({ opponent: game.opponent, result: game.result });
                      }}
                      className="px-3 py-1 bg-purple-600 hover:bg-purple-700 text-white rounded text-sm"
                    >
                      Blog Post
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {showSummaryForm && summaryGameData && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4">
          <div className="w-full max-w-lg max-h-[90vh] overflow-y-auto">
            <PostGameSummaryForm
              gameId={summaryGameData.gameId}
              gameSnapshot={summaryGameData.gameSnapshot}
              statistics={summaryGameData.statistics}
              onSaved={(_entry, published, share) => {
                setExistingSummaries(prev => new Set([...prev, summaryGameData.gameId]));
                setShowSummaryForm(null);
                setSummaryGameData(null);
                showToast(published
                  ? '🏁 Summary saved, and the game is now on your blog'
                  : share && share.threshold !== null
                    ? `🏁 Summary saved — not shared automatically: blog score ${share.score}, below your ${share.threshold} threshold`
                    : '🏁 Post-game summary saved to journal!');
              }}
              onCancel={() => {
                setShowSummaryForm(null);
                setSummaryGameData(null);
              }}
            />
          </div>
        </div>
      )}
      {showBlogModal && blogGameData && (
        <BlogPostModal
          gameId={showBlogModal}
          opponent={blogGameData.opponent}
          result={blogGameData.result}
          onClose={() => {
            setShowBlogModal(null);
            setBlogGameData(null);
          }}
        />
      )}
    </div>
  );
}
