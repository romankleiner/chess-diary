/**
 * Runs a game's engine analysis from the browser, batch by batch, until every
 * move is in. Each batch's moves are stored as it ends, so one that comes to
 * nothing costs only itself: the next carries on from where the last left off.
 */

/** Times in a row to wait and try again, when no batch gets any further, before giving up for now. */
export const ENGINE_STALL_RETRIES = 3;
/** Seconds to wait each time. */
export const ENGINE_STALL_WAIT_S = 20;

export interface EngineRunOptions {
  fetchFn?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  /** Told why the run is waiting before it tries again. */
  onWait?: (message: string) => void;
}

export type EngineRunResult =
  | { completed: true }
  /** Why it stopped, to show as it is. The moves done so far are stored. */
  | { completed: false; message: string };

interface BatchReply {
  success?: boolean;
  error?: string;
  completed?: boolean;
  stalled?: boolean;
  nextMoveIndex?: number;
}

/**
 * Ask for one batch. null if it was cut off: the server ran out of time (Vercel
 * answers that with plain text, not JSON) or the connection dropped.
 */
async function runBatch(gameId: string, startMoveIndex: number, fetchFn: typeof fetch): Promise<BatchReply | null> {
  let response: Response;
  let text: string;
  try {
    response = await fetchFn('/api/games/analyze', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ gameId, startMoveIndex }),
    });
    text = await response.text();
  } catch {
    return null;
  }
  try {
    return JSON.parse(text);
  } catch {
    if (response.status >= 500) return null;
    return { success: false, error: `Server returned ${response.status}: ${text.slice(0, 120)}` };
  }
}

export async function runEngineAnalysis(gameId: string, options: EngineRunOptions = {}): Promise<EngineRunResult> {
  const { fetchFn = fetch, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)), onWait } = options;
  let startMoveIndex = 0;
  let triesInARow = 0;

  for (;;) {
    const reply = await runBatch(gameId, startMoveIndex, fetchFn);
    if (reply && !reply.success) return { completed: false, message: reply.error || 'Analysis failed' };
    if (reply?.completed) return { completed: true };

    const next = reply?.nextMoveIndex ?? startMoveIndex;
    if (next > startMoveIndex) triesInARow = 0; // progress starts the count afresh
    startMoveIndex = next;
    if (reply && !reply.stalled) continue;

    if (++triesInARow > ENGINE_STALL_RETRIES) {
      const move = Math.floor(startMoveIndex / 2) + 1;
      return {
        completed: false,
        message: `${reply ? 'The engine has stopped answering' : 'The analysis keeps being cut off'}, so it stopped at move ${move}. ` +
          'The moves analysed so far are kept. Please try again later.',
      };
    }
    onWait?.(`${reply ? 'The engine isn’t answering' : 'The analysis was cut off'}, carrying on in ${ENGINE_STALL_WAIT_S} s`);
    await sleep(ENGINE_STALL_WAIT_S * 1000);
  }
}
