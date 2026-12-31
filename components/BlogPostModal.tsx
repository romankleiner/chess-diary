'use client';

import { useEffect, useState } from 'react';
import {
  GamePlayers,
  GameWalkthrough,
  MoveSection,
  QUALITY_STYLE,
  formatEval,
} from '@/components/blog-shared';
import type { AnalysisSummary, MoveQualityKey } from '@/lib/analysis-utils';
import { displayCpLoss } from '@/lib/analysis-utils';
import { blogPath, isBlogToken } from '@/lib/blog-link';
import { PieceNotationProvider } from '@/components/Figurines';
import { pieceNotation, type PieceNotation } from '@/lib/figurine';

interface BlogPostModalProps {
  gameId: string;
  opponent: string;
  result: string | null;
  onClose: () => void;
}

type Status = 'generating' | 'done' | 'error';

// ─── Clipboard assembly ───────────────────────────────────────────────────────

function buildClipboardText(sections: MoveSection[], summary: string, pgn: string): string {
  const lines: string[] = [];

  for (const s of sections) {
    lines.push(`== ${s.header} ==`);
    lines.push(new Date(s.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }));
    lines.push('');
    if (s.opponentLastMove) lines.push(`Opponent played: ${s.opponentLastMove}`);
    lines.push(s.addedAfterGame ? `Written after the game: ${s.thinking}` : s.thinking);
    if (s.moveNotation) lines.push(`Move played: ${s.moveNotation}`);
    if (s.engineEval) {
      const cp = displayCpLoss(s.engineEval.centipawnLoss);
      lines.push(
        `Engine: ${s.engineEval.moveQuality} · ${cp.value}${cp.clipped ? '+' : ''} cp loss · eval ${formatEval(s.engineEval.evaluation)}`
      );
    }
    if (s.aiReview) {
      lines.push('');
      lines.push(`AI analysis: ${s.aiReview}`);
    }
    if (s.postReview) {
      lines.push('');
      lines.push(`My post-game analysis: ${s.postReview}`);
    }
    lines.push('');
    lines.push('---');
    lines.push('');
  }

  if (summary) {
    lines.push('== Overall Summary ==');
    lines.push('');
    lines.push(summary);
    lines.push('');
    lines.push('---');
    lines.push('');
  }

  if (pgn) {
    lines.push('[pgn]');
    lines.push(pgn);
    lines.push('[/pgn]');
  }

  return lines.join('\n');
}

function buildClipboardHtml(
  sections: MoveSection[],
  summary: string,
  pgn: string,
  origin: string,
): string {
  const esc = (s: string) =>
    s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

  const parts: string[] = ['<div>'];

  for (const s of sections) {
    const time = new Date(s.timestamp).toLocaleString([], {
      year: 'numeric', month: 'short', day: 'numeric',
      hour: '2-digit', minute: '2-digit',
    });

    parts.push(`<h3>${esc(s.header)}</h3>`);
    parts.push(`<p><em>${esc(time)}</em></p>`);

    if (s.opponentLastMove) {
      parts.push(`<p>Opponent played <strong>${esc(s.opponentLastMove)}</strong></p>`);
    }

    if (s.fen) {
      const imgSrc = `${origin}/api/board-image?fen=${encodeURIComponent(s.fen)}&pov=${s.userColor}`;
      parts.push(`<p><img src="${esc(imgSrc)}" width="240" height="240" alt="Board position" /></p>`);
    }

    parts.push(s.addedAfterGame
      ? `<p><strong>❓ Written after the game</strong></p>`
      : `<p><strong>💭 My thinking</strong></p>`);
    for (const para of s.thinking.split('\n')) {
      if (para.trim()) parts.push(`<p>${esc(para)}</p>`);
    }

    if (s.moveNotation) {
      parts.push(`<p>Move played: <strong><code>${esc(s.moveNotation)}</code></strong></p>`);
    }

    if (s.engineEval) {
      const q = QUALITY_STYLE[s.engineEval.moveQuality];
      const label = q ? q.label : s.engineEval.moveQuality;
      const cp = displayCpLoss(s.engineEval.centipawnLoss);
      parts.push(
        `<p>Engine: <strong>${esc(label)}</strong> · ${cp.value}${cp.clipped ? '+' : ''} cp loss · eval ${esc(formatEval(s.engineEval.evaluation))}</p>`
      );
    }

    if (s.aiReview) {
      parts.push(`<p><strong>🤖 AI analysis</strong></p>`);
      for (const para of s.aiReview.split('\n')) {
        if (para.trim()) parts.push(`<p><em>${esc(para)}</em></p>`);
      }
    }

    if (s.postReview) {
      parts.push(`<p><strong>📝 My post-game analysis</strong></p>`);
      for (const para of s.postReview.split('\n')) {
        if (para.trim()) parts.push(`<p>${esc(para)}</p>`);
      }
    }

    parts.push('<hr />');
  }

  if (summary) {
    parts.push('<h3>✨ Overall Summary</h3>');
    for (const para of summary.split('\n\n')) {
      if (para.trim()) parts.push(`<p>${esc(para)}</p>`);
    }
    parts.push('<hr />');
  }

  if (pgn) {
    parts.push(`<p>[pgn]<br />${esc(pgn)}<br />[/pgn]</p>`);
  }

  parts.push('</div>');
  return parts.join('\n');
}

