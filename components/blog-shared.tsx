'use client';

/**
 * Shared types, constants, and interactive components used by both
 * BlogPostModal (in-app modal) and /blog/[gameId] (public page).
 */

import { QUALITY_BADGE, QUALITY_NAME } from '@/lib/move-quality-style';
import React, { useRef, useState, useMemo, useEffect, useCallback, useId } from 'react';
import dynamic from 'next/dynamic';
import Image from 'next/image';
import { Chess } from 'chess.js';
import { splitNotation } from '@/lib/notation';
import { Figurines } from '@/components/Figurines';
import { splitLinks } from '@/lib/linkify';
import { chesscomProfileUrl } from '@/lib/players';
import { formatPawns } from '@/lib/position-eval';
import { earnsMoveOn, playerPawns, rateEngineBest, rateGuess, topLinePawns } from '@/lib/guess-eval';
import type { GuessRating } from '@/lib/guess-eval';
import {
  MY_MOVE, addAttempt, emptyLedger, failAttempt, giveUp, hasPending, hasTried, isOutOfTries, judgeGuess,
  rateAttempt, scorePosition, solve, summarizeScores, triesLeft,
} from '@/lib/guess-score';
import type { Ledger, PositionScore } from '@/lib/guess-score';
import { ScoreBreakdown, ScoreCard, ScoreLegend, TriesLeft, formatPoints } from '@/components/blog-score';
import type { ScoreRow } from '@/components/blog-score';
import { MOVE_QUALITIES, displayCpLoss, getMoveQuality } from '@/lib/analysis-utils';
import type { AnalysisSummary, MoveQualityKey, SideSummary } from '@/lib/analysis-utils';

// react-chessboard uses browser drag APIs — must be client-only.
const Chessboard = dynamic(
  () => import('react-chessboard').then(m => m.Chessboard),
  { ssr: false }
);

// ─── Types ────────────────────────────────────────────────────────────────────

export interface EngineEval {
  moveQuality: string;
  centipawnLoss: number;
  evaluation: number;          // white-POV, pawn units
  bestMoveSan?: string | null; // engine's preferred move, when different from played
  topLine?: string | null;     // the engine's line from there in numbered SAN, when different from played
  depth?: number | null;       // search depth of the stored analysis; a guess is checked as deeply
}

export interface MoveSection {
  type: 'move';
  header: string;              // e.g. "Move 2: Nf3"
  timestamp: string;           // ISO timestamp
  fen: string | null;
  userColor: 'white' | 'black';
  thinking: string;
  moveNotation: string | null;      // SAN of the played move
  opponentLastMove: string | null;  // decoded, e.g. "Nc4 (c3-c4)"
  plyIndex: number | null;          // 0-based ply of this move in the game PGN, null if unmatched
  engineEval: EngineEval | null;
  aiReview: string | null;
  postReview: string | null;
  /** Written after the game as a question for the reader (`thinking` holds it), so
   *  it is shown before they guess and costs them nothing. Absent on older posts. */
  addedAfterGame?: boolean;
}

// 'puzzle'          — board shown; guess by dragging pieces
// 'thinking_shown'  — thinking revealed; board still interactive
// 'complete'        — the move is solved (guessed or given up): thinking, engine
//                     check, AI commentary and post-game review are all shown
export type SectionPhase = 'puzzle' | 'thinking_shown' | 'complete';

// ─── Constants ────────────────────────────────────────────────────────────────

export const QUALITY_STYLE: Record<string, { label: string; color: string }> = {
  excellent:  { label: '✓ Excellent',  color: 'text-green-600 dark:text-green-400'   },
  good:       { label: '✓ Good',       color: 'text-blue-600 dark:text-blue-400'     },
  inaccuracy: { label: '⚠ Inaccuracy', color: 'text-yellow-600 dark:text-yellow-400' },
  mistake:    { label: '✗ Mistake',    color: 'text-orange-600 dark:text-orange-400' },
  blunder:    { label: '✗✗ Blunder',   color: 'text-red-600 dark:text-red-400'       },
};

// Darker shades of QUALITY_STYLE's colours, for body-size text: the -600s are only
// ~3:1 on a white or grey background, these reach 4.5:1 or better.
const QUALITY_TEXT: Record<string, string> = {
  excellent:  'text-green-700 dark:text-green-400',
  good:       'text-blue-700 dark:text-blue-400',
  inaccuracy: 'text-yellow-700 dark:text-yellow-400',
  mistake:    'text-orange-700 dark:text-orange-400',
  blunder:    'text-red-700 dark:text-red-400',
};

// Stored evaluations carry a forced mate as ±100, which reads better as "+Mate".
export function formatEval(v: number): string {
  return formatPawns(v);
}

