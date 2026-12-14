/** How a move's category is named and coloured. Browser-safe. */
import type { MoveQualityKey } from './analysis-utils';

export const QUALITY_NAME: Record<MoveQualityKey, string> = {
  book: 'Book', excellent: 'Excellent', good: 'Good', inaccuracy: 'Inaccuracy', mistake: 'Mistake', blunder: 'Blunder',
};

// Same colours as the legend on the analysis page: the blog's engine review and move
// list, and the header of the box a post-game review is typed in.
export const QUALITY_BADGE: Record<MoveQualityKey, string> = {
  book:       'bg-purple-100 text-purple-800 dark:bg-purple-900 dark:text-purple-200',
  excellent:  'bg-green-100 text-green-800 dark:bg-green-900 dark:text-green-200',
  good:       'bg-blue-100 text-blue-800 dark:bg-blue-900 dark:text-blue-200',
  inaccuracy: 'bg-yellow-100 text-yellow-800 dark:bg-yellow-900 dark:text-yellow-200',
  mistake:    'bg-orange-100 text-orange-800 dark:bg-orange-900 dark:text-orange-200',
  blunder:    'bg-red-100 text-red-800 dark:bg-red-900 dark:text-red-200',
};
