/**
 * Client-side driver for the AI "thinking" analysis of a game's journal entries.
 *
 * The server analyses ONE entry per request (each needs its own function
 * invocation and time budget), so the browser goes through the entries, a few at
 * a time: nearly all of the wait is the model thinking. The loop it replaced
 * used to abort the whole run on the first bad response, and it reported
 * success even when the server said an entry had failed — leaving moves
 * silently without comments. This version:
 *   - retries transient failures (rate limit, overload, timeout, network),
 *   - keeps going past an entry it can't analyse instead of abandoning the rest,
 *   - returns exactly which entries failed and why, so the UI can say so.
 *
 * fetch and sleep are injectable so the logic is testable without a browser.
 */

export interface EntryFailure {
  /** Position of the entry in the game's (chronologically ordered) journal entries. */
  index: number;
  error: string;
}

export interface ThinkingRunResult {
  /** Number of journal entries for the game, once the server has told us. */
  total: number | null;
  analyzed: number;
  /** Entries with no text to analyse — expected, not a failure. */
  skipped: number;
  failures: EntryFailure[];
  /** Set when the run could not continue at all. */
  fatal?: string;
}

export interface ThinkingRunOptions {
  gameId: string;
  /** Re-run only these entry positions (the retry pass). Omit to run the whole game. */
  indices?: number[];
  /** How many entries the game has, if known (countThinkingEntries). Without it the first entry is analysed alone, to find out. */
  total?: number | null;
  /** How many entries to analyse at the same time. */
  concurrency?: number;
  /** Called as each entry finishes, in whatever order they do, with how many are done. */
  onProgress?: (done: number, total: number) => void;
  fetchFn?: typeof fetch;
  sleepFn?: (ms: number) => Promise<void>;
}

// Enough to cut the wait to about a third, few enough not to run into a
// provider's rate limit (a request that does is retried, see below).
const CONCURRENCY = 3;
const MAX_ATTEMPTS = 3;
const RETRY_DELAYS_MS = [2_000, 6_000];
// The server gives up on its own work at 290 s (DEADLINE_MS in the route) and
// Vercel stops it at 300 s; leave room for the reply to arrive.
const REQUEST_TIMEOUT_MS = 310_000;

// Timeouts are never retried: the model needed longer than the whole time
// allowed, will most likely need it again, and every try is billed.
// (No full stop: summarizeRun adds one after the error.)
const TIMED_OUT = 'The request timed out; try a lower reasoning effort or a faster model in Settings';

type EntryStatus = 'analyzed' | 'skipped' | 'failed';

type EntryOutcome =
  | { kind: 'done'; status: EntryStatus; totalEntries: number | null; error?: string }
  | { kind: 'failed'; error: string } // the request itself kept failing
  | { kind: 'fatal'; error: string }; // retrying can't help (bad request, engine analysis missing, …)

const defaultSleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

async function requestEntry(
  gameId: string,
  entryIndex: number,
  fetchFn: typeof fetch,
  sleepFn: (ms: number) => Promise<void>,
): Promise<EntryOutcome> {
  let lastError = 'Unknown error';

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    if (attempt > 1) await sleepFn(RETRY_DELAYS_MS[attempt - 2]);
    const isLastAttempt = attempt === MAX_ATTEMPTS;

    try {
      const response = await fetchFn('/api/games/analyze-thinking', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ gameId, reanalyzeEngine: false, entryIndex }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      const data = await response.json().catch(() => null);

      // A platform error answers with an HTML/plain-text page, not JSON. A 504
      // is Vercel stopping the function at its time limit: don't retry that.
      if (!data) {
        if (response.status === 504) return { kind: 'failed', error: TIMED_OUT };
        lastError = `The server sent an unreadable response (HTTP ${response.status})`;
        continue;
      }
      if (data.needsEngineAnalysis) {
        return { kind: 'fatal', error: data.message || 'Engine analysis is required first' };
      }

      if (response.ok && data.success) {
        const status: EntryStatus = data.entryStatus ?? 'analyzed';
        if (status === 'failed') {
          lastError = data.error || 'The AI request failed';
          if (data.retryable !== false && !isLastAttempt) continue;
        }
        return {
          kind: 'done',
          status,
          totalEntries: typeof data.totalEntries === 'number' ? data.totalEntries : null,
          ...(status === 'failed' ? { error: lastError } : {}),
        };
      }

      lastError = data.error || `The server returned HTTP ${response.status}`;
      // A 4xx other than "slow down / timed out" means the request itself is wrong.
      if (response.status >= 400 && response.status < 500 && response.status !== 408 && response.status !== 429) {
        return { kind: 'fatal', error: lastError };
      }
    } catch (error) {
      if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
        return { kind: 'failed', error: TIMED_OUT };
      }
      lastError = error instanceof Error ? error.message : String(error);
    }
  }

  return { kind: 'failed', error: lastError };
}