// Normalise SAN for comparison: strip check/mate symbols, trim, lower-case.
export function normSan(s: string): string {
  return s.replace(/[+#?!]/g, '').trim().toLowerCase();
}

// ─── Inline renderer ──────────────────────────────────────────────────────────
// Within a paragraph: converts **text** markers to <strong>, turns web addresses
// into links, and sets chess notation ("9...Bxd2+ 10. Nxd2", "Nf3", "O-O") apart
// from the words around it in a monospaced, tinted chip. Chips can wrap across
// lines (box-decoration-clone repaints the tint on each line) and stay upright
// inside italic text. Pieces are drawn as figurines (♞f3) here and wherever the
// blog shows a move.

function Notation({ children }: { children: string }) {
  return (
    <span
      data-notation
      className="not-italic rounded px-1 py-0.5 font-mono text-[0.9em] font-medium box-decoration-clone bg-slate-200 text-slate-900 dark:bg-slate-700/70 dark:text-slate-50"
    >
      <Figurines>{children}</Figurines>
    </span>
  );
}

// The name of a line being calculated -- "(a)", "(a3)", "(iii)" -- is not a move,
// so it is not set like one: indigo rather than slate, in the text's own face rather
// than monospace, so the two read differently at a glance.
function BranchLabel({ children }: { children: string }) {
  return (
    <span
      data-branch-label
      className="not-italic whitespace-nowrap rounded px-1.5 py-0.5 text-[0.85em] font-semibold bg-indigo-100 text-indigo-800 ring-1 ring-inset ring-indigo-300 dark:bg-indigo-900/60 dark:text-indigo-100 dark:ring-indigo-700"
    >
      {children}
    </span>
  );
}

/**
 * How a stretch of text is read. `branchLabels` is for the author's own words only:
 * there `(a3)` names the third sub-variation of variation a, while in the AI's text
 * a lone `(e4)` really is the pawn.
 */
export interface ProseOptions {
  branchLabels?: boolean;
}

/** The author's own words (their thinking, post-game review and summary), where branch labels are theirs. */
export const AUTHOR_WORDS: ProseOptions = { branchLabels: true };

function renderNotation(text: string, options: ProseOptions, startsLine: boolean): React.ReactNode {
  return splitNotation(text, { ...options, startsLine }).map((segment, i) =>
    segment.kind === 'move' ? <Notation key={i}>{segment.text}</Notation> :
    segment.kind === 'branch' ? <BranchLabel key={i}>{segment.text}</BranchLabel> :
    segment.text
  );
}

// Web addresses become links that open in a new tab (so a reader's progress
// through the walkthrough isn't lost). Addresses are split out first, so text
// inside one is never mistaken for chess notation. Only http(s) addresses are
// ever linked (see lib/linkify.ts), and long ones wrap rather than push the
// card wider than a phone.
function renderTextSegments(text: string, options: ProseOptions, startsLine: boolean): React.ReactNode {
  return splitLinks(text).map((segment, i) =>
    segment.href ? (
      <a
        key={i}
        href={segment.href}
        target="_blank"
        rel="noopener noreferrer"
        className="text-blue-700 underline underline-offset-2 hover:text-blue-900 dark:text-blue-300 dark:hover:text-blue-200 [overflow-wrap:anywhere]"
      >
        {segment.text}
      </a>
    ) : (
      // Only the piece that opens the text can open a line
      <React.Fragment key={i}>{renderNotation(segment.text, options, startsLine && i === 0)}</React.Fragment>
    )
  );
}

export function renderInline(text: string, options: ProseOptions = {}): React.ReactNode {
  const parts = text.split(/(\*\*[^*]+\*\*)/g);
  return parts.map((part, i) =>
    part.startsWith('**') && part.endsWith('**')
      ? <strong key={i}>{renderTextSegments(part.slice(2, -2), options, false)}</strong>
      // Only the first piece of a line starts it; what follows a bold phrase carries on
      : <React.Fragment key={i}>{renderTextSegments(part, options, i === 0)}</React.Fragment>
  );
}

// ─── Prose renderer ───────────────────────────────────────────────────────────
// Splits text into paragraphs on blank lines and preserves single line breaks
// within a paragraph. Each segment also runs through renderInline so **foo**
// markers and chess notation still work. Use this anywhere a journal entry or
// AI summary is rendered, so the author's intended formatting survives.

export function renderProse(text: string, paragraphClass?: string, options: ProseOptions = {}): React.ReactNode {
  const cls = paragraphClass ?? '';
  const paragraphs = text.split(/\n{2,}/);
  return paragraphs.map((para, pi) => {
    const lines = para.split('\n');
    return (
      <p key={pi} className={cls}>
        {lines.map((line, li) => (
          <React.Fragment key={li}>
            {renderInline(line, options)}
            {li < lines.length - 1 && <br />}
          </React.Fragment>
        ))}
      </p>
    );
  });
}

// ─── Commentary boxes ─────────────────────────────────────────────────────────
// Each voice in a move's write-up gets the same box: a small tinted label strip
// over a plain, larger, higher-contrast body, so the text stands out from its
// header. The colour tells the voices apart: purple for the author's thinking
// (as in the overall-summary card), cyan for the AI, amber for the post-game
// review. `footer` holds secondary facts such as the move that was played.

type CommentaryTone = 'thinking' | 'question' | 'ai' | 'postgame' | 'answer';

// Written out in full so Tailwind sees every class.
const TONES: Record<CommentaryTone, {
  icon: string; label: string; box: string; header: string; title: string; footer: string;
}> = {
  thinking: {
    icon: '💭', label: 'My thinking',
    box:    'border-purple-200 dark:border-purple-800 border-l-purple-400 dark:border-l-purple-500',
    header: 'bg-purple-50 dark:bg-purple-900/30 border-purple-200 dark:border-purple-800',
    title:  'text-purple-700 dark:text-purple-300',
    footer: 'bg-purple-50/50 dark:bg-purple-900/20 border-purple-100 dark:border-purple-900/60',
  },
  question: {
    icon: '❓', label: 'Written after the game',
    box:    'border-purple-200 dark:border-purple-800 border-l-purple-400 dark:border-l-purple-500',
    header: 'bg-purple-50 dark:bg-purple-900/30 border-purple-200 dark:border-purple-800',
    title:  'text-purple-700 dark:text-purple-300',
    footer: 'bg-purple-50/50 dark:bg-purple-900/20 border-purple-100 dark:border-purple-900/60',
  },
  ai: {
    icon: '🤖', label: 'AI analysis',
    box:    'border-cyan-200 dark:border-cyan-800 border-l-cyan-400 dark:border-l-cyan-500',
    header: 'bg-cyan-50 dark:bg-cyan-900/30 border-cyan-200 dark:border-cyan-800',
    title:  'text-cyan-800 dark:text-cyan-300',
    footer: 'bg-cyan-50/50 dark:bg-cyan-900/20 border-cyan-100 dark:border-cyan-900/60',
  },
  postgame: {
    icon: '📝', label: 'My post-game analysis',
    box:    'border-amber-200 dark:border-amber-800 border-l-amber-400 dark:border-l-amber-500',
    header: 'bg-amber-50 dark:bg-amber-900/30 border-amber-200 dark:border-amber-800',
    title:  'text-amber-800 dark:text-amber-300',
    footer: 'bg-amber-50/50 dark:bg-amber-900/20 border-amber-100 dark:border-amber-900/60',
  },
  answer: {
    icon: '💡', label: 'Why the move was good',
    box:    'border-emerald-200 dark:border-emerald-800 border-l-emerald-400 dark:border-l-emerald-500',
    header: 'bg-emerald-50 dark:bg-emerald-900/30 border-emerald-200 dark:border-emerald-800',
    title:  'text-emerald-800 dark:text-emerald-300',
    footer: 'bg-emerald-50/50 dark:bg-emerald-900/20 border-emerald-100 dark:border-emerald-900/60',
  },
};

interface CommentaryBlockProps {
  children: React.ReactNode;
  footer?: React.ReactNode;
  /** Smaller type, for the older compact card. */
  compact?: boolean;
}

function CommentaryBlock({ tone, children, footer, compact = false }: CommentaryBlockProps & {
  tone: CommentaryTone;
}) {
  const t = TONES[tone];
  return (
    <div className={`rounded-lg overflow-hidden shadow-sm border border-l-4 ${t.box}`}>
      <div className={`flex items-center gap-2 px-4 py-2 border-b ${t.header}`}>
        <span aria-hidden="true">{t.icon}</span>
        <span className={`text-xs font-semibold uppercase tracking-wider ${t.title}`}>
          {t.label}
        </span>
      </div>
      <div
        className={`px-4 py-3 bg-white dark:bg-gray-900 text-gray-900 dark:text-gray-50 leading-relaxed space-y-4 ${
          compact ? 'text-sm' : 'text-base'
        }`}
      >
        {children}
      </div>
      {footer && (
        <div className={`px-4 py-2 border-t text-sm text-gray-600 dark:text-gray-400 ${t.footer}`}>
          {footer}
        </div>
      )}
    </div>
  );
}

export const ThinkingBlock = (props: CommentaryBlockProps) => <CommentaryBlock tone="thinking" {...props} />;
export const QuestionBlock = (props: CommentaryBlockProps) => <CommentaryBlock tone="question" {...props} />;
export const AiAnalysisBlock = (props: CommentaryBlockProps) => <CommentaryBlock tone="ai" {...props} />;
export const PostGameBlock = (props: CommentaryBlockProps) => <CommentaryBlock tone="postgame" {...props} />;
export const AnswerBlock = (props: CommentaryBlockProps) => <CommentaryBlock tone="answer" {...props} />;

// ─── Inline PGN navigator ─────────────────────────────────────────────────────

const START_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKB1R w KQkq - 0 1';

export function PgnViewer({ pgn, userColor }: { pgn: string; userColor: 'white' | 'black' }) {
  const [moveIdx, setMoveIdx] = useState(-1);

  const { fens, sans } = useMemo(() => {
    try {
      const chess = new Chess();
      chess.loadPgn(pgn);
      const moves = chess.history({ verbose: true });
      const fenList = [moves[0]?.before ?? START_FEN, ...moves.map((m: any) => m.after)];
      return { fens: fenList, sans: moves.map((m: any) => m.san as string) };
    } catch {
      return { fens: [START_FEN], sans: [] };
    }
  }, [pgn]);

  const total      = sans.length;
  const currentFen = fens[moveIdx + 1] ?? fens[0];

  const movePairs: Array<{ white: string; black?: string; pairIdx: number }> = [];
  for (let i = 0; i < sans.length; i += 2) {
    movePairs.push({ white: sans[i], black: sans[i + 1], pairIdx: i / 2 });
  }

  return (
    <div className="space-y-3">
      <div className="flex justify-center">
        <Image
          src={`/api/board-image?fen=${encodeURIComponent(currentFen)}&pov=${userColor}`}
          alt="Board position"
          width={280}
          height={280}
          className="rounded border border-gray-200 dark:border-gray-600"
          unoptimized
        />
      </div>

      <div className="flex items-center justify-center gap-2 text-gray-700 dark:text-gray-300">
        {[
          { label: '⏮', action: () => setMoveIdx(-1),                              disabled: moveIdx === -1        },
          { label: '◀', action: () => setMoveIdx(i => Math.max(-1, i - 1)),         disabled: moveIdx === -1        },
          { label: '▶', action: () => setMoveIdx(i => Math.min(total - 1, i + 1)),  disabled: moveIdx === total - 1 },
          { label: '⏭', action: () => setMoveIdx(total - 1),                        disabled: moveIdx === total - 1 },
        ].map(({ label, action, disabled }) => (
          <button
            key={label}
            onClick={action}
            disabled={disabled}
            className="w-8 h-8 flex items-center justify-center rounded hover:bg-gray-100 dark:hover:bg-gray-700 disabled:opacity-30 disabled:cursor-default text-lg transition-colors"
          >
            {label}
          </button>
        ))}
        <span className="text-xs tabular-nums text-gray-500 dark:text-gray-400 ml-1 w-16 text-center">
          {moveIdx === -1 ? 'Start' : `${moveIdx + 1} / ${total}`}
        </span>
      </div>

      {movePairs.length > 0 && (
        <div className="max-h-28 overflow-y-auto border border-gray-200 dark:border-gray-600 rounded text-xs font-mono">
          {movePairs.map(({ white, black, pairIdx }) => {
            const whiteIdx = pairIdx * 2;
            const blackIdx = pairIdx * 2 + 1;
            return (
              <div key={pairIdx} className="flex items-center border-b border-gray-100 dark:border-gray-700 last:border-0">
                <span className="w-8 px-2 py-1 text-gray-400 select-none shrink-0">{pairIdx + 1}.</span>
                <button
                  onClick={() => setMoveIdx(whiteIdx)}
                  className={`flex-1 text-left px-2 py-1 transition-colors ${
                    moveIdx === whiteIdx
                      ? 'bg-purple-100 dark:bg-purple-900/50 text-purple-800 dark:text-purple-200'
                      : 'hover:bg-gray-50 dark:hover:bg-gray-700 text-gray-700 dark:text-gray-300'
                  }`}
                >
                  <Figurines>{white}</Figurines>
                </button>
                {black !== undefined ? (
                  <button
                    onClick={() => setMoveIdx(blackIdx)}
                    className={`flex-1 text-left px-2 py-1 transition-colors ${
                      moveIdx === blackIdx
                        ? 'bg-purple-100 dark:bg-purple-900/50 text-purple-800 dark:text-purple-200'
                        : 'hover:bg-gray-50 dark:hover:bg-gray-700 text-gray-700 dark:text-gray-300'
                    }`}
                  >
                    <Figurines>{black}</Figurines>
                  </button>
                ) : (
                  <div className="flex-1" />
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

// ─── Interactive move section card ────────────────────────────────────────────

export function MoveSectionCard({ section }: { section: MoveSection }) {
  const hasPuzzle   = !!section.moveNotation;
  const hasBoard    = !!section.fen;
  const canInteract = hasPuzzle && hasBoard; // interactive board requires both

  const [phase, setPhase]           = useState<SectionPhase>(hasPuzzle ? 'puzzle' : 'complete');
  const [boardFen, setBoardFen]     = useState<string>(section.fen ?? 'start');
  const [feedback, setFeedback]     = useState<'correct' | 'wrong' | null>(null);
  const [boardWidth, setBoardWidth] = useState(280);

  // Text-input fallback (when there's a move notation but no FEN)
  const [guess, setGuess] = useState('');
  const inputRef          = useRef<HTMLInputElement>(null);

  // Click-to-move selection state
  const [selectedSquare, setSelectedSquare]         = useState<string | null>(null);
  const [highlightSquares, setHighlightSquares]     = useState<Record<string, React.CSSProperties>>({});
  // Persistent move highlight shown after a move is played (green = correct, red = wrong)
  const [moveHighlight, setMoveHighlight]           = useState<Record<string, React.CSSProperties>>({});
  const wrongMoveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Measure container to size the board responsively
  const boardContainerRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!boardContainerRef.current) return;
    const obs = new ResizeObserver(entries => {
      const w = entries[0]?.contentRect.width;
      if (w && w > 0) setBoardWidth(Math.min(Math.floor(w), 360));
    });
    obs.observe(boardContainerRef.current);
    return () => obs.disconnect();
  }, []);

  // Clear the wrong-move revert timer on unmount
  useEffect(() => () => {
    if (wrongMoveTimerRef.current) clearTimeout(wrongMoveTimerRef.current);
  }, []);

  const quality = section.engineEval
    ? (QUALITY_STYLE[section.engineEval.moveQuality] ?? null)
    : null;

  const isPuzzleActive = phase === 'puzzle' || phase === 'thinking_shown';

  // ── Square-click handler (click-to-select → click-to-move) ──────────────
  const handleSquareClick = ({
    piece,
    square,
  }: {
    piece: { pieceType: string } | null;
    square: string;
  }) => {
    if (!section.moveNotation || !section.fen || !isPuzzleActive) return;

    const isOwnPiece = (p: { pieceType: string } | null) =>
      !!p && (section.userColor === 'white'
        ? p.pieceType.startsWith('w')
        : p.pieceType.startsWith('b'));

    // Highlight the selected square + its legal destinations
    const buildSelectionHighlights = (sq: string): Record<string, React.CSSProperties> => {
      const c     = new Chess(section.fen!);
      const moves = c.moves({ square: sq as Parameters<typeof c.moves>[0]['square'], verbose: true });
      const h: Record<string, React.CSSProperties> = {
        [sq]: { backgroundColor: 'rgba(255, 215, 0, 0.55)' },
      };
      (moves as { to: string }[]).forEach(m => {
        h[m.to] = { background: 'radial-gradient(circle, rgba(0,0,0,0.18) 29%, transparent 30%)' };
      });
      return h;
    };

    // Cancel any pending wrong-move revert when the user makes a new selection
    if (wrongMoveTimerRef.current) {
      clearTimeout(wrongMoveTimerRef.current);
      wrongMoveTimerRef.current = null;
      setBoardFen(section.fen);
      setMoveHighlight({});
    }

    // Tap the already-selected square → deselect
    if (square === selectedSquare) {
      setSelectedSquare(null);
      setHighlightSquares({});
      return;
    }

    if (selectedSquare !== null) {
      // Attempt the move
      try {
        const chess = new Chess(section.fen);
        const move  = chess.move({ from: selectedSquare, to: square, promotion: 'q' });

        if (move) {
          setSelectedSquare(null);
          setHighlightSquares({});

          const fromSq = selectedSquare; // capture before state update
          if (normSan(move.san) === normSan(section.moveNotation)) {
            // ── Correct ─────────────────────────────────────────────
            setBoardFen(chess.fen());
            setMoveHighlight({
              [fromSq]: { backgroundColor: 'rgba(80, 200, 100, 0.55)' },
              [square]: { backgroundColor: 'rgba(80, 200, 100, 0.55)' },
            });
            setFeedback('correct');
            setPhase('complete');
          } else {
            // ── Wrong — show result briefly then revert ─────────────
            setBoardFen(chess.fen());
            setMoveHighlight({
              [fromSq]: { backgroundColor: 'rgba(220, 60, 60, 0.45)' },
              [square]: { backgroundColor: 'rgba(220, 60, 60, 0.45)' },
            });
            setFeedback('wrong');
            wrongMoveTimerRef.current = setTimeout(() => {
              setBoardFen(section.fen!);
              setMoveHighlight({});
              wrongMoveTimerRef.current = null;
            }, 900);
          }
          return;
        }
      } catch { /* fall through to re-select logic */ }

      // Not a valid chess move — re-select if another own piece, otherwise deselect
      if (isOwnPiece(piece)) {
        setSelectedSquare(square);
        setHighlightSquares(buildSelectionHighlights(square));
        setFeedback(null);
      } else {
        setSelectedSquare(null);
        setHighlightSquares({});
      }
      return;
    }

    // Nothing selected yet — select own piece (also clears previous wrong-move feedback)
    if (isOwnPiece(piece)) {
      setSelectedSquare(square);
      setHighlightSquares(buildSelectionHighlights(square));
      setFeedback(null);
    }
  };

  // ── Text-input fallback handler ─────────────────────────────────────────
  const checkTextGuess = () => {
    if (!section.moveNotation || !guess.trim()) return;
    if (normSan(guess) === normSan(section.moveNotation)) {
      setFeedback('correct');
      setPhase('complete');
    } else {
      setFeedback('wrong');
    }
  };

  // Hide move notation in the header until the move has been identified
  const displayHeader = (() => {
    if (!hasPuzzle || phase === 'complete') return section.header;
    const match = section.header.match(/^(Move \d+)/);
    return match ? match[1] : section.header;
  })();

  return (
    <div className="border border-gray-200 dark:border-gray-700 rounded-lg overflow-hidden">

      {/* ── Header ──────────────────────────────────────────────────── */}
      <div className="bg-gray-50 dark:bg-gray-700 px-4 py-2 flex items-center justify-between border-b border-gray-200 dark:border-gray-600">
        <span className="font-semibold text-sm text-gray-800 dark:text-gray-200">
          <Figurines>{displayHeader}</Figurines>
        </span>
        <span className="text-xs text-gray-400">
          {new Date(section.timestamp).toLocaleString([], {
            year: 'numeric', month: 'short', day: 'numeric',
            hour: '2-digit', minute: '2-digit',
          })}
        </span>
      </div>

      <div className="p-4 space-y-3">

        {/* ── Opponent's last move label ───────────────────────────── */}
        {section.opponentLastMove && (
          <p className="text-xs text-center text-gray-500 dark:text-gray-400">
            Opponent played{' '}
            <span className="font-mono font-medium"><Figurines>{section.opponentLastMove}</Figurines></span>
          </p>
        )}

        {/* ── A question written after the game, asked before the guess ── */}
        {section.addedAfterGame && (
          <QuestionBlock compact>{renderProse(section.thinking, undefined, AUTHOR_WORDS)}</QuestionBlock>
        )}

        {/* ── Interactive/display board (all puzzle sections) ─────── */}
        {/* Stays mounted after solving so position + highlights are preserved. */}
        {canInteract && (
          <div ref={boardContainerRef} className="flex justify-center">
            <div style={{ width: boardWidth, cursor: isPuzzleActive ? 'pointer' : 'default' }}>
              <Chessboard
                options={{
                  position:           boardFen,
                  boardOrientation:   section.userColor,
                  allowDragging:      false,
                  allowDrawingArrows: false,
                  // Active: respond to clicks; solved: board is display-only
                  ...(isPuzzleActive && { onSquareClick: handleSquareClick }),
                  // Selection dots take visual priority over move highlight
                  squareStyles: { ...moveHighlight, ...highlightSquares },
                  boardStyle:   { borderRadius: '4px', border: '1px solid #d1d5db' },
                }}
              />
            </div>
          </div>
        )}

        {/* ── Static board (sections without a puzzle) ────────────── */}
        {section.fen && !canInteract && (
          <div className="flex justify-center">
            <Image
              src={`/api/board-image?fen=${encodeURIComponent(section.fen)}&pov=${section.userColor}`}
              alt={`Board position: ${section.fen}`}
              width={240}
              height={240}
              className="rounded border border-gray-200 dark:border-gray-600"
              unoptimized
            />
          </div>
        )}

        {/* ── Feedback banner ──────────────────────────────────────── */}
        {feedback === 'correct' && (
          <p className="text-xs text-green-600 dark:text-green-400 font-medium">✓ Correct!</p>
        )}
        {feedback === 'wrong' && isPuzzleActive && (
          <p className="text-xs text-red-600 dark:text-red-400">
            ✗ Not quite — try a different move.
          </p>
        )}

        {/* ── Puzzle controls ───────────────────────────────────────── */}
        {isPuzzleActive && (
          <div className="space-y-2">
            {/* Text-input fallback when no FEN is stored */}
            {hasPuzzle && !hasBoard && (
              <div className="flex gap-2">
                <input
                  ref={inputRef}
                  type="text"
                  value={guess}
                  onChange={e => { setGuess(e.target.value); setFeedback(null); }}
                  onKeyDown={e => e.key === 'Enter' && checkTextGuess()}
                  placeholder="Your move (e.g. Nf3)"
                  className="flex-1 px-3 py-1.5 text-sm border border-gray-300 dark:border-gray-600 rounded-lg bg-white dark:bg-gray-900 text-gray-800 dark:text-gray-200 focus:outline-none focus:ring-2 focus:ring-purple-400"
                />
                <button
                  onClick={checkTextGuess}
                  disabled={!guess.trim()}
                  className="px-3 py-1.5 text-sm bg-purple-600 hover:bg-purple-700 disabled:bg-gray-300 dark:disabled:bg-gray-600 text-white rounded-lg transition-colors"
                >
                  Check
                </button>
              </div>
            )}

            {/* Reveal / give-up buttons */}
            <div className="flex gap-2 flex-wrap">
              {phase === 'puzzle' && !section.addedAfterGame && (
                <button
                  onClick={() => {
                    setPhase('thinking_shown');
                    setFeedback(null);
                    setSelectedSquare(null);
                    setHighlightSquares({});
                  }}
                  className="text-xs px-3 py-1.5 border border-gray-300 dark:border-gray-600 rounded-lg hover:bg-gray-50 dark:hover:bg-gray-700 text-gray-700 dark:text-gray-300 transition-colors"
                >
                  💭 Reveal thinking
                </button>
              )}
              {/* With no thinking to reveal first, a question can be given up at once */}
              {(phase === 'thinking_shown' || (phase === 'puzzle' && section.addedAfterGame)) && (
                <button
                  onClick={() => setPhase('complete')}
                  className="text-xs px-3 py-1.5 border border-gray-300 dark:border-gray-600 rounded-lg hover:bg-gray-50 dark:hover:bg-gray-700 text-gray-700 dark:text-gray-300 transition-colors"
                >
                  🏳 Give up — see analysis
                </button>
              )}
            </div>
          </div>
        )}

        {/* ── Thinking ─────────────────────────────────────────────── */}
        {(phase === 'thinking_shown' || phase === 'complete') && !section.addedAfterGame && (
          <ThinkingBlock
            compact
            footer={
              section.moveNotation && phase === 'thinking_shown' ? (
                <>
                  Move played:{' '}
                  <span className="font-mono font-semibold text-gray-800 dark:text-gray-200">
                    <Figurines>{section.moveNotation}</Figurines>
                  </span>
                </>
              ) : undefined
            }
          >
            {renderProse(section.thinking, undefined, AUTHOR_WORDS)}
          </ThinkingBlock>
        )}

        {/* ── Full analysis, once the move is solved ───────────────── */}
        {phase === 'complete' && (
          <>
            {section.aiReview && (
              <AiAnalysisBlock compact>{renderProse(section.aiReview)}</AiAnalysisBlock>
            )}

            {/* Post-game analysis — the engine's verdict leads, then my own words.
                An after-game question's explanation gets its own block instead. */}
            {(section.engineEval || (section.postReview && !section.addedAfterGame)) && (
              <PostGameBlock compact>
                {section.engineEval && (
                  <div className="space-y-1">
                    <p className="text-sm text-gray-600 dark:text-gray-400">
                      {formatEval(section.engineEval.evaluation)}
                      {quality && (
                        <span className={`ml-1 ${QUALITY_TEXT[section.engineEval.moveQuality] ?? ''}`}>
                          · {section.engineEval.moveQuality}
                        </span>
                      )}
                      {section.engineEval.centipawnLoss > 0 && (() => {
                        const shown = displayCpLoss(section.engineEval.centipawnLoss);
                        return <span> · {shown.value}{shown.clipped ? '+' : ''} cp</span>;
                      })()}
                    </p>
                    {(section.engineEval.topLine ?? section.engineEval.bestMoveSan) && (
                      <p className="text-sm text-gray-600 dark:text-gray-400">
                        Engine&apos;s top line:{' '}
                        <Notation>{(section.engineEval.topLine ?? section.engineEval.bestMoveSan) as string}</Notation>
                      </p>
                    )}
                  </div>
                )}
                {section.postReview && !section.addedAfterGame && renderProse(section.postReview, undefined, AUTHOR_WORDS)}
              </PostGameBlock>
            )}
            {section.postReview && section.addedAfterGame && (
              <AnswerBlock compact>{renderProse(section.postReview, undefined, AUTHOR_WORDS)}</AnswerBlock>
            )}
          </>
        )}
      </div>
    </div>
  );
}

// ─── Game walkthrough ─────────────────────────────────────────────────────────
// The full game is the backbone of the blog: the reader steps through the game
// from move 1 on per-entry boards. Wherever the author recorded a thought,
// playback pauses and the reader must guess the move before the entry's
// content (and the next stretch of the game) unlocks.

interface ParsedGame {
  fens: string[];                        // fens[i] = position before ply i
  sans: string[];                        // sans[i] = SAN of ply i
  moves: { from: string; to: string }[]; // from/to squares per ply
}

function parseGame(pgn: string): ParsedGame | null {
  try {
    const chess = new Chess();
    chess.loadPgn(pgn);
    const verbose = chess.history({ verbose: true });
    if (verbose.length === 0) return null;
    return {
      fens:  [verbose[0].before, ...verbose.map((m: any) => m.after as string)],
      sans:  verbose.map((m: any) => m.san as string),
      moves: verbose.map((m: any) => ({ from: m.from as string, to: m.to as string })),
    };
  } catch {
    return null;
  }
}

// Responsive board sizing shared by walkthrough cards.
// Uses a callback ref so the observer attaches whenever the measured node
// mounts — a plain useEffect+useRef would miss cards that start locked and
// only render their board (and ref target) once unlocked.
function useBoardWidth(max = 480) {
  const [width, setWidth] = useState(280);
  const obsRef = useRef<ResizeObserver | null>(null);
  const ref = useCallback((node: HTMLDivElement | null) => {
    obsRef.current?.disconnect();
    obsRef.current = null;
    if (node) {
      const obs = new ResizeObserver(entries => {
        const w = entries[0]?.contentRect.width;
        if (w && w > 0) setWidth(Math.min(Math.floor(w), max));
      });
      obs.observe(node);
      obsRef.current = obs;
    }
  }, [max]);
  return { ref, width };
}

// Header with the move notation stripped (shown before the move is known)
function maskedHeader(section: MoveSection): string {
  return section.header.match(/^(Move \d+)/)?.[1] ?? section.header;
}

function LockedCard({ title }: { title: string }) {
  return (
    <div className="border border-dashed border-gray-300 dark:border-gray-600 rounded-lg px-4 py-3 flex items-center justify-between opacity-70">
      <span className="font-semibold text-base text-gray-500 dark:text-gray-400">{title}</span>
      <span className="text-sm text-gray-400 dark:text-gray-500">🔒 Keep playing to unlock</span>
    </div>
  );
}

// Moves are counted the way players count them -- a whole move is White's move
// and Black's reply -- so 16 plies read "8", and a half-played move reads "4.5".
export function formatMoveCount(plies: number): string {
  return plies % 2 === 0 ? String(plies / 2) : `${(plies - 1) / 2}.5`;
}

// Step controls (⏮ ◀ ▶ ⏭) over a fen-index range
function StepControls({ viewIdx, minIdx, maxIdx, goTo }: {
  viewIdx: number;
  minIdx: number;
  maxIdx: number;
  goTo: (idx: number) => void;
}) {
  return (
    <div className="flex flex-wrap items-center justify-center gap-2 sm:gap-2.5 text-gray-700 dark:text-gray-300">
      {[
        { label: '⏮', action: () => goTo(minIdx),      disabled: viewIdx === minIdx },
        { label: '◀', action: () => goTo(viewIdx - 1), disabled: viewIdx === minIdx },
        { label: '▶', action: () => goTo(viewIdx + 1), disabled: viewIdx === maxIdx },
        { label: '⏭', action: () => goTo(maxIdx),      disabled: viewIdx === maxIdx },
      ].map(({ label, action, disabled }) => (
        <button
          key={label}
          onClick={action}
          disabled={disabled}
          className="w-11 h-11 sm:w-12 sm:h-12 flex items-center justify-center rounded-lg border border-gray-200 dark:border-gray-600 hover:bg-gray-100 dark:hover:bg-gray-700 disabled:opacity-30 disabled:cursor-default text-2xl transition-colors"
        >
          {label}
        </button>
      ))}
      <span className="text-sm tabular-nums text-gray-500 dark:text-gray-400 ml-1 min-w-[3.5rem] sm:min-w-[4.5rem] text-center">
        {formatMoveCount(viewIdx - minIdx)} / {formatMoveCount(maxIdx - minIdx)}
      </span>
    </div>
  );
}

// Inline SAN chips for a ply range; clicking jumps to the position after that ply.
// Moves up to `colouredThrough` are tinted by the engine's verdict (the analysis
// page's colours). Only moves the reader is past: coloured sooner, an opponent's
// blunder just before a guess would point straight at the answer.
export function MoveChips({ game, fromPly, toPly, viewIdx, goTo, guessPly, guessColor, qualities, colouredThrough = -1 }: {
  game: Pick<ParsedGame, 'sans'>;
  fromPly: number;
  toPly: number;
  viewIdx: number;
  goTo: (idx: number) => void;
  guessPly?: number;
  guessColor?: 'green' | 'amber';
  /** qualities[p] = the engine's verdict on ply p, where the analysis has one */
  qualities?: readonly (MoveQualityKey | null)[] | null;
  /** The last ply to colour; none when -1 */
  colouredThrough?: number;
}) {
  // In the wide layout the list is capped at four rows (so the board column fits
  // the window) and scrolls; keep the current move in sight as the board steps
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const list = box.current;
    const current = list?.querySelector<HTMLElement>('[data-current]');
    if (!list || !current || list.scrollHeight <= list.clientHeight) return;
    const above = current.getBoundingClientRect().top - list.getBoundingClientRect().top;
    const below = above + current.offsetHeight - list.clientHeight;
    if (above < 0) list.scrollTop += above;
    else if (below > 0) list.scrollTop += below;
  }, [viewIdx, fromPly, toPly]);

  if (toPly < fromPly) return null;
  const plies = Array.from({ length: toPly - fromPly + 1 }, (_, k) => fromPly + k);
  return (
    <div ref={box} className="flex flex-wrap gap-1 justify-center text-xs font-mono @4xl:max-h-24 @4xl:overflow-y-auto">
      {plies.map(p => {
        const num = Math.floor(p / 2) + 1;
        const label =
          p % 2 === 0     ? `${num}. ${game.sans[p]}` :
          p === fromPly   ? `${num}… ${game.sans[p]}` :
          game.sans[p];
        const isCurrent = viewIdx === p + 1;
        const quality = p <= colouredThrough ? qualities?.[p] ?? null : null;
        // A coloured chip keeps its colour when current and is ringed instead (a
        // book move's tint is the current chip's purple). The guessed move is in
        // bold; uncoloured, it shows how the reader did, as before.
        const guessCls = quality ? 'font-semibold' : guessColor === 'amber'
          ? 'text-amber-700 dark:text-amber-300 font-semibold'
          : 'text-green-700 dark:text-green-300 font-semibold';
        const tone = quality
          ? `${QUALITY_BADGE[quality]} hover:brightness-95 dark:hover:brightness-125${isCurrent ? ' ring-2 ring-inset ring-purple-600 dark:ring-purple-300' : ''}`
          : isCurrent
            ? 'bg-purple-100 dark:bg-purple-900/50 text-purple-800 dark:text-purple-200'
            : 'hover:bg-gray-100 dark:hover:bg-gray-700 text-gray-600 dark:text-gray-400';
        return (
          <button
            key={p}
            onClick={() => goTo(p + 1)}
            data-current={isCurrent || undefined}
            data-quality={quality ?? undefined}
            title={quality ? QUALITY_NAME[quality] : undefined}
            aria-label={quality ? `${label}, ${QUALITY_NAME[quality].toLowerCase()}` : undefined}
            className={`px-1.5 py-0.5 rounded transition-colors ${tone} ${p === guessPly ? guessCls : ''}`}
          >
            <Figurines>{label}</Figurines>
          </button>
        );
      })}
    </div>
  );
}

// Engine check shown once the move is revealed: the evaluation of the resulting
// position and, separately, how far the move fell short of the engine's best.
function EvalCallout({ engineEval, color }: { engineEval: EngineEval; color: 'white' | 'black' }) {
  const quality = QUALITY_STYLE[engineEval.moveQuality] ?? null;
  const lost    = engineEval.centipawnLoss;
  const shown   = displayCpLoss(lost);
  // Only present when my move wasn't the engine's top move. Older analyses have
  // no stored line, in which case the best move on its own is shown.
  const topLine = engineEval.topLine ?? engineEval.bestMoveSan ?? null;
  return (
    <div className="rounded-lg border border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-800/50 p-3 space-y-2.5">
      <div className="flex items-baseline justify-between gap-3 text-base">
        <span className="text-gray-600 dark:text-gray-400">Evaluation of the position</span>
        <span className="font-mono font-semibold text-gray-800 dark:text-gray-200">
          {formatEval(engineEval.evaluation)}
        </span>
      </div>

      {topLine && (
        <div className="border-t border-gray-200 dark:border-gray-700 pt-2.5 space-y-1.5">
          <div className="flex items-baseline justify-between gap-3 text-base">
            <span className="text-gray-600 dark:text-gray-400">Engine&apos;s top line</span>
            <span className="font-mono font-semibold text-gray-800 dark:text-gray-200">
              {formatPawns(topLinePawns(engineEval, color))}
            </span>
          </div>
          <p className="text-base leading-relaxed text-gray-900 dark:text-gray-50">
            <Notation>{topLine}</Notation>
          </p>
        </div>
      )}

      <div className="flex items-baseline justify-between gap-3 text-base border-t border-gray-200 dark:border-gray-700 pt-2.5">
        <span className="text-gray-600 dark:text-gray-400">My move vs. the engine&apos;s best</span>
        {lost > 0 ? (
          <span
            className={`font-mono font-semibold ${quality?.color ?? 'text-gray-700 dark:text-gray-300'}`}
            title={shown.clipped ? `${lost} cp (clipped — a mate missed)` : undefined}
          >
            −{(shown.value / 100).toFixed(2)}{shown.clipped ? '+' : ''}{' '}
            <span className="font-normal">({shown.value}{shown.clipped ? '+' : ''} cp)</span>
          </span>
        ) : (
          <span className="font-mono font-semibold text-green-600 dark:text-green-400">
            best move
          </span>
        )}
      </div>
      {quality && lost > 0 && (
        <p className={`text-xs ${quality.color} text-right`}>
          {quality.label}
          {/* The label counts a loss for less where the game was already decided
              (gradedCpLoss), so it can be milder than the number beside it */}
          {getMoveQuality(lost) !== engineEval.moveQuality && ' — the game was already decided'}
        </p>
      )}
    </div>
  );
}

// Entry content blocks (thinking / analysis), gated by phase. Once the move is
// solved -- guessed, or given up on -- everything the author wrote is shown.
export function SectionBody({ section, phase }: {
  section: MoveSection;
  phase: SectionPhase;
}) {
  if (phase === 'puzzle') return null;
  const solved = phase === 'complete';
  return (
    <>
      {/* A question written after the game is already shown above, before the guess */}
      {!section.addedAfterGame && (
        <ThinkingBlock>{renderProse(section.thinking, undefined, AUTHOR_WORDS)}</ThinkingBlock>
      )}

      {/* Engine eval + diff, shown as soon as the move is revealed */}
      {solved && section.engineEval && (
        <EvalCallout engineEval={section.engineEval} color={section.userColor} />
      )}

      {solved && section.aiReview && (
        <AiAnalysisBlock>{renderProse(section.aiReview)}</AiAnalysisBlock>
      )}

      {solved && section.postReview && (
        section.addedAfterGame
          ? <AnswerBlock>{renderProse(section.postReview, undefined, AUTHOR_WORDS)}</AnswerBlock>
          : <PostGameBlock>{renderProse(section.postReview, undefined, AUTHOR_WORDS)}</PostGameBlock>
      )}
    </>
  );
}

// ─── Engine check of a reader's guess ─────────────────────────────────────────
// Shown under the board after each guess that isn't my move: the position after
// their move, next to the position after mine and the engine's top line. Only
// numbers and a verdict -- no move names -- so it doesn't give my move away.

export type GuessEvalState =
  | { san: string; status: 'loading' }
  | { san: string; status: 'error'; message: string }
  | { san: string; status: 'done'; rating: GuessRating };

export function GuessEvalCard({ state, color }: {
  state: GuessEvalState;
  color: 'white' | 'black';
}) {
  return (
    <div
      role="status"
      aria-label="Engine check of your guess"
      className="rounded-lg border border-gray-200 dark:border-gray-700 border-l-4 border-l-blue-400 dark:border-l-blue-500 bg-gray-50 dark:bg-gray-800/50 p-3 space-y-2.5"
    >
      <div className="flex items-baseline justify-between gap-3 text-sm">
        <span className="font-medium text-gray-700 dark:text-gray-300">
          Engine check of your guess{' '}
          <span className="font-mono font-semibold text-gray-900 dark:text-gray-100"><Figurines>{state.san}</Figurines></span>
        </span>
        {color === 'black' && (
          <span className="text-xs text-gray-500 dark:text-gray-400 shrink-0">White&apos;s point of view</span>
        )}
      </div>

      {state.status === 'loading' && (
        <p className="text-base text-gray-600 dark:text-gray-400 animate-pulse">
          Checking your move with the engine…
        </p>
      )}

      {state.status === 'error' && (
        <p className="text-base text-amber-700 dark:text-amber-400">{state.message}</p>
      )}

      {state.status === 'done' && <GuessEvalResult rating={state.rating} color={color} />}
    </div>
  );
}

function GuessEvalResult({ rating, color }: { rating: GuessRating; color: 'white' | 'black' }) {
  const { comparison: c, guessEval } = rating;
  const label = QUALITY_STYLE[c.quality]?.label ?? null;
  const verdictColor = QUALITY_TEXT[c.quality] ?? 'text-gray-800 dark:text-gray-200';
  // The comparison works from the player's side; the numbers are shown White's
  // way up, like the engine check beside them (playerPawns flips either way).
  const rows: Array<[string, string, boolean]> = [
    ['After your move',  formatPawns(playerPawns(c.guess, color), guessEval.mate), true],
    ['After my move',    formatPawns(playerPawns(c.mine, color)),                  false],
    ["Engine's top line", formatPawns(playerPawns(c.top, color)),                  false],
  ];
  return (
    <>
      <dl className="space-y-1.5">
        {rows.map(([label, value, emphasis]) => (
          <div key={label} className="flex items-baseline justify-between gap-3 text-base">
            <dt className="text-gray-600 dark:text-gray-400">{label}</dt>
            <dd className={`font-mono font-semibold ${emphasis ? 'text-gray-900 dark:text-gray-50' : 'text-gray-800 dark:text-gray-200'}`}>
              {value}
            </dd>
          </div>
        ))}
      </dl>
      <div className="border-t border-gray-200 dark:border-gray-700 pt-2.5 space-y-0.5">
        <div className="flex items-baseline justify-between gap-3">
          <p className={`text-base font-semibold ${verdictColor}`}>{c.headline}</p>
          {label && <span className={`text-sm font-medium shrink-0 ${verdictColor}`}>{label}</span>}
        </div>
        <p className="text-base text-gray-700 dark:text-gray-300">{c.versusMine}</p>
      </div>
    </>
  );
}

// ─── Walkthrough move card ────────────────────────────────────────────────────
// One journal entry anchored to a ply. The reader steps through the moves since
// the previous entry (startPly … guessPly-1), then guesses the author's move at
// guessPly. Resolving (correct guess or give-up) reveals the entry content and
// unlocks the next card via onResolved.

type Resolution = 'guessed' | 'guessed_best' | 'guessed_better' | 'guessed_equal' | 'revealed' | 'out_of_tries';

function WalkthroughMoveCard({ section, game, startPly, guessPly, state, qualities, onResolved, onScore, contentRef }: {
  section: MoveSection;
  game: ParsedGame;
  startPly: number;
  guessPly: number;
  state: 'locked' | 'active' | 'done';
  /** The engine's verdict on each ply, coloured into the move list once this move is solved */
  qualities?: readonly (MoveQualityKey | null)[] | null;
  onResolved: () => void;
  /** Told the move's score whenever it changes (a guess, a rating that arrives late, a skip). */
  onScore?: (score: PositionScore) => void;
  /** Container holding the engine eval / thinking / analysis blocks — the
   *  walkthrough scrolls here after a guess resolves so the just-revealed
   *  content is visible (rather than jumping past it to the next card). */
  contentRef?: React.Ref<HTMLDivElement>;
}) {
  const [phase, setPhase]             = useState<SectionPhase>('puzzle');
  const [viewIdx, setViewIdx]         = useState(startPly);
  const [tempFen, setTempFen]         = useState<string | null>(null);
  // 'repeat' and 'no_tries' are guesses that were not played: a move already tried,
  // and a move when every try is spent and the last answer is still awaited
  const [feedback, setFeedback]       = useState<'correct' | 'best' | 'better' | 'equal' | 'wrong' | 'repeat' | 'no_tries' | null>(null);
  // 'guessed'        — reader played the author's actual move
  // 'guessed_best'   — reader played the engine's top move (the author didn't)
  // 'guessed_better' — reader played another move the engine rates above the author's
  // 'guessed_equal'  — reader played another move the engine rates the same as the author's
  // 'revealed'       — reader skipped the move
  // 'out_of_tries'   — reader used every try without solving it
  const [resolvedHow, setResolvedHow] = useState<Resolution | null>(null);
  // The reader's move that earned the move on, by being better than or as good as mine
  const [earnedSan, setEarnedSan] = useState<string | null>(null);

  // Everything the reader has tried here, which is what the move is scored from.
  // The ref is always the latest ledger, for handlers (and answers from the engine
  // that arrive later) that would otherwise see the one from the render they were
  // made in; the state is what renders. Every change goes through updateLedger.
  const [ledger, setLedger] = useState<Ledger>(emptyLedger);
  const ledgerRef = useRef<Ledger>(ledger);
  const nextAttemptId = useRef(1);
  const updateLedger = (change: (current: Ledger) => Ledger) => {
    const next = change(ledgerRef.current);
    if (next === ledgerRef.current) return;
    ledgerRef.current = next;
    setLedger(next);
    // Every try spent and every answer in: nothing left could solve the move, so it
    // is over. (While an answer is outstanding the last guess may yet prove good
    // enough, and a guess that does is solved in the same change as its rating.)
    if (!resolvedRef.current && isOutOfTries(next)) {
      ledgerRef.current = giveUp(next, 'out_of_tries');
      setLedger(ledgerRef.current);
      resolve('out_of_tries');
    }
  };
  const score = useMemo(() => scorePosition(ledger), [ledger]);
  const onScoreRef = useRef(onScore);
  useEffect(() => {
    onScoreRef.current = onScore;
  });
  useEffect(() => {
    // Nothing to tell the walkthrough until the reader has done something here
    if (ledger.attempts.length > 0 || ledger.ending) onScoreRef.current?.(score);
  }, [score, ledger]);

  // Engine check of the reader's latest guess. guessSeq numbers the checks so a
  // slow answer to an earlier guess can't overwrite the card for a later one.
  const [guessEval, setGuessEval] = useState<GuessEvalState | null>(null);
  const guessSeq = useRef(0);
  // A wrong guess is judged when the engine answers, which can be after the
  // reader has done something else. These let that late answer tell whether
  // it still applies: the card must not already be solved (or the move on twice
  // would unlock two cards) and must still be on the page.
  const resolvedRef = useRef(false);
  const aliveRef = useRef(true);

  const [selectedSquare, setSelectedSquare]   = useState<string | null>(null);
  const [selHighlights, setSelHighlights]     = useState<Record<string, React.CSSProperties>>({});
  const [flashHighlights, setFlashHighlights] = useState<Record<string, React.CSSProperties>>({});
  const wrongMoveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const { ref: boardRef, width: boardWidth } = useBoardWidth();
  // Unique per card — keeps each board's drag/animation state isolated so
  // multiple mounted boards don't interfere (jerky animation otherwise).
  const boardId = `wt-${useId().replace(/:/g, '')}`;

  // Set on mount as well as cleared on unmount, so a development-mode remount
  // (which runs the cleanup, then this again) doesn't leave it false
  useEffect(() => {
    aliveRef.current = true;
  }, []);

  // Clear the wrong-move revert timer on unmount, and drop any engine check still in flight
  useEffect(() => () => {
    aliveRef.current = false;
    if (wrongMoveTimerRef.current) clearTimeout(wrongMoveTimerRef.current);
    guessSeq.current++;
  }, []);

  const resolved    = resolvedHow !== null;
  const maxIdx      = resolved ? guessPly + 1 : guessPly;
  const atPuzzle    = state !== 'locked' && !resolved && viewIdx === guessPly;
  const fenBefore   = game.fens[guessPly];
  const expectedSan = game.sans[guessPly];
  const boardFen    = tempFen ?? game.fens[viewIdx];

  // Resolved-move highlight on the squares of the author's move:
  //   green  — reader played the same move, or one as good
  //   blue   — reader played a move better than mine (the engine's top move, or
  //            any other the engine scores higher than what I played)
  //   amber  — reader skipped the move or ran out of tries
  // Shown only while the board is at the position right after the move.
  const resolvedHl: Record<string, React.CSSProperties> = {};
  if (resolved && viewIdx === guessPly + 1 && !tempFen) {
    const { from, to } = game.moves[guessPly];
    const color =
      resolvedHow === 'guessed' || resolvedHow === 'guessed_equal'  ? 'rgba(80, 200, 100, 0.55)' :
      resolvedHow === 'guessed_best' || resolvedHow === 'guessed_better' ? 'rgba(96, 165, 250, 0.55)' :
                                                                      'rgba(255, 200, 60, 0.50)';
    resolvedHl[from] = { backgroundColor: color };
    resolvedHl[to]   = { backgroundColor: color };
  }

  const clearTransient = () => {
    if (wrongMoveTimerRef.current) {
      clearTimeout(wrongMoveTimerRef.current);
      wrongMoveTimerRef.current = null;
    }
    setTempFen(null);
    setFlashHighlights({});
    setSelectedSquare(null);
    setSelHighlights({});
  };

  const goTo = (idx: number) => {
    clearTransient();
    setFeedback(null);
    setViewIdx(Math.max(startPly, Math.min(maxIdx, idx)));
  };

  const resolve = (how: Resolution) => {
    // Solving a card unlocks the next one, so it must happen exactly once
    if (resolvedRef.current) return;
    resolvedRef.current = true;
    clearTransient();
    setResolvedHow(how);
    setPhase('complete');
    setViewIdx(guessPly + 1);
    onResolved();
  };

  // Skipping gives the move up for no points, from the first moment
  const skip = () => {
    updateLedger(l => giveUp(l, 'skipped'));
    resolve('revealed');
  };

  // Rate a guess that wasn't my move or the engine's top move: how the position
  // after it evaluates, against my move and the engine's top line. The answer
  // scores it, and a guess at least as good as mine earns the move on. Where the
  // section has no engine check there is nothing to rate it by (the caller has
  // recorded it as unrated), but it still used a try.
  const checkGuess = (id: number, san: string, fenAfterGuess: string) => {
    const engine = section.engineEval;
    const seq = ++guessSeq.current;
    if (!engine) {
      setGuessEval(null);
      return;
    }
    setGuessEval({ san, status: 'loading' });
    rateGuess({ fenAfterGuess, isEngineBest: false, engine, color: section.userColor })
      .then(rating => {
        const judgement = judgeGuess(rating.comparison);
        // A guess the engine scores as well as my move, or better, earns the move
        // on, as if the reader had found mine. This applies even if they have since
        // tried another move: the good one still counts, and the card then shows it.
        const earns = earnsMoveOn({
          comparison: rating.comparison,
          isEngineBest: false,
          alreadySolved: resolvedRef.current,
          stillOnPage: aliveRef.current,
        });
        // Scored whenever the answer comes, even after the move is over: a poor
        // move still costs what it costs. Rated and solved in one change, so a last
        // try that turns out good enough is not taken for one that ran out.
        if (aliveRef.current) {
          updateLedger(l => {
            const rated = rateAttempt(l, id, judgement);
            return earns ? solve(rated, id) : rated;
          });
        }
        if (earns) {
          const better = judgement.kind === 'better';
          guessSeq.current++;
          setGuessEval({ san, status: 'done', rating });
          setEarnedSan(san);
          setFeedback(better ? 'better' : 'equal');
          resolve(better ? 'guessed_better' : 'guessed_equal');
          return;
        }
        if (seq === guessSeq.current) setGuessEval({ san, status: 'done', rating });
      })
      .catch(error => {
        // Not the reader's fault, so the try is given back -- whatever they have done since
        if (aliveRef.current) updateLedger(l => failAttempt(l, id));
        if (seq !== guessSeq.current) return;
        const reason = error instanceof Error && error.message
          ? error.message
          : 'Could not check that move right now.';
        setGuessEval({ san, status: 'error', message: `${reason} That guess didn’t use up a try.` });
      });
  };

  // Playing my own move needs no comparison with itself
  const dropGuessEval = () => {
    guessSeq.current++;
    setGuessEval(null);
  };

  const isOwnColor = (pieceType: string) =>
    section.userColor === 'white' ? pieceType.startsWith('w') : pieceType.startsWith('b');

  // Cancel any pending wrong-move revert when the user interacts again
  const cancelPendingRevert = () => {
    if (wrongMoveTimerRef.current) {
      clearTimeout(wrongMoveTimerRef.current);
      wrongMoveTimerRef.current = null;
      setTempFen(null);
      setFlashHighlights({});
    }
  };

  // Show the attempted move briefly in red, then revert
  const flashRejected = (from: string, to: string, fenAfter: string, why: 'wrong' | 'repeat' | 'no_tries') => {
    setTempFen(fenAfter);
    setFlashHighlights({
      [from]: { backgroundColor: 'rgba(220, 60, 60, 0.45)' },
      [to]:   { backgroundColor: 'rgba(220, 60, 60, 0.45)' },
    });
    setFeedback(why);
    if (wrongMoveTimerRef.current) clearTimeout(wrongMoveTimerRef.current);
    wrongMoveTimerRef.current = setTimeout(() => {
      setTempFen(null);
      setFlashHighlights({});
      wrongMoveTimerRef.current = null;
    }, 900);
  };

  // Try from→to as the puzzle answer. Shared by click-to-move and drag-and-drop.
  const attemptMove = (from: string, to: string): 'correct' | 'wrong' | 'illegal' => {
    let move;
    try {
      const chess = new Chess(fenBefore);
      move = chess.move({ from, to, promotion: 'q' });
      if (!move) return 'illegal';

      const san     = move.san;
      const tried   = normSan(san);
      const engine  = section.engineEval;
      const bestSan = engine?.bestMoveSan ?? null;

      // A move already tried costs nothing: it is not played again. And once
      // every try is spent there is nothing to play, only an answer to wait for.
      if (hasTried(ledgerRef.current, san)) {
        flashRejected(from, to, chess.fen(), 'repeat');
        return 'wrong';
      }
      if (triesLeft(ledgerRef.current) === 0) {
        flashRejected(from, to, chess.fen(), 'no_tries');
        return 'wrong';
      }

      // Each guess is scored as it was played: with my thinking open or not
      const id = nextAttemptId.current++;
      const revealed = phase === 'thinking_shown';

      if (tried === normSan(expectedSan)) {
        updateLedger(l => solve(addAttempt(l, { id, san, revealed, status: 'rated', judgement: MY_MOVE }), id));
        setFeedback('correct');
        dropGuessEval();
        resolve('guessed');
        return 'correct';
      }
      // The engine preferred something different from what the author played,
      // and the reader found it — accept it and commend them. Treated like a
      // correct guess for unlocking, but the banner explains they out-played
      // the author. The board still snaps to the author's move position so
      // the game can continue from the actual line.
      if (engine && bestSan && tried === normSan(bestSan)) {
        const rating = rateEngineBest({ engine, color: section.userColor });
        const judgement = judgeGuess(rating.comparison);
        updateLedger(l => solve(addAttempt(l, { id, san, revealed, status: 'rated', judgement }), id));
        guessSeq.current++;
        setGuessEval({ san, status: 'done', rating });
        setFeedback('best');
        resolve('guessed_best');
        return 'correct';
      }
      // Wrong — it uses a try, and is rated by the engine when it can be. (Where it
      // can't, a last try that misses ends the move here and now.)
      flashRejected(from, to, chess.fen(), 'wrong');
      updateLedger(l => addAttempt(l, { id, san, revealed, status: engine ? 'pending' : 'unrated' }));
      checkGuess(id, san, chess.fen());
      return 'wrong';
    } catch {
      return 'illegal';
    }
  };

  // ── Drag-and-drop handler ───────────────────────────────────────────────
  const handlePieceDrop = ({ sourceSquare, targetSquare }: {
    piece: { pieceType: string };
    sourceSquare: string;
    targetSquare: string | null;
  }): boolean => {
    if (!atPuzzle || !targetSquare) return false;
    cancelPendingRevert();
    setSelectedSquare(null);
    setSelHighlights({});
    return attemptMove(sourceSquare, targetSquare) !== 'illegal';
  };

  // ── Square-click handler (click-to-select → click-to-move) ──────────────
  const handleSquareClick = ({ piece, square }: {
    piece: { pieceType: string } | null;
    square: string;
  }) => {
    if (!atPuzzle) return;

    const isOwnPiece = (p: { pieceType: string } | null) => !!p && isOwnColor(p.pieceType);

    const buildSelectionHighlights = (sq: string): Record<string, React.CSSProperties> => {
      const c     = new Chess(fenBefore);
      const moves = c.moves({ square: sq as Parameters<typeof c.moves>[0]['square'], verbose: true });
      const h: Record<string, React.CSSProperties> = {
        [sq]: { backgroundColor: 'rgba(255, 215, 0, 0.55)' },
      };
      (moves as { to: string }[]).forEach(m => {
        h[m.to] = { background: 'radial-gradient(circle, rgba(0,0,0,0.18) 29%, transparent 30%)' };
      });
      return h;
    };

    cancelPendingRevert();

    // Tap the already-selected square → deselect
    if (square === selectedSquare) {
      setSelectedSquare(null);
      setSelHighlights({});
      return;
    }

    if (selectedSquare !== null) {
      const outcome = attemptMove(selectedSquare, square);
      if (outcome !== 'illegal') {
        setSelectedSquare(null);
        setSelHighlights({});
        return;
      }
      // Not a legal move — re-select if another own piece, otherwise deselect
      if (isOwnPiece(piece)) {
        setSelectedSquare(square);
        setSelHighlights(buildSelectionHighlights(square));
        setFeedback(null);
      } else {
        setSelectedSquare(null);
        setSelHighlights({});
      }
      return;
    }

    // Nothing selected yet — select own piece (also clears previous wrong-move feedback)
    if (isOwnPiece(piece)) {
      setSelectedSquare(square);
      setSelHighlights(buildSelectionHighlights(square));
      setFeedback(null);
    }
  };

  if (state === 'locked') return <LockedCard title={maskedHeader(section)} />;

  // overflow-clip, not overflow-hidden: hidden makes the card a scroll container,
  // and the board column's `sticky` would then stick to the card, not the window
  return (
    <div className="border border-gray-200 dark:border-gray-700 rounded-lg overflow-clip">

      {/* ── Header ──────────────────────────────────────────────────── */}
      <div className="bg-gray-50 dark:bg-gray-700 px-4 py-2.5 flex items-center justify-between border-b border-gray-200 dark:border-gray-600">
        <span className="font-semibold text-base text-gray-800 dark:text-gray-200">
          <Figurines>{resolved ? section.header : maskedHeader(section)}</Figurines>
        </span>
        <span className="text-sm text-gray-400">
          {new Date(section.timestamp).toLocaleString([], {
            year: 'numeric', month: 'short', day: 'numeric',
            hour: '2-digit', minute: '2-digit',
          })}
        </span>
      </div>

      {/* One column on narrow cards. Once the card itself is wide enough
          (a container query, so the preview modal adapts as well as the page)
          the board and its controls sit on the left and everything else --
          prompts, feedback, and the commentary -- reads down the right, so a
          wide screen isn't a narrow column with empty margins. */}
      <div className="@container">
        <div className="p-4 grid gap-4 grid-cols-[minmax(0,1fr)] @4xl:grid-cols-[minmax(0,28rem)_minmax(0,1fr)] @4xl:grid-rows-[auto_1fr] @4xl:gap-x-6 @4xl:gap-y-0">

          {/* ── Hints / prompt ───────────────────────────────────────── */}
          <div className="space-y-4 empty:hidden @4xl:col-start-2 @4xl:row-start-1 @4xl:mb-4">
            {!resolved && viewIdx < guessPly && (
              <p className="text-sm text-center text-gray-500 dark:text-gray-400">
                ▶ Play through to my next commentated move
              </p>
            )}
            {/* A question written after the game is the puzzle's prompt: shown
                from the moment the reader reaches the move, for no points */}
            {section.addedAfterGame && (atPuzzle || resolved) && (
              <QuestionBlock>{renderProse(section.thinking, undefined, AUTHOR_WORDS)}</QuestionBlock>
            )}
            {atPuzzle && (
              <div className="text-center space-y-0.5">
                {section.opponentLastMove && (
                  <p className="text-sm text-gray-500 dark:text-gray-400">
                    Opponent played{' '}
                    <span className="font-mono font-medium"><Figurines>{section.opponentLastMove}</Figurines></span>
                  </p>
                )}
                <p className="text-base font-medium text-purple-700 dark:text-purple-300">
                  🎯 Find my move on the board
                </p>
                <TriesLeft left={triesLeft(ledger)} />
              </div>
            )}
          </div>

          {/* ── Board and its controls ───────────────────────────────── */}
          {/* In two columns the commentary on the right can be taller than the
              window, so the board stays in view beside it while the reader scrolls
              (self-start so it is only as tall as itself and has room to travel
              down the cell). Only on windows tall enough to hold the whole column,
              or its bottom would be stuck out of reach; the move list is capped for
              the same reason. */}
          <div className="space-y-4 @4xl:col-start-1 @4xl:row-start-1 @4xl:row-span-2 @4xl:self-start @4xl:[@media(min-height:42rem)]:sticky @4xl:[@media(min-height:42rem)]:top-4">
            <div ref={boardRef} className="flex justify-center">
              <div style={{ width: boardWidth, cursor: atPuzzle ? 'pointer' : 'default' }}>
                <Chessboard
                  options={{
                    id:                 boardId,
                    position:           boardFen,
                    boardOrientation:   section.userColor,
                    allowDragging:      atPuzzle,
                    allowDrawingArrows: false,
                    ...(atPuzzle && {
                      onSquareClick: handleSquareClick,
                      onPieceDrop:   handlePieceDrop,
                      canDragPiece:  ({ piece }: { piece: { pieceType: string } }) => isOwnColor(piece.pieceType),
                    }),
                    squareStyles: { ...resolvedHl, ...flashHighlights, ...selHighlights },
                    boardStyle:   { borderRadius: '4px', border: '1px solid #d1d5db' },
                  }}
                />
              </div>
            </div>

            {/* ── Navigation ───────────────────────────────────────────── */}
            <StepControls viewIdx={viewIdx} minIdx={startPly} maxIdx={maxIdx} goTo={goTo} />
            <MoveChips
              game={game}
              fromPly={startPly}
              toPly={resolved ? guessPly : guessPly - 1}
              viewIdx={viewIdx}
              goTo={goTo}
              guessPly={guessPly}
              guessColor={resolvedHow === 'revealed' || resolvedHow === 'out_of_tries' ? 'amber' : 'green'}
              qualities={qualities}
              colouredThrough={resolved ? guessPly : -1}
            />
          </div>

          {/* ── Feedback, controls and commentary ────────────────────── */}
          <div className="space-y-4 @4xl:col-start-2 @4xl:row-start-2">

            {/* ── Feedback banner ──────────────────────────────────────── */}
            {feedback === 'correct' && (
              <p className="text-sm text-green-600 dark:text-green-400 font-medium">
                ✓ Correct — that&apos;s the move I played!
              </p>
            )}
            {feedback === 'best' && (
              <p className="text-sm text-blue-600 dark:text-blue-400 font-medium">
                ⭐ Even better — you found the engine&apos;s top move
                {section.engineEval?.bestMoveSan && (
                  <>{' '}(<span className="font-mono"><Figurines>{section.engineEval.bestMoveSan}</Figurines></span>)</>
                )}!
                {section.moveNotation && (
                  <span className="font-normal text-gray-600 dark:text-gray-400">
                    {' '}I played{' '}
                    <span className="font-mono"><Figurines>{section.moveNotation}</Figurines></span> here.
                  </span>
                )}
              </p>
            )}
            {feedback === 'better' && (
              <p className="text-sm text-blue-600 dark:text-blue-400 font-medium">
                ⭐ Better than mine — the engine rates{' '}
                {earnedSan ? <span className="font-mono"><Figurines>{earnedSan}</Figurines></span> : 'your move'} above the move I played, so it counts.
                {section.moveNotation && (
                  <span className="font-normal text-gray-600 dark:text-gray-400">
                    {' '}I played{' '}
                    <span className="font-mono"><Figurines>{section.moveNotation}</Figurines></span> here.
                  </span>
                )}
              </p>
            )}
            {feedback === 'equal' && (
              <p className="text-sm text-green-600 dark:text-green-400 font-medium">
                ✓ As good as mine — the engine rates{' '}
                {earnedSan ? <span className="font-mono"><Figurines>{earnedSan}</Figurines></span> : 'your move'} the same as the move I played, so it counts.
                {section.moveNotation && (
                  <span className="font-normal text-gray-600 dark:text-gray-400">
                    {' '}I played{' '}
                    <span className="font-mono"><Figurines>{section.moveNotation}</Figurines></span> here.
                  </span>
                )}
              </p>
            )}
            {feedback === 'wrong' && atPuzzle && (
              <p className="text-sm text-red-600 dark:text-red-400">
                ✗ Not quite — try a different move.
              </p>
            )}
            {feedback === 'repeat' && atPuzzle && (
              <p className="text-sm text-amber-700 dark:text-amber-400">
                You already tried that move — it doesn&apos;t cost another try.
              </p>
            )}
            {feedback === 'no_tries' && atPuzzle && (
              <p className="text-sm text-amber-700 dark:text-amber-400">
                That was your last try — waiting for the engine to rate it.
              </p>
            )}

            {/* ── Engine check of the latest guess ─────────────────────── */}
            {guessEval && (atPuzzle || resolved) && (
              <GuessEvalCard state={guessEval} color={section.userColor} />
            )}

            {/* ── How the move scored ──────────────────────────────────── */}
            {resolved && <ScoreBreakdown score={score} pending={hasPending(ledger)} />}

            {/* ── Puzzle controls ──────────────────────────────────────── */}
            {atPuzzle && (
              <div className="flex gap-2 flex-wrap">
                {phase === 'puzzle' && !section.addedAfterGame && (
                  <button
                    onClick={() => {
                      setPhase('thinking_shown');
                      setFeedback(null);
                      setSelectedSquare(null);
                      setSelHighlights({});
                    }}
                    title="Show what I was thinking before you guess"
                    className="text-xs px-3 py-1.5 border border-gray-300 dark:border-gray-600 rounded-lg hover:bg-gray-50 dark:hover:bg-gray-700 text-gray-700 dark:text-gray-300 transition-colors"
                  >
                    💭 Reveal thinking
                  </button>
                )}
                <button
                  onClick={skip}
                  title="Show my move and move on"
                  className="text-xs px-3 py-1.5 border border-gray-300 dark:border-gray-600 rounded-lg hover:bg-gray-50 dark:hover:bg-gray-700 text-gray-700 dark:text-gray-300 transition-colors"
                >
                  ⏭ Skip — show my move
                </button>
              </div>
            )}

            {/* The post-guess reveals (engine eval, thinking, AI commentary,
                post-game review) live here. We hand the parent a ref to this
                wrapper so the walkthrough's smooth scroll lands inside the
                current card rather than jumping past it. */}
            <div ref={contentRef} className="space-y-4 scroll-mt-4">
              <SectionBody section={section} phase={phase} />
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

// ─── Tail card: the rest of the game after the last journal entry ─────────────

function TailCard({ game, startPly, userColor, locked, qualities, onReachedEnd }: {
  game: ParsedGame;
  startPly: number;
  userColor: 'white' | 'black';
  locked: boolean;
  qualities?: readonly (MoveQualityKey | null)[] | null;
  onReachedEnd?: () => void;
}) {
  const [viewIdx, setViewIdx] = useState(startPly);
  // Nothing is left to guess here, so each move is coloured as soon as the reader
  // has stepped onto it -- not before, so a blunder ahead doesn't give the story away
  const [furthest, setFurthest] = useState(startPly);
  const { ref, width } = useBoardWidth();
  const boardId = `tail-${useId().replace(/:/g, '')}`;
  const maxIdx = game.sans.length;

  if (locked) return <LockedCard title="♟ The rest of the game" />;

  const goTo = (idx: number) => {
    const clamped = Math.max(startPly, Math.min(maxIdx, idx));
    setViewIdx(clamped);
    setFurthest(f => Math.max(f, clamped));
    if (clamped === maxIdx) onReachedEnd?.(); // game fully played through
  };

  return (
    <div className="border border-gray-200 dark:border-gray-700 rounded-lg overflow-hidden">
      <div className="bg-gray-50 dark:bg-gray-700 px-4 py-2.5 border-b border-gray-200 dark:border-gray-600">
        <span className="font-semibold text-base text-gray-800 dark:text-gray-200">
          ♟ The rest of the game
        </span>
      </div>
      <div className="p-4 space-y-3">
        <div ref={ref} className="flex justify-center">
          <div style={{ width }}>
            <Chessboard
              options={{
                id:                 boardId,
                position:           game.fens[viewIdx],
                boardOrientation:   userColor,
                allowDragging:      false,
                allowDrawingArrows: false,
                boardStyle: { borderRadius: '4px', border: '1px solid #d1d5db' },
              }}
            />
          </div>
        </div>
        <StepControls viewIdx={viewIdx} minIdx={startPly} maxIdx={maxIdx} goTo={goTo} />
        <MoveChips
          game={game}
          fromPly={startPly}
          toPly={maxIdx - 1}
          viewIdx={viewIdx}
          goTo={goTo}
          qualities={qualities}
          colouredThrough={furthest - 1}
        />
      </div>
    </div>
  );
}

// ─── Result badge ─────────────────────────────────────────────────────────────

export function ResultBadge({ result }: { result: string | null }) {
  if (!result) return null;
  const styles: Record<string, string> = {
    win:  'bg-green-100 dark:bg-green-900/40 text-green-800 dark:text-green-300',
    loss: 'bg-red-100 dark:bg-red-900/40 text-red-800 dark:text-red-300',
    draw: 'bg-gray-100 dark:bg-gray-700 text-gray-700 dark:text-gray-300',
  };
  const style = styles[result] ?? styles.draw;
  return (
    <span className={`inline-block text-xs font-semibold px-2 py-0.5 rounded-full ${style}`}>
      {result.charAt(0).toUpperCase() + result.slice(1)}
    </span>
  );
}

// ─── Players ──────────────────────────────────────────────────────────────────
// A player's name links to their Chess.com profile (in a new tab, so a reader's
// place in the walkthrough isn't lost), with their rating in the game beside it.
// A name that isn't a plausible Chess.com username is shown as plain text rather
// than linked: names come from Chess.com's API (see lib/players.ts).

export function PlayerLink({ name, rating, ratingClassName = 'text-[0.7em]' }: {
  name: string;
  rating?: number | null;
  /** The size of the rating beside the name; relative to the name by default. */
  ratingClassName?: string;
}) {
  const href = chesscomProfileUrl(name);
  return (
    <>
      {href ? (
        <a
          href={href}
          target="_blank"
          rel="noopener noreferrer"
          className="underline decoration-dotted decoration-gray-400 dark:decoration-gray-500 underline-offset-4 hover:decoration-solid focus-visible:decoration-solid"
        >
          {name}
          <span className="sr-only"> (Chess.com profile, opens in a new tab)</span>
        </a>
      ) : name}
      {rating != null && (
        <span className={`ml-1.5 font-normal text-gray-600 dark:text-gray-400 ${ratingClassName}`}>
          (<span className="sr-only">rating </span>{rating})
        </span>
      )}
    </>
  );
}

/** "white vs black", each with their rating and a link to their profile. */
export function GamePlayers({ white, black, whiteRating, blackRating, ratingClassName }: {
  white: string;
  black: string;
  whiteRating?: number | null;
  blackRating?: number | null;
  ratingClassName?: string;
}) {
  return (
    <>
      <PlayerLink name={white} rating={whiteRating} ratingClassName={ratingClassName} />
      {' vs '}
      <PlayerLink name={black} rating={blackRating} ratingClassName={ratingClassName} />
    </>
  );
}

// ─── Game dates ───────────────────────────────────────────────────────────────
// A daily game can run for days, so the day it began and the day it ended are
// called out separately rather than as one date. Either may be unknown: older
// games may have no start tag in their PGN, and a game still being played has
// no end yet. Shows nothing when neither is known.

export function GameDates({ startDate, endDate }: {
  startDate?: string | null;
  endDate?: string | null;
}) {
  const items = [
    { label: 'Started', date: startDate },
    { label: 'Finished', date: endDate },
  ].filter((item): item is { label: string; date: string } => !!item.date);
  if (items.length === 0) return null;

  return (
    <p className="flex flex-wrap gap-x-5 gap-y-1 text-base text-gray-500 dark:text-gray-400">
      {items.map(({ label, date }) => (
        <span key={label}>
          {label}{' '}
          <time dateTime={date} className="font-medium text-gray-700 dark:text-gray-300">{date}</time>
        </span>
      ))}
    </p>
  );
}

// ─── Overall summary card ─────────────────────────────────────────────────────

export function SummaryCard({ summary }: { summary: string }) {
  return (
    <div className="border border-purple-200 dark:border-purple-800 rounded-lg overflow-hidden">
      <div className="bg-purple-50 dark:bg-purple-900/30 px-4 py-3 border-b border-purple-200 dark:border-purple-800">
        <span className="font-semibold text-base text-purple-800 dark:text-purple-200">
          ✨ Overall summary
        </span>
      </div>
      {/* Capped so lines stay readable when the page is wide */}
      <div className="p-4 space-y-4 max-w-3xl text-base text-gray-800 dark:text-gray-200 leading-relaxed">
        {renderProse(summary, undefined, AUTHOR_WORDS)}
      </div>
    </div>
  );
}

// ─── Engine review card ───────────────────────────────────────────────────────
// How the game went by the engine's reckoning, as on the game's analysis page:
// both players' accuracy and how many of their moves fall in each quality
// category. Shown at the end of the game, ahead of my own overall summary.

const QUALITY_HINT: Record<MoveQualityKey, string> = {
  book: 'opening theory', excellent: '≤ 25 cp lost', good: '≤ 50 cp', inaccuracy: '≤ 100 cp', mistake: '≤ 200 cp', blunder: '> 200 cp',
};

export function EngineSummaryCard({ summary, players, userColor }: {
  summary: AnalysisSummary;
  players?: { white: string; black: string };
  /** The author's colour: their column is marked "me". */
  userColor: 'white' | 'black';
}) {
  const sides = (['white', 'black'] as const).map(color => ({
    color,
    name: players?.[color] || (color === 'white' ? 'White' : 'Black'),
    data: summary[color] as SideSummary,
    isMe: color === userColor,
  }));
  const hasAccuracy = sides.some(s => s.data.accuracy !== null);
  const hasLoss     = sides.some(s => s.data.averageCentipawnLoss !== null);

  // The author's column carries a faint tint so "me" is easy to pick out
  const cell = (isMe: boolean) =>
    `px-3 py-1.5 text-right font-mono tabular-nums ${isMe ? 'bg-purple-50 dark:bg-purple-900/20' : ''}`;
  const dash = <span className="text-gray-500 dark:text-gray-400">—</span>;

  return (
    <div className="border border-blue-200 dark:border-blue-800 rounded-lg overflow-hidden">
      <div className="bg-blue-50 dark:bg-blue-900/30 px-4 py-3 border-b border-blue-200 dark:border-blue-800">
        <span className="font-semibold text-base text-blue-900 dark:text-blue-200">📊 Engine review</span>
      </div>

      <div className="p-4 max-w-2xl">
        <table className="w-full text-base text-gray-800 dark:text-gray-200">
          <thead>
            <tr>
              <td />
              {sides.map(s => (
                <th key={s.color} scope="col" className={`px-3 pb-2 text-right align-bottom font-semibold ${s.isMe ? 'bg-purple-50 dark:bg-purple-900/20 rounded-t-lg' : ''}`}>
                  <span className="block break-words">{s.name}</span>
                  <span className="block text-xs font-normal text-gray-600 dark:text-gray-400">
                    {s.color === 'white' ? 'White' : 'Black'}{s.isMe ? ' · me' : ''}
                  </span>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {hasAccuracy && (
              <tr className="border-t border-gray-200 dark:border-gray-700">
                <th scope="row" className="py-1.5 pr-3 text-left font-medium">Accuracy</th>
                {sides.map(s => (
                  <td key={s.color} className={cell(s.isMe)}>
                    {s.data.accuracy !== null ? `${s.data.accuracy}%` : dash}
                  </td>
                ))}
              </tr>
            )}
            {hasLoss && (
              <tr className="border-t border-gray-200 dark:border-gray-700">
                <th scope="row" className="py-1.5 pr-3 text-left font-medium">Average loss per move</th>
                {sides.map(s => (
                  <td key={s.color} className={cell(s.isMe)}>
                    {s.data.averageCentipawnLoss !== null ? `${s.data.averageCentipawnLoss} cp` : dash}
                  </td>
                ))}
              </tr>
            )}
            <tr className="border-t border-gray-200 dark:border-gray-700">
              <th scope="row" className="py-1.5 pr-3 text-left font-medium">Moves analysed</th>
              {sides.map(s => <td key={s.color} className={cell(s.isMe)}>{s.data.moves}</td>)}
            </tr>
            <tr className="border-t border-gray-200 dark:border-gray-700">
              <th colSpan={3} scope="colgroup" className="pt-3 pb-1 text-left text-xs font-semibold uppercase tracking-wider text-gray-600 dark:text-gray-400">
                Moves by quality
              </th>
            </tr>
            {MOVE_QUALITIES.map(q => (
              <tr key={q}>
                <th scope="row" className="py-1.5 pr-3 text-left font-normal">
                  <span className={`inline-block rounded px-2 py-0.5 text-sm font-medium ${QUALITY_BADGE[q]}`}>
                    {QUALITY_NAME[q]}
                  </span>{' '}
                  <span className="text-xs text-gray-600 dark:text-gray-400">{QUALITY_HINT[q]}</span>
                </th>
                {sides.map(s => (
                  <td key={s.color} className={`${cell(s.isMe)} ${s.data.counts[q] === 0 ? 'text-gray-500 dark:text-gray-400' : 'font-semibold'}`}>
                    {s.data.counts[q]}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
        <p data-graded-note className="mt-3 text-xs text-gray-600 dark:text-gray-400 leading-relaxed">
          A loss counts for less when the game is already won or lost: a pawn given away at +5 counts about a
          third as much as one given away at 0.00.
        </p>
      </div>
    </div>
  );
}

// Locked summary — stays sealed until the whole game has been played through,
// with a fast-forward escape hatch for readers who'd rather skip ahead.
function LockedSummaryCard({ onReveal, label = '✨ Overall summary' }: { onReveal: () => void; label?: string }) {
  return (
    <div className="border border-dashed border-purple-300 dark:border-purple-700 rounded-lg px-4 py-3 flex items-center justify-between gap-3">
      <span className="font-semibold text-base text-purple-600 dark:text-purple-300">
        {label}
      </span>
      <div className="flex items-center gap-2 shrink-0">
        <span className="text-sm text-gray-400 dark:text-gray-500 hidden sm:inline">
          🔒 Unlocks at the end
        </span>
        <button
          onClick={onReveal}
          className="text-sm px-3 py-1.5 border border-purple-300 dark:border-purple-600 rounded-lg hover:bg-purple-50 dark:hover:bg-purple-900/30 text-purple-700 dark:text-purple-300 transition-colors"
        >
          ⏭ Skip to the end
        </button>
      </div>
    </div>
  );
}

// Where to glide after a move is solved. A reveal that fits on screen scrolls
// only if it isn't already in view ('nearest': a card in view doesn't move, one
// half off-screen pans in). With the thinking, engine check, AI and post-game
// review all revealed at once it often won't fit, and 'nearest' would leave
// just its top edge showing -- so scroll to its start and let the reader read down.
export function revealScrollBlock(contentHeight: number, viewportHeight: number): 'start' | 'nearest' {
  return contentHeight > viewportHeight * 0.85 ? 'start' : 'nearest';
}

// What the move lists' colours mean, under the introduction
export function MoveQualityLegend() {
  return (
    <div data-quality-legend className="max-w-3xl text-sm text-gray-600 dark:text-gray-300 leading-relaxed">
      Once you&apos;ve guessed or skipped one of my moves, it and the moves leading up to it are coloured by
      the engine&apos;s verdict:{' '}
      <span className="inline-flex flex-wrap gap-1 align-middle">
        {MOVE_QUALITIES.map(q => (
          <span key={q} className={`px-1.5 py-0.5 rounded text-xs ${QUALITY_BADGE[q]}`}>{QUALITY_NAME[q]}</span>
        ))}
      </span>
    </div>
  );
}

// ─── Game walkthrough container ───────────────────────────────────────────────

export function GameWalkthrough({ pgn, sections, userColor, summary = '', analysisSummary = null, moveQualities = null, players }: {
  pgn: string;
  sections: MoveSection[];
  userColor: 'white' | 'black';
  summary?: string;
  /** Engine review shown at the end of the game, ahead of the summary. */
  analysisSummary?: AnalysisSummary | null;
  /** The engine's verdict on each ply, which colours the move lists as the reader gets past them. */
  moveQualities?: readonly (MoveQualityKey | null)[] | null;
  /** Player names for the engine review's column headings. */
  players?: { white: string; black: string };
}) {
  const game = useMemo(() => parseGame(pgn), [pgn]);

  // Chain sections along the game: each anchored section owns the stretch of
  // plies since the previous anchor. Anchors must be strictly increasing;
  // sections that don't anchor cleanly render as plain cards in sequence.
  const items = useMemo(() => {
    let prevPly = -1;
    return sections.map(section => {
      const p = section.plyIndex;
      const anchored =
        game !== null && p != null && p > prevPly && p < game.sans.length && !!section.moveNotation;
      const item = {
        section,
        startPly: prevPly + 1,
        guessPly: anchored ? (p as number) : null,
      };
      if (anchored) prevPly = p as number;
      return item;
    });
  }, [sections, game]);

  const totalPuzzles = items.filter(it => it.guessPly !== null).length;
  const [doneCount, setDoneCount] = useState(0);
  const [revealEnd, setRevealEnd] = useState(false); // fast-forward past the puzzles
  const [tailDone, setTailDone]   = useState(false); // tail stepped to the final move

  // Each guessed move's score, by item, as the cards report them
  const [scores, setScores] = useState<Record<number, PositionScore>>({});
  const recordScore = useCallback((index: number, score: PositionScore) => {
    setScores(prev => ({ ...prev, [index]: score }));
  }, []);
  const scoreSummary = useMemo(
    () => summarizeScores(Object.values(scores), totalPuzzles),
    [scores, totalPuzzles],
  );

  // After a guess resolves, glide to the just-revealed engine / commentary
  // block on the *current* card — not the next card — so AI comments, the
  // engine eval, and the post-game review aren't scrolled past.
  const contentRefs = useRef<(HTMLDivElement | null)[]>([]);
  const isFirst     = useRef(true);
  useEffect(() => {
    if (isFirst.current) { isFirst.current = false; return; }
    if (doneCount === 0) return;
    // The card whose unlock order === doneCount-1 is the one that just resolved.
    let order = 0, resolvedIdx = -1;
    for (let i = 0; i < items.length; i++) {
      if (items[i].guessPly !== null) {
        if (order === doneCount - 1) { resolvedIdx = i; break; }
        order++;
      }
    }
    const el = resolvedIdx >= 0 ? contentRefs.current[resolvedIdx] : null;
    const t = setTimeout(() => {
      if (!el) return;
      el.scrollIntoView({
        behavior: 'smooth',
        block: revealScrollBlock(el.getBoundingClientRect().height, window.innerHeight),
      });
    }, 350);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [doneCount]);

  // Fallback: no parseable PGN or nothing anchored → original flat layout
  if (!game || totalPuzzles === 0) {
    return (
      <>
        {sections.map((section, i) => (
          <MoveSectionCard key={i} section={section} />
        ))}
        {pgn && (
          <div className="border border-gray-200 dark:border-gray-700 rounded-lg overflow-hidden">
            <div className="bg-gray-50 dark:bg-gray-700 px-4 py-3 border-b border-gray-200 dark:border-gray-600">
              <span className="font-semibold text-sm text-gray-800 dark:text-gray-200">
                ♟ Full Game
              </span>
            </div>
            <div className="p-4">
              <PgnViewer pgn={pgn} userColor={userColor} />
            </div>
          </div>
        )}
        {analysisSummary && <EngineSummaryCard summary={analysisSummary} players={players} userColor={userColor} />}
        {summary && <SummaryCard summary={summary} />}
      </>
    );
  }

  // prefix[i] = number of anchored items before item i (resolution is strictly
  // sequential, so this doubles as each anchored item's unlock order)
  const prefix: number[] = [];
  {
    let c = 0;
    for (const it of items) {
      prefix.push(c);
      if (it.guessPly !== null) c++;
    }
  }

  const lastGuessPly = Math.max(...items.filter(it => it.guessPly !== null).map(it => it.guessPly as number));
  const tailStart    = lastGuessPly + 1;
  const hasTail      = tailStart < game.sans.length;
  const allDone      = doneCount >= totalPuzzles;
  // "Played through" means every guess is done AND (if there's a tail) the
  // reader has stepped it to the final move. Fast-forward bypasses both.
  const summaryUnlocked = revealEnd || (allDone && (!hasTail || tailDone));

  return (
    <>
      <p className="max-w-3xl text-base text-left text-gray-600 dark:text-gray-300 leading-relaxed">
        This post follows my game move by move. Wherever I paused to record my thoughts,
        you can try to guess my move — which isn&apos;t necessarily the best one! If you find a move the
        engine rates as well as mine, or better, that counts too. Reveal what I was
        thinking first, or guess straight away — or skip a move. Every move is scored. Afterwards you&apos;ll see my own self-criticism or
        praise from when I reviewed the moment with an engine — and sometimes AI commentary too,
        depending on whether it was any good.
      </p>
      <ScoreLegend />
      {moveQualities?.some(Boolean) && <MoveQualityLegend />}

      {/* Sticky progress chip — at the top-right, or beside the main column on
          very wide screens, where the margin is wide enough to hold it without
          covering a card. Hides once everything (game included) is open so it
          doesn't linger over the summary. */}
      {!summaryUnlocked && (
        <div
          className="fixed z-40 top-3 right-3 2xl:top-1/3 2xl:right-10
                     bg-white dark:bg-gray-800 border border-purple-200 dark:border-purple-700
                     rounded-full shadow-md px-3.5 py-2 flex items-center gap-2"
          aria-live="polite"
        >
          <span className="text-xs uppercase tracking-wide text-gray-500 dark:text-gray-400">
            Unlocked
          </span>
          <span className="text-base font-semibold tabular-nums text-purple-700 dark:text-purple-300">
            {doneCount}/{totalPuzzles}
          </span>
          <span className="text-xs uppercase tracking-wide text-gray-500 dark:text-gray-400 border-l border-gray-300 dark:border-gray-600 pl-2">
            Score
          </span>
          <span data-score-total className="text-base font-semibold tabular-nums text-purple-700 dark:text-purple-300">
            {formatPoints(scoreSummary.total)}
          </span>
        </div>
      )}

      {items.map((it, i) => {
        if (it.guessPly !== null) {
          const order = prefix[i];
          const state = order > doneCount ? 'locked' : order < doneCount ? 'done' : 'active';
          return (
            <WalkthroughMoveCard
              key={i}
              section={it.section}
              game={game}
              startPly={it.startPly}
              guessPly={it.guessPly}
              state={state}
              qualities={moveQualities}
              onResolved={() => setDoneCount(c => c + 1)}
              onScore={score => recordScore(i, score)}
              contentRef={el => { contentRefs.current[i] = el; }}
            />
          );
        }
        return prefix[i] <= doneCount
          ? <MoveSectionCard key={i} section={it.section} />
          : <LockedCard key={i} title={maskedHeader(it.section)} />;
      })}

      {hasTail && (
        <TailCard
          game={game}
          startPly={tailStart}
          userColor={userColor}
          locked={!allDone && !revealEnd}
          qualities={moveQualities}
          onReachedEnd={() => setTailDone(true)}
        />
      )}

      {/* The score, once the game is played through (or skipped to the end). A move
          still locked keeps its name masked, so the card doesn't give it away. */}
      {summaryUnlocked && (
        <ScoreCard
          summary={scoreSummary}
          rows={items.flatMap<ScoreRow>((it, i) => {
            if (it.guessPly === null) return [];
            const score = scores[i] ?? null;
            return [{
              header: score && score.outcome !== 'open' ? it.section.header : maskedHeader(it.section),
              score,
            }];
          })}
        />
      )}

      {/* Engine review and overall summary — sealed until the game is played through (or skipped) */}
      {(summary || analysisSummary) && (
        summaryUnlocked
          ? (
            <>
              {analysisSummary && <EngineSummaryCard summary={analysisSummary} players={players} userColor={userColor} />}
              {summary && <SummaryCard summary={summary} />}
            </>
          )
          : (
            <LockedSummaryCard
              onReveal={() => setRevealEnd(true)}
              label={summary ? '✨ Overall summary' : '📊 Engine review'}
            />
          )
      )}
    </>
  );
}
