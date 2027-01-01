'use client';

import { useEffect, useState } from 'react';
import { isGameOver } from '@/lib/game-status';
import { shortModelName } from '@/lib/model-catalog';
import type { SuggestedField, SummarySuggestion } from '@/lib/summary-suggest';

/** A little longer than the server's own deadline (maxDuration in the suggest route). */
const SUGGEST_TIMEOUT_MS = 300_000;

interface Statistics {
  totalMoves: number;
  accuracy: number | null;
  blunders: number;
  mistakes: number;
  inaccuracies: number;
  averageCentipawnLoss: number | null;
}

interface GameSnapshot {
  opponent: string;
  result: string | null;
  date: string;
  white: string;
  black: string;
}

interface PostGameSummaryFormProps {
  gameId: string;
  gameSnapshot: GameSnapshot | null;
  statistics: Statistics | null;
  /** `published`: whether saving also shared the game's blog; `share`: the
   * auto-share decision — the game's blog score and the threshold it was judged
   * against, null when the game isn't over (nothing to decide) */
  onSaved: (
    entry: any,
    published: boolean,
    share: { score: number; threshold: number | null } | null,
  ) => void;
  onCancel: () => void;
}

export default function PostGameSummaryForm({
  gameId,
  gameSnapshot,
  statistics,
  onSaved,
  onCancel,
}: PostGameSummaryFormProps) {
  const [reflections, setReflections] = useState({
    whatWentWell: '',
    mistakes: '',
    lessonsLearned: '',
    nextSteps: '',
  });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  // A suggested draft: put straight into the sections that were empty, and
  // offered beside the ones that already had something written
  const [suggesting, setSuggesting] = useState(false);
  const [suggestError, setSuggestError] = useState('');
  const [suggestedBy, setSuggestedBy] = useState<string | null>(null);
  const [filled, setFilled] = useState<Set<SuggestedField>>(new Set());
  const [offered, setOffered] = useState<Partial<SummarySuggestion>>({});
  const [elapsed, setElapsed] = useState(0);
  useEffect(() => {
    if (!suggesting) return;
    setElapsed(0);
    const started = Date.now();
    const timer = setInterval(() => setElapsed(Math.round((Date.now() - started) / 1000)), 1000);
    return () => clearInterval(timer);
  }, [suggesting]);

  const handleSuggest = async () => {
    setSuggesting(true);
    setSuggestError('');
    try {
      const res = await fetch('/api/journal/post-game-summary/suggest', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ gameId }),
        signal: AbortSignal.timeout(SUGGEST_TIMEOUT_MS),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.suggestion) throw new Error(data.error || `Server returned ${res.status}`);
      const suggestion = data.suggestion as SummarySuggestion;
      const nowFilled = new Set<SuggestedField>();
      const nowOffered: Partial<SummarySuggestion> = {};
      setReflections(prev => {
        const next = { ...prev };
        for (const key of Object.keys(suggestion) as SuggestedField[]) {
          const text = suggestion[key]?.trim();
          if (!text) continue;
          if (!prev[key].trim()) {
            next[key] = text;
            nowFilled.add(key);
          } else if (prev[key].trim() !== text) {
            nowOffered[key] = text;
          }
        }
        return next;
      });
      setFilled(nowFilled);
      setOffered(nowOffered);
      setSuggestedBy(typeof data.model === 'string' ? data.model : null);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setSuggestError(
        err instanceof DOMException && err.name === 'TimeoutError'
          ? 'The suggestion took too long. Try a faster model or a lower effort in Settings.'
          : message || 'Could not suggest a summary'
      );
    } finally {
      setSuggesting(false);
    }
  };

  const takeOffer = (key: SuggestedField, how: 'replace' | 'append') => {
    const text = offered[key];
    if (!text) return;
    setReflections(prev => ({ ...prev, [key]: how === 'replace' ? text : `${prev[key].trimEnd()}\n${text}` }));
    setOffered(prev => ({ ...prev, [key]: undefined }));
    setFilled(prev => new Set(prev).add(key));
  };

  const handleSave = async () => {
    setSaving(true);
    setError('');
    try {
      const res = await fetch('/api/journal/post-game-summary', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ gameId, reflections }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to save');
      onSaved(data.entry, data.published === true, data.share ?? null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save summary');
    } finally {
      setSaving(false);
    }
  };

  const resultLabel = gameSnapshot?.result
    ? gameSnapshot.result.charAt(0).toUpperCase() + gameSnapshot.result.slice(1)
    : 'Unknown result';

  // ── Is this game worth blogging? ─────────────────────────────────────────
  // Asked for as the form opens, so by the time the author is writing their
  // reflections they know whether the game is one for the blog. One small
  // model call; if it can't be made, the banner just stays away.
  const [assessment, setAssessment] = useState<{
    score: number;
    verdict: 'strong' | 'decent' | 'weak';
    reason: string;
  } | null>(null);
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch('/api/games/blog-suggestions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ gameId }),
          signal: AbortSignal.timeout(60000),
        });
        const data = await res.json().catch(() => ({}));
        if (!cancelled && res.ok && data.assessment) setAssessment(data.assessment);
      } catch {
        // The assessment is a nicety; the form works without it
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [gameId]);

  return (
    <div className="border-2 border-blue-400 rounded-xl bg-blue-50 dark:bg-blue-950/30 dark:border-blue-600 p-5 space-y-4">
      {/* Header */}
      <div className="flex items-start justify-between">
        <div>
          <div className="flex items-center gap-2">
            <span className="text-xl">🏁</span>
            <h2 className="text-lg font-bold text-blue-800 dark:text-blue-200">
              Post-Game Summary
            </h2>
            <span className="text-xs bg-blue-200 dark:bg-blue-800 text-blue-800 dark:text-blue-200 px-2 py-0.5 rounded-full font-medium">
              New
            </span>
          </div>
          {gameSnapshot && (
            <p className="text-sm text-gray-600 dark:text-gray-400 mt-0.5">
              vs. {gameSnapshot.opponent} · {resultLabel} ·{' '}
              {new Date(gameSnapshot.date).toLocaleDateString()}
            </p>
          )}
        </div>
        <button
          onClick={onCancel}
          className="text-gray-400 hover:text-gray-600 dark:hover:text-gray-300 text-xl leading-none"
          aria-label="Cancel"
        >
          ×
        </button>
      </div>

      {/* Is this game one for the blog? */}
      {assessment && (
        <div
          className={`rounded-lg p-3 border text-sm ${
            assessment.verdict === 'strong'
              ? 'bg-green-50 dark:bg-green-900/20 border-green-200 dark:border-green-800 text-green-800 dark:text-green-300'
              : assessment.verdict === 'decent'
                ? 'bg-blue-50 dark:bg-blue-900/20 border-blue-200 dark:border-blue-800 text-blue-800 dark:text-blue-300'
                : 'bg-gray-50 dark:bg-gray-800 border-gray-200 dark:border-gray-700 text-gray-600 dark:text-gray-400'
          }`}
          role="note"
        >
          <span className="font-semibold">
            {assessment.verdict === 'strong'
              ? 'Worth blogging'
              : assessment.verdict === 'decent'
                ? 'Could be worth blogging'
                : 'Not a strong blog candidate'}
          </span>
          {' '}({assessment.score}/100): {assessment.reason}
        </div>
      )}

      {/* Statistics */}
      {statistics && (
        <div className="bg-white dark:bg-gray-800 rounded-lg p-3 border border-blue-200 dark:border-blue-700">
          <h3 className="text-xs font-semibold text-gray-500 dark:text-gray-400 uppercase tracking-wide mb-2">
            Game Statistics
          </h3>
          <div className="grid grid-cols-2 sm:grid-cols-3 gap-x-4 gap-y-1 text-sm">
            {statistics.accuracy !== null && (
              <div className="flex justify-between">
                <span className="text-gray-500 dark:text-gray-400">Accuracy</span>
                <span className="font-semibold text-gray-800 dark:text-gray-200">
                  {statistics.accuracy}%
                </span>
              </div>
            )}
            <div className="flex justify-between">
              <span className="text-gray-500 dark:text-gray-400">Total moves</span>
              <span className="font-semibold text-gray-800 dark:text-gray-200">
                {statistics.totalMoves}
              </span>
            </div>
            {statistics.averageCentipawnLoss !== null && (
              <div className="flex justify-between">
                <span className="text-gray-500 dark:text-gray-400">Avg CP loss</span>
                <span className="font-semibold text-gray-800 dark:text-gray-200">
                  {statistics.averageCentipawnLoss}
                </span>
              </div>
            )}
            <div className="flex justify-between">
              <span className="text-red-500">Blunders</span>
              <span className="font-semibold text-red-600 dark:text-red-400">
                {statistics.blunders}
              </span>
            </div>
            <div className="flex justify-between">
              <span className="text-orange-500">Mistakes</span>
              <span className="font-semibold text-orange-600 dark:text-orange-400">
                {statistics.mistakes}
              </span>
            </div>
            <div className="flex justify-between">
              <span className="text-yellow-500">Inaccuracies</span>
              <span className="font-semibold text-yellow-600 dark:text-yellow-500">
                {statistics.inaccuracies}
              </span>
            </div>
          </div>
        </div>
      )}

      {/* Reflection fields */}
      <div className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-semibold text-gray-700 dark:text-gray-300">
            Your Reflections
          </h3>
          <button
            type="button"
            onClick={handleSuggest}
            disabled={suggesting || saving}
            title="Drafts each section from your comments on this game, the AI reviews, the engine's verdicts and your earlier summaries, with the model chosen for AI analysis"
            className="text-sm px-3 py-1.5 rounded-lg bg-purple-600 hover:bg-purple-700 disabled:bg-purple-300 dark:disabled:bg-purple-900 text-white font-medium transition-colors"
          >
            {suggesting ? `✨ Reading your comments… ${elapsed}s` : suggestedBy ? '✨ Suggest again' : '✨ Suggest from my comments'}
          </button>
        </div>
        {suggesting && (
          <p className="text-xs text-gray-500 dark:text-gray-400">
            Going through your comments on this game, the AI reviews and your earlier summaries for patterns. This can take a minute.
          </p>
        )}
        {suggestError && (
          <p role="alert" className="text-sm text-red-600 dark:text-red-400">{suggestError}</p>
        )}
        {suggestedBy && !suggesting && (
          <p className="text-xs text-purple-700 dark:text-purple-300">
            ✨ Drafted by {shortModelName(suggestedBy)} from your comments and earlier summaries. Edit it to your own words before saving.
            {Object.values(offered).some(Boolean) && ' Where you had already written something, the suggestion is shown under it.'}
          </p>
        )}

        {[
          {
            key: 'whatWentWell' as const,
            label: '✅ What went well?',
            placeholder: 'Strong opening prep, good endgame technique...',
          },
          {
            key: 'mistakes' as const,
            label: '❌ Key mistakes',
            placeholder: 'Missed tactic on move 23, time pressure in the endgame...',
          },
          {
            key: 'lessonsLearned' as const,
            label: '📚 Lessons learned',
            placeholder: 'Always look for rook sacrifices, calculate one move deeper...',
          },
          {
            key: 'nextSteps' as const,
            label: '🎯 Next steps',
            placeholder: 'Practice rook endgames, study the Sicilian Najdorf...',
          },
        ].map(({ key, label, placeholder }) => (
          <div key={key}>
            <label className="block text-xs font-medium text-gray-600 dark:text-gray-400 mb-1">
              {label}
              {filled.has(key) && (
                <span className="ml-2 font-normal text-purple-600 dark:text-purple-300">✨ suggested</span>
              )}
            </label>
            <textarea
              value={reflections[key]}
              onChange={(e) =>
                setReflections((prev) => ({ ...prev, [key]: e.target.value }))
              }
              placeholder={placeholder}
              rows={5}
              className="w-full text-sm border border-gray-300 dark:border-gray-600 rounded-lg px-3 py-2 bg-white dark:bg-gray-800 text-gray-800 dark:text-gray-200 placeholder-gray-400 focus:outline-none focus:ring-2 focus:ring-blue-400 dark:focus:ring-blue-500 resize-none"
            />
            {offered[key] && (
              <div className="mt-1 rounded-lg border border-purple-200 dark:border-purple-800 bg-purple-50 dark:bg-purple-950/30 p-2 space-y-2">
                <p className="text-xs font-medium text-purple-700 dark:text-purple-300">✨ Suggested</p>
                <p className="text-sm text-gray-800 dark:text-gray-200 whitespace-pre-wrap">{offered[key]}</p>
                <div className="flex gap-2 text-xs">
                  <button type="button" onClick={() => takeOffer(key, 'replace')} className="px-2 py-1 rounded bg-purple-600 hover:bg-purple-700 text-white">
                    Use instead
                  </button>
                  <button type="button" onClick={() => takeOffer(key, 'append')} className="px-2 py-1 rounded border border-purple-300 dark:border-purple-700 text-purple-700 dark:text-purple-300 hover:bg-purple-100 dark:hover:bg-purple-900">
                    Add below mine
                  </button>
                  <button type="button" onClick={() => setOffered(prev => ({ ...prev, [key]: undefined }))} className="px-2 py-1 rounded text-gray-500 hover:text-gray-700 dark:hover:text-gray-300">
                    Dismiss
                  </button>
                </div>
              </div>
            )}
          </div>
        ))}
      </div>

      {error && (
        <p className="text-sm text-red-600 dark:text-red-400">{error}</p>
      )}

      {isGameOver(gameSnapshot?.result) && (
        <p className="text-xs text-gray-500 dark:text-gray-400">
          Saving also shares this game’s blog and lists it in your directory.
        </p>
      )}

      {/* Actions */}
      <div className="flex gap-2 pt-1">
        <button
          onClick={handleSave}
          disabled={saving}
          className="flex-1 bg-blue-500 hover:bg-blue-600 disabled:bg-gray-400 text-white text-sm font-medium px-4 py-2 rounded-lg transition-colors"
        >
          {saving ? 'Saving...' : '🏁 Save Summary'}
        </button>
        <button
          onClick={onCancel}
          className="px-4 py-2 text-sm text-gray-600 dark:text-gray-400 hover:text-gray-800 dark:hover:text-gray-200 border border-gray-300 dark:border-gray-600 rounded-lg transition-colors"
        >
          Cancel
        </button>
      </div>
    </div>
  );
}