const COUNT_TIMEOUT_MS = 5_000;

/**
 * How many entries a whole-game run will go through, or null if that can't be
 * found out quickly. Only for the progress bar: a run doesn't depend on it.
 */
export async function countThinkingEntries(gameId: string, fetchFn: typeof fetch = fetch): Promise<number | null> {
  try {
    const response = await fetchFn(`/api/games/analyze-thinking?gameId=${encodeURIComponent(gameId)}`, {
      signal: AbortSignal.timeout(COUNT_TIMEOUT_MS),
    });
    if (!response.ok) return null;
    const total = (await response.json())?.total;
    return typeof total === 'number' && total > 0 ? total : null;
  } catch {
    return null;
  }
}

/**
 * Analyse a game's journal entries, a few at a time, one request each. Never
 * throws: everything that went wrong is in the returned result.
 */
export async function runThinkingAnalysis(options: ThinkingRunOptions): Promise<ThinkingRunResult> {
  const { gameId, indices, onProgress, concurrency = CONCURRENCY } = options;
  const fetchFn = options.fetchFn ?? fetch;
  const sleepFn = options.sleepFn ?? defaultSleep;

  const result: ThinkingRunResult = { total: options.total ?? null, analyzed: 0, skipped: 0, failures: [] };
  let started = 0; // entries handed out so far
  let done = 0;

  // The whole-game pass goes by the latest total, so an entry added meanwhile is
  // included. Until the total is known there is only the first entry to ask for.
  const count = () => (indices ? indices.length : result.total ?? 1);

  const analyzeNext = async () => {
    const position = started++;
    const index = indices ? indices[position] : position;
    const outcome = await requestEntry(gameId, index, fetchFn, sleepFn);

    if (outcome.kind === 'done') {
      if (outcome.totalEntries !== null) result.total = outcome.totalEntries;
      if (outcome.status === 'analyzed') result.analyzed++;
      else if (outcome.status === 'skipped') result.skipped++;
      else result.failures.push({ index, error: outcome.error ?? 'The AI request failed' });
    } else {
      if (outcome.kind === 'failed' || indices) result.failures.push({ index, error: outcome.error });
      // Without a total we can't tell where the list ends, so we can't skip past this entry.
      if (outcome.kind === 'fatal' || (!indices && result.total === null)) {
        result.fatal ??= outcome.error;
        return;
      }
    }
    onProgress?.(++done, count());
  };

  // Each worker takes the next entry until none are left. After a fatal error no
  // more are started, but those already running are left to finish: they are paid for.
  const worker = async () => {
    while (!result.fatal && started < count()) await analyzeNext();
  };
  if (!indices && result.total === null) await analyzeNext();
  await Promise.all(Array.from({ length: Math.max(1, concurrency) }, worker));

  // The entries a retry pass never got to still have no comment — don't lose track of them.
  if (result.fatal && indices) {
    for (const index of indices.slice(started)) result.failures.push({ index, error: result.fatal });
  }
  result.failures.sort((a, b) => a.index - b.index);
  return result;
}

/** Combine a whole-game pass with the retry pass that followed it. */
export function mergeRetry(first: ThinkingRunResult, retry: ThinkingRunResult): ThinkingRunResult {
  return {
    total: first.total,
    analyzed: first.analyzed + retry.analyzed,
    skipped: first.skipped + retry.skipped,
    // The retry pass re-ran every failed index, so its failures are the complete remaining list.
    failures: retry.failures,
    fatal: retry.fatal,
  };
}

/** What to tell the user when a run is over. */
export function summarizeRun(result: ThinkingRunResult): { ok: boolean; message: string } {
  if (result.fatal) {
    const done = result.analyzed > 0 ? ` ${result.analyzed} entries were analysed before it stopped.` : '';
    return { ok: false, message: `AI analysis stopped: ${result.fatal}.${done}` };
  }
  if (result.failures.length === 0) {
    return { ok: true, message: '🧠 AI analysis complete!' };
  }
  const n = result.failures.length;
  const of = result.total !== null ? ` of ${result.total}` : '';
  return {
    ok: false,
    message:
      `AI analysis finished, but ${n}${of} ${n === 1 ? 'entry has' : 'entries have'} no AI comment: ` +
      `${result.failures[0].error}. Run "Analyze thinking" again to fill ${n === 1 ? 'it' : 'them'} in.`,
  };
}
