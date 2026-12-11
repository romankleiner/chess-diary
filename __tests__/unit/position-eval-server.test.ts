import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  EVAL_CACHE_MAX_ENTRIES,
  EVAL_CACHE_TTL_MS,
  fetchStockfishOnlineEval,
  getPositionEval,
  positionKey,
  resetPositionEvalCache,
} from '@/lib/position-eval-server';

// ─── helpers ──────────────────────────────────────────────────────────────────

process.env.STOCKFISH_ONLINE_SPACING_MS = '0'; // no real wait between calls to stockfish.online, unless a test sets one

const START_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
const WHITE_MATED = 'rnb1kbnr/pppp1ppp/8/4p3/6Pq/5P2/PPPPP2P/RNBQKBNR w KQkq - 1 3';

const reply = (body: unknown, ok = true, status = 200) => ({ ok, status, json: async () => body }) as unknown as Response;
/** What stockfish.online sends back. */
const sfReply = (pawns: number, over: Record<string, unknown> = {}) =>
  reply({ success: true, evaluation: pawns, mate: null, bestmove: 'bestmove g1f3 ponder g8f6', continuation: 'g1f3 g8f6', ...over });

/** Answers from a queue of replies; an empty queue is a network error. */
function fakeFetch(...replies: (Response | Error)[]) {
  const queue = [...replies];
  return vi.fn<typeof fetch>(async () => {
    const next = queue.shift();
    if (!next) throw new TypeError('fetch failed (no more replies)');
    if (next instanceof Error) throw next;
    return next;
  });
}

/** A distinct, valid position per (knight, bishop) square pair. */
function uniqueFen(n: number): string {
  const squares = [...Array(64).keys()].filter(s => s !== 0 && s !== 63); // not a1/h8: the kings live there
  const knight = squares[n % squares.length];
  const bishop = squares[(Math.floor(n / squares.length) + 7 + n) % squares.length] === knight
    ? squares[(n + 1) % squares.length]
    : squares[(Math.floor(n / squares.length) + 7 + n) % squares.length];
  const board = Array<string>(64).fill('');
  board[0] = 'K'; // a1
  board[63] = 'k'; // h8
  board[knight] = 'n';
  if (board[bishop] === '') board[bishop] = 'B';
  const ranks: string[] = [];
  for (let r = 7; r >= 0; r--) {
    let row = '';
    let empty = 0;
    for (let f = 0; f < 8; f++) {
      const piece = board[r * 8 + f];
      if (piece) { if (empty) row += empty; empty = 0; row += piece; } else empty++;
    }
    ranks.push(row + (empty || ''));
  }
  return `${ranks.join('/')} w - - 0 1`;
}

beforeEach(() => resetPositionEvalCache());

// ─── positionKey ──────────────────────────────────────────────────────────────

describe('positionKey', () => {
  it('ignores the move counters, which do not change the position', () => {
    expect(positionKey('8/8/8/4k3/8/8/4K3/R7 w - - 0 1', 12)).toBe(positionKey('8/8/8/4k3/8/8/4K3/R7 w - - 37 60', 12));
  });

  it('tells apart different positions, sides to move and depths', () => {
    const base = positionKey('8/8/8/4k3/8/8/4K3/R7 w - - 0 1', 12);
    expect(positionKey('8/8/8/4k3/8/8/4K3/R7 b - - 0 1', 12)).not.toBe(base);
    expect(positionKey('8/8/8/4k3/8/8/4K3/7R w - - 0 1', 12)).not.toBe(base);
    expect(positionKey('8/8/8/4k3/8/8/4K3/R7 w - - 0 1', 14)).not.toBe(base);
  });
});

// ─── fetchStockfishOnlineEval ─────────────────────────────────────────────────