// ─── Main modal ───────────────────────────────────────────────────────────────

export default function BlogPostModal({ gameId, opponent, result, onClose }: BlogPostModalProps) {
  const [status, setStatus]       = useState<Status>('generating');
  const [sections, setSections]   = useState<MoveSection[]>([]);
  const [summary, setSummary]     = useState('');
  const [pgn, setPgn]             = useState('');
  const [userColor, setUserColor] = useState<'white' | 'black'>('white');
  const [analysisSummary, setAnalysisSummary] = useState<AnalysisSummary | null>(null);
  const [moveQualities, setMoveQualities] = useState<(MoveQualityKey | null)[] | null>(null);
  const [notation, setNotation]   = useState<PieceNotation>('figurines');
  const [players, setPlayers]     = useState<
    { white: string; black: string; whiteRating?: number | null; blackRating?: number | null } | undefined
  >(undefined);
  const [error, setError]         = useState('');
  const [copied, setCopied]         = useState(false);
  const [linkCopied, setLinkCopied] = useState(false);
  const [sharing, setSharing]       = useState(false);
  const [shareError, setShareError] = useState(false);

  const generate = async () => {
    setStatus('generating');
    setError('');
    try {
      const res = await fetch(`/api/games/${gameId}/blog-post`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to generate blog post');
      setSections(data.sections || []);
      setSummary(data.summary || '');
      setPgn(data.pgn || '');
      setUserColor(data.userColor || 'white');
      setAnalysisSummary(data.analysisSummary ?? null);
      setMoveQualities(data.moveQualities ?? null);
      setNotation(pieceNotation(data.pieceNotation));
      setPlayers(data.gameMeta ? {
        white: data.gameMeta.white,
        black: data.gameMeta.black,
        whiteRating: data.gameMeta.whiteRating,
        blackRating: data.gameMeta.blackRating,
      } : undefined);
      setStatus('done');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to generate blog post');
      setStatus('error');
    }
  };

  useEffect(() => {
    generate();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleCopy = async () => {
    const text = buildClipboardText(sections, summary, pgn);
    const html = buildClipboardHtml(sections, summary, pgn, window.location.origin);
    try {
      await navigator.clipboard.write([
        new ClipboardItem({
          'text/html':  new Blob([html], { type: 'text/html'  }),
          'text/plain': new Blob([text], { type: 'text/plain' }),
        }),
      ]);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // Fallback: plain text only
      try {
        await navigator.clipboard.writeText(text);
        setCopied(true);
        setTimeout(() => setCopied(false), 2000);
      } catch { /* clipboard API unavailable */ }
    }
  };

  const handleShareLink = async () => {
    setSharing(true);
    setShareError(false);

    // Publish first, which also gives the game's private link: readers open it at
    // /blog/<token>, never by game id (lib/blog-link.ts)
    let url: string;
    try {
      const res = await fetch(`/api/games/${gameId}/share`, { method: 'POST' });
      if (!res.ok) throw new Error('publish failed');
      const { token } = await res.json();
      if (!isBlogToken(token)) throw new Error('no link');
      url = `${window.location.origin}${blogPath(token)}`;
    } catch {
      setShareError(true);
      setSharing(false);
      return;
    }

    setSharing(false);
    try {
      await navigator.clipboard.writeText(url);
      setLinkCopied(true);
      setTimeout(() => setLinkCopied(false), 2000);
    } catch { /* clipboard API unavailable */ }
  };

  const resultLabel = result ? result.charAt(0).toUpperCase() + result.slice(1) : null;

  return (
    <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4">
      <div className="bg-white dark:bg-gray-800 w-full max-w-5xl max-h-[85vh] flex flex-col rounded-xl shadow-xl">

        {/* ── Header ─────────────────────────────────────────────────── */}
        <div className="flex items-center justify-between p-4 border-b border-gray-200 dark:border-gray-700">
          <div>
            <h2 className="font-semibold text-lg text-gray-900 dark:text-gray-100">Blog Post Draft</h2>
            <p className="text-sm text-gray-500 dark:text-gray-400">
              {players
                ? <GamePlayers {...players} ratingClassName="text-xs" />
                : <>vs. {opponent}</>}
              {resultLabel ? ` · ${resultLabel}` : ''}
            </p>
          </div>
          <button
            onClick={onClose}
            className="text-gray-400 hover:text-gray-600 dark:hover:text-gray-300 text-2xl leading-none ml-4"
            aria-label="Close"
          >
            ×
          </button>
        </div>

        {/* ── Body ───────────────────────────────────────────────────── */}
        <div className="flex-1 overflow-y-auto p-4 space-y-4">

          {status === 'generating' && (
            <div className="flex flex-col items-center justify-center h-48 gap-3">
              <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-purple-600" />
              <p className="text-sm text-gray-600 dark:text-gray-400">Loading blog post...</p>
            </div>
          )}

          {status === 'error' && (
            <div className="flex flex-col items-center justify-center h-48 gap-3">
              <p className="text-sm text-red-600 dark:text-red-400 text-center">{error}</p>
              <button
                onClick={generate}
                className="px-4 py-2 bg-purple-600 hover:bg-purple-700 text-white text-sm rounded-lg transition-colors"
              >
                Try Again
              </button>
            </div>
          )}

          {status === 'done' && (
            /* Same walkthrough (and gated summary) the public /blog page
               renders, so the preview matches exactly what readers will see. */
            <PieceNotationProvider notation={notation}>
              <GameWalkthrough
                pgn={pgn}
                sections={sections}
                userColor={userColor}
                summary={summary}
                analysisSummary={analysisSummary}
                moveQualities={moveQualities}
                players={players}
              />
            </PieceNotationProvider>
          )}
        </div>

        {/* ── Footer ─────────────────────────────────────────────────── */}
        {status === 'done' && (
          <div className="p-4 border-t border-gray-200 dark:border-gray-700 flex justify-end items-center gap-2 flex-wrap">
            {shareError && (
              <span className="text-xs text-red-600 dark:text-red-400 mr-auto">
                Couldn’t publish the link — please try again.
              </span>
            )}
            <button
              onClick={handleShareLink}
              disabled={sharing}
              className="px-4 py-2 bg-purple-600 hover:bg-purple-700 disabled:opacity-60 text-white text-sm font-medium rounded-lg transition-colors"
            >
              {sharing ? 'Publishing…' : linkCopied ? '✓ Link copied!' : '🔗 Share link'}
            </button>
            <button
              onClick={handleCopy}
              className="px-4 py-2 bg-green-600 hover:bg-green-700 text-white text-sm font-medium rounded-lg transition-colors"
            >
              {copied ? 'Copied!' : 'Copy to Clipboard'}
            </button>
            <button
              onClick={onClose}
              className="px-4 py-2 bg-gray-200 dark:bg-gray-700 hover:bg-gray-300 dark:hover:bg-gray-600 text-gray-800 dark:text-gray-200 text-sm font-medium rounded-lg transition-colors"
            >
              Close
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
