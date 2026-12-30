import { describe, it, expect } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { GameWalkthrough, MoveSectionCard, SectionBody, type MoveSection } from '@/components/blog-shared';
import { MoveNotePanel, namesTheMove, type NoteEntry } from '@/components/MoveNotePanel';

const PGN = '1. e4 e5 2. Nf3 Nc6 3. Bb5 a6';
const QUESTION = 'Here I struck in the centre at once. What was my move?';

const section = (over: Partial<MoveSection> = {}): MoveSection => ({
  type: 'move',
  header: 'Move 1: e4',
  timestamp: '2026-12-29T10:00:00.000Z',
  fen: 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1',
  userColor: 'white',
  thinking: QUESTION,
  moveNotation: 'e4',
  opponentLastMove: null,
  plyIndex: 0,
  engineEval: null,
  aiReview: null,
  postReview: null,
  addedAfterGame: true,
  ...over,
});

describe('A question written after the game, on the blog', () => {
  // The first card opens at its move, so the reader is at the puzzle
  const html = renderToStaticMarkup(<GameWalkthrough pgn={PGN} userColor="white" sections={[section()]} />);

  it('asks the question before the reader guesses', () => {
    expect(html).toContain(QUESTION);
    expect(html).toContain('Find my move on the board');
  });

  it('says it was written after the game, not during it', () => {
    expect(html).toContain('Written after the game');
    expect(html).not.toContain('My thinking');
  });

  it('has no thinking to reveal, which would cost the reader points', () => {
    expect(html).not.toContain('Reveal thinking');
    expect(html).toContain('Skip');
  });

  it('is not repeated as thinking once the move is solved', () => {
    const solved = renderToStaticMarkup(<SectionBody section={section({ postReview: 'It worked.' })} phase="complete" />);
    expect(solved).not.toContain(QUESTION);
    expect(solved).toContain('It worked.');
  });

  it('shows my explanation in its own block once the reader guesses', () => {
    const solved = renderToStaticMarkup(
      <SectionBody section={section({ postReview: 'Central control before anything else.' })} phase="complete" />
    );
    expect(solved).toContain('Why the move was good');
    expect(solved).toContain('Central control before anything else.');
    // And not under the regular post-game label
    expect(solved).not.toContain('My post-game analysis');
  });

  it('leaves a regular move\'s post-game analysis under its usual label', () => {
    const solved = renderToStaticMarkup(
      <SectionBody section={section({ addedAfterGame: false, postReview: 'In hindsight, Nc3 was neater.' })} phase="complete" />
    );
    expect(solved).toContain('My post-game analysis');
    expect(solved).not.toContain('Why the move was good');
  });

  it('leaves a thought from the game hidden until revealed, as before', () => {
    const during = renderToStaticMarkup(
      <GameWalkthrough pgn={PGN} userColor="white" sections={[section({ addedAfterGame: false, thinking: 'Centre first.' })]} />
    );
    expect(during).toContain('Reveal thinking');
    expect(during).not.toContain('Centre first.');
  });

  it('is asked up front on the simpler card too, which can be given up at once', () => {
    const card = renderToStaticMarkup(<MoveSectionCard section={section()} />);
    expect(card).toContain(QUESTION);
    expect(card).toContain('Written after the game');
    expect(card).not.toContain('Reveal thinking');
    expect(card).toContain('Give up');
  });
});

describe('namesTheMove', () => {
  it('spots the move in the question, however it is written', () => {
    expect(namesTheMove('I played Rxf7 here, why?', 'Rxf7+')).toBe(true);
    expect(namesTheMove('Was 23. rxf7 sound?', 'Rxf7')).toBe(true);
    expect(namesTheMove('Why did 12...Nd4! work?', 'Nd4')).toBe(true);
    expect(namesTheMove('(e4)', 'e4')).toBe(true);
  });

  it('lets a question that only hints at it through', () => {
    expect(namesTheMove('Here I sacrificed on f7. What was my move?', 'Rxf7')).toBe(false);
    expect(namesTheMove('The e4 pawn mattered', 'exd5')).toBe(false);
    expect(namesTheMove('', 'e4')).toBe(false);
  });
});

describe('MoveNotePanel', () => {
  const props = { gameId: 'g1', ply: 4, san: 'Bb5', onSaved: () => {}, onDeleted: () => {}, onClose: () => {} };
  const thought: NoteEntry = { id: 1, gameId: 'g1', entryType: 'thought', content: 'Pinning the knight.', timestamp: '2026-03-10T10:00:00.000Z' };

  it('shows what I wrote during the game, with nothing to edit', () => {
    const html = renderToStaticMarkup(<MoveNotePanel {...props} thoughts={[thought]} question={null} />);
    expect(html).toContain('Pinning the knight.');
    expect(html).toContain('During the game');
    expect(html).not.toContain('<textarea');
  });

  it('offers a question on a move with no comment, named by its number', () => {
    const html = renderToStaticMarkup(<MoveNotePanel {...props} thoughts={[]} question={null} />);
    expect(html).toContain('<textarea');
    expect(html).toContain('Save question');
    expect(html).not.toContain('Delete');
    expect(html).toContain('3.');
  });

  it('opens a question already written, to change or delete it', () => {
    const question = { ...thought, id: 2, content: 'Where does the bishop go?', addedAfterGame: true };
    const html = renderToStaticMarkup(<MoveNotePanel {...props} thoughts={[]} question={question} />);
    expect(html).toContain('Where does the bishop go?');
    expect(html).toContain('Save changes');
    expect(html).toContain('Delete');
  });

  it('warns when the question gives the move away', () => {
    const question = { ...thought, id: 2, content: 'Why Bb5?', addedAfterGame: true };
    const html = renderToStaticMarkup(<MoveNotePanel {...props} thoughts={[]} question={question} />);
    expect(html).toContain('readers would see the answer');
  });

  it('names a Black move with an ellipsis', () => {
    const html = renderToStaticMarkup(<MoveNotePanel {...props} ply={5} san="a6" thoughts={[]} question={null} />);
    expect(html).toContain('3... a6');
  });

  it('offers a second textarea to explain why the move is good', () => {
    const html = renderToStaticMarkup(<MoveNotePanel {...props} thoughts={[]} question={null} />);
    expect(html).toContain('Why the move was good');
    // Two textareas: one for the question, one for the explanation
    expect(html.match(/<textarea/g)?.length).toBe(2);
  });

  it('prefills the explanation when editing a question that already has one', () => {
    const question = {
      ...thought, id: 2, content: 'Where does the bishop go?', addedAfterGame: true,
      postReview: { content: 'Bb5 pins the knight to a king on e8.' },
    };
    const html = renderToStaticMarkup(<MoveNotePanel {...props} thoughts={[]} question={question} />);
    expect(html).toContain('Bb5 pins the knight to a king on e8.');
  });
});
