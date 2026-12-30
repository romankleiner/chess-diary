import { describe, it, expect } from 'vitest';
import {
  buildSuggestionPrompt,
  hasMaterial,
  parseSuggestion,
  pastSummariesToSend,
  type PastSummary,
  type SuggestionMaterial,
} from '@/lib/summary-suggest';

const material = (over: Partial<SuggestionMaterial> = {}): SuggestionMaterial => ({
  game: { color: 'black', opponent: 'rival99', result: 'win', date: '2026-12-20' },
  statistics: { accuracy: 88, blunders: 1, mistakes: 2, inaccuracies: 3, averageCentipawnLoss: 31, totalMoves: 40 },
  moves: [
    { move: '17... Nd4', verdict: 'mistake, lost 120 centipawns, the engine preferred Be6', thinking: 'The knight jumps in.', postReview: 'I rushed this.', aiReview: 'You missed Bxd4.' },
    { move: '30... Rxf2', verdict: 'excellent', thinking: null, postReview: 'The sacrifice won.', aiReview: null },
  ],
  misses: [{ move: '24... h5', quality: 'blunder', centipawnLoss: 310, bestMove: 'Kg7' }],
  pastSummaries: [
    { date: '2026-11-02', opponent: 'old_foe', result: 'loss', accuracy: 75, reflections: { mistakes: 'Rushed knight moves again.', lessonsLearned: 'Slow down in the middlegame.' } },
  ],
  ...over,
});

describe('buildSuggestionPrompt', () => {
  const prompt = buildSuggestionPrompt(material());

  it('gives the game, its statistics and my side', () => {
    expect(prompt).toContain('I played black against rival99 (2026-12-20). Result: win.');
    expect(prompt).toContain('accuracy 88%, 1 blunders, 2 mistakes, 3 inaccuracies over 40 moves, average loss 31 centipawns');
  });

  it('gives each commented move with its verdict and every voice, labelled', () => {
    expect(prompt).toContain('### 17... Nd4 (engine: mistake, lost 120 centipawns, the engine preferred Be6)');
    expect(prompt).toContain('My thinking during the game:\nThe knight jumps in.');
    expect(prompt).toContain('My review after the game:\nI rushed this.');
    expect(prompt).toContain('AI review of my thinking:\nYou missed Bxd4.');
    // A move with only a review doesn't get empty headings for the rest
    const second = prompt.slice(prompt.indexOf('### 30... Rxf2'));
    expect(second.slice(0, second.indexOf('</commented_moves>'))).not.toContain('My thinking');
  });

  it('lists the engine’s mistakes and blunders', () => {
    expect(prompt).toContain('- 24... h5: blunder, lost 310 centipawns; the engine preferred Kg7');
  });

  it('gives my earlier summaries, to find patterns, naming each game', () => {
    expect(prompt).toContain('### 2026-11-02 · vs old_foe · loss · accuracy 75%');
    expect(prompt).toContain('Key mistakes: Rushed knight moves again.');
    expect(prompt).toMatch(/name the earlier game by opponent and month/);
  });

  it('asks for the four sections as JSON, in my voice', () => {
    expect(prompt).toContain('"whatWentWell", "mistakes", "lessonsLearned", "nextSteps"');
    expect(prompt).toMatch(/first person/);
  });

  it('says so when there is nothing in a part', () => {
    const bare = buildSuggestionPrompt(material({ moves: [], misses: [], pastSummaries: [], statistics: null }));
    expect(bare).toContain('<commented_moves>\nNone.\n</commented_moves>');
    expect(bare).toContain('<my_earlier_summaries>\nNone yet.\n</my_earlier_summaries>');
    expect(bare).not.toContain('Engine statistics');
  });
});

describe('pastSummariesToSend', () => {
  const past = (date: string, text: string): PastSummary =>
    ({ date, opponent: 'x', result: 'win', accuracy: null, reflections: { lessonsLearned: text } });

  it('keeps them newest first until the limit, and leaves out empty ones', () => {
    const list = [past('2026-12-01', 'a'.repeat(100)), past('2026-11-01', ''), past('2026-10-01', 'b'.repeat(100)), past('2026-09-01', 'c'.repeat(100))];
    const kept = pastSummariesToSend(list, 300);
    expect(kept.map(p => p.date)).toEqual(['2026-12-01', '2026-10-01']);
  });
});

describe('hasMaterial', () => {
  it('needs something written about a move, or a mistake from the engine', () => {
    expect(hasMaterial(material())).toBe(true);
    expect(hasMaterial(material({ moves: [], misses: [] }))).toBe(false);
    expect(hasMaterial(material({ moves: [{ move: '1. e4', verdict: 'book', thinking: null, postReview: null, aiReview: null }], misses: [] }))).toBe(false);
    expect(hasMaterial(material({ moves: [] }))).toBe(true);
  });
});

describe('parseSuggestion', () => {
  const answer = { whatWentWell: '- Good', mistakes: '- Bad', lessonsLearned: '- Learn', nextSteps: '- Do' };

  it('reads the JSON object, fenced or with words around it', () => {
    expect(parseSuggestion(JSON.stringify(answer))).toEqual(answer);
    expect(parseSuggestion('```json\n' + JSON.stringify(answer) + '\n```')).toEqual(answer);
    expect(parseSuggestion('Here it is:\n' + JSON.stringify(answer) + '\nHope it helps.')).toEqual(answer);
  });

  it('trims each section, and turns a list into bullet lines', () => {
    expect(parseSuggestion(JSON.stringify({ ...answer, mistakes: ['Rushed', '- Missed Bxd4', ''], nextSteps: '  - Do  ' })))
      .toEqual({ ...answer, mistakes: '- Rushed\n- Missed Bxd4', nextSteps: '- Do' });
  });

  it('leaves a missing section empty', () => {
    expect(parseSuggestion(JSON.stringify({ mistakes: '- Bad' }))).toEqual({ whatWentWell: '', mistakes: '- Bad', lessonsLearned: '', nextSteps: '' });
  });

  it('is null with no object, broken JSON, or nothing in any section', () => {
    expect(parseSuggestion('I could not do that.')).toBeNull();
    expect(parseSuggestion('{"mistakes": "- Bad"')).toBeNull();
    expect(parseSuggestion('{"other": "x"}')).toBeNull();
    expect(parseSuggestion('[1, 2]')).toBeNull();
  });
});