describe('fetchStockfishOnlineEval', () => {
  it('asks stockfish.online for the position and depth, and returns its evaluation, best move and line', async () => {
    const fetchFn = fakeFetch(sfReply(0.46));
    const result = await fetchStockfishOnlineEval(START_FEN, 12, fetchFn);

    expect(result).toEqual({ pawns: 0.46, mate: null, depth: 12, bestMove: 'g1f3', pv: ['g1f3', 'g8f6'], engine: 'stockfish.online' });
    const [url, init] = fetchFn.mock.calls[0];
    const asked = new URL(String(url));
    expect(asked.origin + asked.pathname).toBe('https://stockfish.online/api/s/v2.php');
    expect(asked.searchParams.get('fen')).toBe(START_FEN);
    expect(asked.searchParams.get('depth')).toBe('12');
    expect(init?.signal).toBeInstanceOf(AbortSignal);
  });

  it('searches no deeper than the 15 it allows, and says so', async () => {
    const fetchFn = fakeFetch(sfReply(0.3));
    const result = await fetchStockfishOnlineEval(START_FEN, 20, fetchFn);

    expect(new URL(String(fetchFn.mock.calls[0][0])).searchParams.get('depth')).toBe('15');
    expect(result.depth).toBe(15);
  });

  it('keeps the en passant square, which it takes', async () => {
    const fen = 'r1bqkb1r/pp2pppp/1nn5/2ppP3/8/1BP2N2/PP1P1PPP/RNBQK2R w KQkq d6 0 7';
    const fetchFn = fakeFetch(sfReply(0.3));
    await fetchStockfishOnlineEval(fen, 12, fetchFn);

    expect(new URL(String(fetchFn.mock.calls[0][0])).searchParams.get('fen')).toBe(fen);
  });

  it('spaces its calls out, keeping under the rate limit, even when they are asked for at once', async () => {
    process.env.STOCKFISH_ONLINE_SPACING_MS = '80';
    try {
      const sentAt: number[] = [];
      const fetchFn = vi.fn<typeof fetch>(async () => { sentAt.push(Date.now()); return sfReply(0.3); });
      const started = Date.now();
      await Promise.all([1, 2, 3].map(() => fetchStockfishOnlineEval(START_FEN, 12, fetchFn)));

      expect(sentAt[0] - started).toBeLessThan(40); // the first goes at once
      expect(sentAt[1] - sentAt[0]).toBeGreaterThanOrEqual(75);
      expect(sentAt[2] - sentAt[1]).toBeGreaterThanOrEqual(75);
    } finally {
      process.env.STOCKFISH_ONLINE_SPACING_MS = '0';
    }
  });

  it('waits as long as it says when it turns a call away for asking too often', async () => {
    const tooMany = { ok: false, status: 429, headers: new Headers({ 'Retry-After': '0.1' }), json: async () => ({}) } as unknown as Response;
    const sentAt: number[] = [];
    const replies = [tooMany, sfReply(0.3)];
    const fetchFn = vi.fn<typeof fetch>(async () => { sentAt.push(Date.now()); return replies.shift()!; });

    await expect(fetchStockfishOnlineEval(START_FEN, 12, fetchFn)).rejects.toThrow('returned 429');
    await expect(fetchStockfishOnlineEval(START_FEN, 12, fetchFn)).resolves.toMatchObject({ pawns: 0.3 });
    expect(sentAt[1] - sentAt[0]).toBeGreaterThanOrEqual(95);
  });

  it('fails on an error status, and on its HTTP-200 failures, saying why', async () => {
    await expect(fetchStockfishOnlineEval(START_FEN, 12, fakeFetch(reply({}, false, 502)))).rejects.toThrow('returned 502');
    const bad = reply({ success: false, error: 'Depth must be less than 16' });
    await expect(fetchStockfishOnlineEval(START_FEN, 12, fakeFetch(bad))).rejects.toThrow('Depth must be less than 16');
  });
});

// ─── getPositionEval ──────────────────────────────────────────────────────────

