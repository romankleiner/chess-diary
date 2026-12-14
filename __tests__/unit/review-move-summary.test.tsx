import { describe, it, expect } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import React from 'react';
import { ReviewMoveSummary, type ReviewMoveLookup } from '@/components/ReviewMoveSummary';
import type { ReviewMove } from '@/lib/review-eval';

const html = (lookup: ReviewMoveLookup) => renderToStaticMarkup(<ReviewMoveSummary lookup={lookup} />);
const text = (lookup: ReviewMoveLookup) => html(lookup).replace(/<[^>]+>/g, '');
const move = (over: Partial<ReviewMove> = {}): ReviewMoveLookup => ({
  status: 'found',
  move: { played: 'Rc3', bestMove: 'Ne5', evalBefore: 0.4, evalAfter: -0.3, moveQuality: 'inaccuracy', centipawnLoss: 70, ...over },
});

describe('ReviewMoveSummary', () => {
  it('shows the move, its category in colour, the eval before and after, and the engine’s move', () => {
    expect(text(move())).toBe('♜c3Inaccuracy70 cp lostEval +0.40 → -0.30Best: ♞e5');
    expect(html(move())).toContain('bg-yellow-100');
  });

  it('says so when the move played was the engine’s choice', () => {
    expect(text(move({ bestMove: 'Rc3', centipawnLoss: 0, moveQuality: 'excellent' }))).toBe('♜c3ExcellentEval +0.40 → -0.30✓ The engine’s best move');
  });

  it('reads a forced mate as mate, and leaves out what isn’t known', () => {
    const shown = text(move({ evalBefore: undefined, evalAfter: 100, bestMove: undefined, moveQuality: undefined, centipawnLoss: undefined }));
    expect(shown).toBe('♜c3Eval +Mate');
  });

  it('explains when there is nothing to show', () => {
    expect(text({ status: 'loading' })).toMatch(/Looking up/);
    expect(text({ status: 'not-analysed' })).toMatch(/No engine analysis for this game yet/);
    expect(text({ status: 'no-match' })).toMatch(/for this move/);
    expect(text({ status: 'failed' })).toMatch(/could not be loaded/);
  });
});
