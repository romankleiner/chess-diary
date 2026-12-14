'use client';

import { Figurines } from '@/components/Figurines';
import { QUALITY_BADGE, QUALITY_NAME } from '@/lib/move-quality-style';
import { formatPawnsFine } from '@/lib/position-eval';
import type { ReviewMove } from '@/lib/review-eval';

/** What is known of the engine's view of the move a review is about. */
export type ReviewMoveLookup =
  | { status: 'loading' }
  | { status: 'found'; move: ReviewMove }
  | { status: 'not-analysed' }  // the engine hasn't been run on the game
  | { status: 'no-match' }      // it has, but not for this move (e.g. the entry records one that wasn't played)
  | { status: 'failed' };

const NOTES: Record<Exclude<ReviewMoveLookup['status'], 'found'>, string> = {
  loading: 'Looking up the engine analysis…',
  'not-analysed': 'No engine analysis for this game yet.',
  'no-match': 'No engine analysis found for this move.',
  failed: 'The engine analysis could not be loaded.',
};

/**
 * The engine's verdict on the move being written about, above the box the review
 * is typed in: the move, its category, the evaluation before and after, and what
 * the engine would have played.
 */
export function ReviewMoveSummary({ lookup }: { lookup: ReviewMoveLookup }) {
  if (lookup.status !== 'found') {
    return <p className="mb-2 text-xs text-amber-800 dark:text-amber-200" role="status">{NOTES[lookup.status]}</p>;
  }

  const { played, bestMove, evalBefore, evalAfter, moveQuality, centipawnLoss } = lookup.move;
  const quality = moveQuality && moveQuality in QUALITY_BADGE ? (moveQuality as keyof typeof QUALITY_BADGE) : null;
  return (
    <div className="mb-3 flex flex-wrap items-center gap-x-4 gap-y-1 text-sm text-gray-800 dark:text-gray-200" role="status">
      <span className="flex items-center gap-2">
        <span className="font-semibold"><Figurines>{played}</Figurines></span>
        {quality && <span className={`px-2 py-0.5 rounded text-xs font-semibold ${QUALITY_BADGE[quality]}`}>{QUALITY_NAME[quality]}</span>}
        {!!centipawnLoss && <span className="text-xs text-gray-600 dark:text-gray-400">{centipawnLoss} cp lost</span>}
      </span>
      <span title="From White's side: + is better for White">
        Eval{' '}
        <span className="font-mono">
          {evalBefore !== undefined && <>{formatPawnsFine(evalBefore)} → </>}
          <span className="font-semibold">{formatPawnsFine(evalAfter)}</span>
        </span>
      </span>
      {bestMove && (
        <span>
          {bestMove === played
            ? <span className="text-green-700 dark:text-green-400">✓ The engine’s best move</span>
            : <>Best: <span className="font-semibold"><Figurines>{bestMove}</Figurines></span></>}
        </span>
      )}
    </div>
  );
}