describe('getPositionEval', () => {
  it('answers finished games itself, without calling the engine', async () => {
    const fetchFn = fakeFetch();
    const result = await getPositionEval(WHITE_MATED, 12, { fetchFn });

    expect(result).toEqual({ pawns: -100, mate: 0, depth: null });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('remembers an evaluation, so a repeat does not call the engine again', async () => {
    const fetchFn = fakeFetch(sfReply(0.3));
    const first = await getPositionEval(START_FEN, 12, { fetchFn, now: () => 0 });
    const second = await getPositionEval(START_FEN, 12, { fetchFn, now: () => 1_000 });

    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(second).toEqual(first);
  });

  it('treats the same position with different move counters as the same', async () => {
    const fetchFn = fakeFetch(sfReply(0.3));
    await getPositionEval('8/8/8/4k3/8/8/4K3/R7 w - - 0 1', 12, { fetchFn });
    await getPositionEval('8/8/8/4k3/8/8/4K3/R7 w - - 25 40', 12, { fetchFn });

    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it('keeps different search depths apart', async () => {
    const fetchFn = fakeFetch(sfReply(0.3), sfReply(0.5));
    const shallow = await getPositionEval(START_FEN, 8, { fetchFn });
    const deep = await getPositionEval(START_FEN, 16, { fetchFn });

    expect(fetchFn).toHaveBeenCalledTimes(2);
    expect([shallow.pawns, deep.pawns]).toEqual([0.3, 0.5]);
  });

  it('asks again once a day has passed', async () => {
    const fetchFn = fakeFetch(sfReply(0.3), sfReply(0.4));
    await getPositionEval(START_FEN, 12, { fetchFn, now: () => 0 });
    const later = await getPositionEval(START_FEN, 12, { fetchFn, now: () => EVAL_CACHE_TTL_MS });

    expect(fetchFn).toHaveBeenCalledTimes(2);
    expect(later.pawns).toBe(0.4);
  });

  it('still uses the cache just before the day is up', async () => {
    const fetchFn = fakeFetch(sfReply(0.3));
    await getPositionEval(START_FEN, 12, { fetchFn, now: () => 0 });
    await getPositionEval(START_FEN, 12, { fetchFn, now: () => EVAL_CACHE_TTL_MS - 1 });

    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it('shares one engine call between requests for the same position at the same moment', async () => {
    const fetchFn = fakeFetch(sfReply(0.3));
    const results = await Promise.all([
      getPositionEval(START_FEN, 12, { fetchFn }),
      getPositionEval(START_FEN, 12, { fetchFn }),
      getPositionEval(START_FEN, 12, { fetchFn }),
    ]);

    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(results.map(r => r.pawns)).toEqual([0.3, 0.3, 0.3]);
  });

  it('says how deep it searched, when that is less than was asked', async () => {
    expect(await getPositionEval(START_FEN, 18, { fetchFn: fakeFetch(sfReply(0.46)) })).toEqual({ pawns: 0.46, mate: null, depth: 15 });
  });

  it('does not remember a failure: the next request asks again', async () => {
    const fetchFn = fakeFetch(new TypeError('fetch failed'), sfReply(0.3));

    await expect(getPositionEval(START_FEN, 12, { fetchFn })).rejects.toThrow('fetch failed');
    await expect(getPositionEval(START_FEN, 12, { fetchFn })).resolves.toMatchObject({ pawns: 0.3 });
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it('fails every request waiting on a call that fails, then recovers', async () => {
    const fetchFn = fakeFetch(new TypeError('fetch failed'), sfReply(0.3));
    const settled = await Promise.allSettled([
      getPositionEval(START_FEN, 12, { fetchFn }),
      getPositionEval(START_FEN, 12, { fetchFn }),
    ]);

    expect(settled.map(s => s.status)).toEqual(['rejected', 'rejected']);
    expect(fetchFn).toHaveBeenCalledTimes(1); // shared by both requests
    await expect(getPositionEval(START_FEN, 12, { fetchFn })).resolves.toMatchObject({ pawns: 0.3 });
  });

  it('keeps the cache bounded, forgetting the oldest positions first', async () => {
    const fens = Array.from({ length: EVAL_CACHE_MAX_ENTRIES + 1 }, (_, i) => uniqueFen(i));
    expect(new Set(fens.map(f => positionKey(f, 12))).size).toBe(fens.length); // the test fixtures really are distinct

    const fetchFn = fakeFetch(...fens.map(() => sfReply(0.1)), sfReply(0.1), sfReply(0.1));
    for (const fen of fens) await getPositionEval(fen, 12, { fetchFn });
    const callsAfterFilling = fetchFn.mock.calls.length;

    await getPositionEval(fens[fens.length - 1], 12, { fetchFn }); // newest: still cached
    expect(fetchFn.mock.calls.length).toBe(callsAfterFilling);

    await getPositionEval(fens[0], 12, { fetchFn }); // oldest: was evicted, asks again
    expect(fetchFn.mock.calls.length).toBe(callsAfterFilling + 1);
  });
});
