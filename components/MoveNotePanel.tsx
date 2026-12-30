'use client';

import { useState } from 'react';
import { Figurines } from '@/components/Figurines';
import { MAX_QUESTION_LENGTH, normSan } from '@/lib/entry-anchors';
import { getLocalTimestamp } from '@/lib/timestamps';

/** A journal entry as the game review page has it: without its images. */
export interface NoteEntry {
  id: number;
  gameId: string;
  entryType: string;
  content: string;
  timestamp: string;
  date?: string;
  moveNumber?: number | null;
  moveNotation?: string | null;
  myMove?: string | null;
  fen?: string | null;
  addedAfterGame?: boolean;
  /** For an after-game question, the author's own explanation of the move, shown
   *  after the reader guesses. Stored in the same place as any post-game review. */
  postReview?: { content?: string; timestamp?: string; type?: string; [key: string]: unknown } | null;
}

/**
 * Whether a question names the move it asks for, which would give it away: the
 * reader sees the question before they guess. Check and mate marks don't count.
 */
export function namesTheMove(question: string, san: string): boolean {
  const move = normSan(san);
  if (!move) return false;
  return question
    .split(/[\s,;:.!?()"“”'‘’]+/)
    .some(word => word && normSan(word.replace(/^\d+\.+/, '')) === move);
}

/**
 * Under a move of mine on the game review page: what I wrote about it during
 * the game, or else a question for blog readers, written now. The blog asks the
 * question before the reader guesses the move.
 */
export function MoveNotePanel({ gameId, ply, san, thoughts, question, onSaved, onDeleted, onClose }: {
  gameId: string;
  ply: number;
  /** The move I played */
  san: string;
  /** What I wrote about the move during the game */
  thoughts: NoteEntry[];
  /** The question already written for it, if there is one */
  question: NoteEntry | null;
  onSaved: (entry: NoteEntry) => void;
  onDeleted: (id: number) => void;
  onClose: () => void;
}) {
  const [text, setText] = useState(question?.content ?? '');
  const [answer, setAnswer] = useState(question?.postReview?.content ?? '');
  const [busy, setBusy] = useState<'saving' | 'deleting' | null>(null);
  const [error, setError] = useState<string | null>(null);

  const moveLabel = `${Math.floor(ply / 2) + 1}${ply % 2 === 0 ? '.' : '...'} ${san}`;
  const unchanged =
    text.trim() === (question?.content ?? '').trim() &&
    answer.trim() === (question?.postReview?.content ?? '').trim();

  const save = async () => {
    setBusy('saving');
    setError(null);
    const trimmedAnswer = answer.trim();
    try {
      const response = question
        ? await fetch(`/api/journal/${question.id}`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              content: text.trim(),
              postReview: trimmedAnswer
                ? { ...(question.postReview ?? {}), content: trimmedAnswer, timestamp: getLocalTimestamp(), type: 'manual' }
                : null,
            }),
          })
        : await fetch(`/api/games/${encodeURIComponent(gameId)}/questions`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ply, content: text.trim(), answer: trimmedAnswer || undefined }),
          });
      const data = await response.json().catch(() => ({}));
      if (!response.ok || !data.entry) throw new Error(data.error || `Server returned ${response.status}`);
      onSaved(data.entry);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'The question could not be saved');
    } finally {
      setBusy(null);
    }
  };

  const remove = async () => {
    if (!question || !confirm('Delete this question? It will no longer be on the blog.')) return;
    setBusy('deleting');
    setError(null);
    try {
      const response = await fetch(`/api/journal/${question.id}`, { method: 'DELETE' });
      if (!response.ok) throw new Error(`Server returned ${response.status}`);
      onDeleted(question.id);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'The question could not be deleted');
      setBusy(null);
    }
  };

  return (
    <div className="rounded-lg border border-purple-200 dark:border-purple-800 bg-white dark:bg-gray-900 p-4 space-y-3 text-sm">
      <div className="flex items-center justify-between gap-4">
        <p className="font-semibold text-gray-800 dark:text-gray-200">
          <Figurines>{moveLabel}</Figurines>
        </p>
        <button onClick={onClose} className="text-gray-400 hover:text-gray-600 dark:hover:text-gray-200" aria-label="Close">
          ✕
        </button>
      </div>

      {thoughts.length > 0 ? (
        thoughts.map(entry => (
          <div key={entry.id} className="border-l-4 border-purple-400 pl-3 space-y-1">
            <p className="text-xs font-semibold uppercase tracking-wider text-purple-700 dark:text-purple-300">
              💭 During the game · {new Date(entry.timestamp).toLocaleDateString()}
            </p>
            <p className="whitespace-pre-wrap text-gray-800 dark:text-gray-200"><Figurines>{entry.content}</Figurines></p>
          </div>
        ))
      ) : (
        <>
          <div>
            <label htmlFor={`question-${ply}`} className="text-xs font-semibold uppercase tracking-wider text-purple-700 dark:text-purple-300">
              ❓ A question for blog readers
            </label>
            <p className="text-gray-500 dark:text-gray-400 mt-0.5">
              Readers see it when they reach this move, before they guess it, and it costs them no points.
              It is marked on the blog as written after the game.
            </p>
          </div>
          <textarea
            id={`question-${ply}`}
            value={text}
            onChange={e => setText(e.target.value)}
            maxLength={MAX_QUESTION_LENGTH}
            rows={3}
            autoFocus
            placeholder="Here I played a sacrifice to seal the game. What was my move?"
            className="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-lg bg-white dark:bg-gray-800 text-gray-900 dark:text-gray-100 focus:outline-none focus:ring-2 focus:ring-purple-400"
          />
          {namesTheMove(text, san) && (
            <p className="text-amber-700 dark:text-amber-400">
              ⚠ The question names the move (<Figurines>{san}</Figurines>), so readers would see the answer before they guess.
            </p>
          )}

          <div>
            <label htmlFor={`answer-${ply}`} className="text-xs font-semibold uppercase tracking-wider text-emerald-700 dark:text-emerald-300">
              💡 Why the move was good (optional)
            </label>
            <p className="text-gray-500 dark:text-gray-400 mt-0.5">
              Shown after the reader guesses, next to the engine&apos;s verdict. Leave it blank to let the engine speak for itself.
            </p>
          </div>
          <textarea
            id={`answer-${ply}`}
            value={answer}
            onChange={e => setAnswer(e.target.value)}
            maxLength={MAX_QUESTION_LENGTH}
            rows={4}
            placeholder="A sacrifice opens the file against the king: after Rxf7 Kxf7, Qh5+ picks up the bishop and I'm winning."
            className="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-lg bg-white dark:bg-gray-800 text-gray-900 dark:text-gray-100 focus:outline-none focus:ring-2 focus:ring-emerald-400"
          />

          {error && <p role="alert" className="text-red-600 dark:text-red-400">{error}</p>}
          <div className="flex gap-2 flex-wrap">
            <button
              onClick={save}
              disabled={busy !== null || !text.trim() || unchanged}
              className="px-3 py-1.5 bg-purple-600 hover:bg-purple-700 disabled:bg-gray-300 dark:disabled:bg-gray-600 text-white rounded-lg"
            >
              {busy === 'saving' ? 'Saving…' : question ? 'Save changes' : 'Save question'}
            </button>
            {question && (
              <button
                onClick={remove}
                disabled={busy !== null}
                className="px-3 py-1.5 border border-red-300 dark:border-red-700 text-red-700 dark:text-red-300 hover:bg-red-50 dark:hover:bg-red-900/30 disabled:opacity-50 rounded-lg"
              >
                {busy === 'deleting' ? 'Deleting…' : 'Delete'}
              </button>
            )}
            <button
              onClick={onClose}
              disabled={busy !== null}
              className="px-3 py-1.5 border border-gray-300 dark:border-gray-600 text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-800 rounded-lg"
            >
              Cancel
            </button>
          </div>
        </>
      )}
    </div>
  );
}
