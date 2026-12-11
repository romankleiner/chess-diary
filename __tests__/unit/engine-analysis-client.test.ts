import { describe, expect, it, vi } from 'vitest';
import { ENGINE_STALL_RETRIES, ENGINE_STALL_WAIT_S, runEngineAnalysis } from '@/lib/engine-analysis-client';

const json = (body: object, status = 200) => new Response(JSON.stringify(body), { status });
const upTo = (nextMoveIndex: number) => json({ success: true, completed: false, stalled: false, nextMoveIndex });
const stalledAt = (nextMoveIndex: number) => json({ success: true, completed: false, stalled: true, nextMoveIndex });
const done = () => json({ success: true, completed: true, stalled: false, nextMoveIndex: 80 });
/** What Vercel sends when it stops a function that ran too long: plain text */
const timedOut = () => new Response('An error occurred with your deployment\n\nFUNCTION_INVOCATION_TIMEOUT', { status: 504 });

function run(...replies: (Response | Error)[]) {
  const queue = [...replies];
  const startedAt: number[] = [];
  const fetchFn = vi.fn<typeof fetch>(async (_url, init) => {
    startedAt.push(JSON.parse(String(init?.body)).startMoveIndex);
    const next = queue.shift();
    if (!next) throw new Error('asked more often than expected');
    if (next instanceof Error) throw next;
    return next;
  });
  const sleep = vi.fn<(ms: number) => Promise<void>>(async () => {});
  const onWait = vi.fn<(message: string) => void>();
  return { result: runEngineAnalysis('g1', { fetchFn, sleep, onWait }), startedAt, sleep, onWait };
}

describe('runEngineAnalysis', () => {
  it('asks for batch after batch, each from where the last left off, without waiting', async () => {
    const { result, startedAt, sleep } = run(upTo(30), upTo(61), done());
    expect(await result).toEqual({ completed: true });
    expect(startedAt).toEqual([0, 30, 61]);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('carries on after Vercel cuts a batch off, from the last move stored', async () => {
    const { result, startedAt, sleep, onWait } = run(upTo(30), timedOut(), done());
    expect(await result).toEqual({ completed: true });
    expect(startedAt).toEqual([0, 30, 30]);
    expect(sleep.mock.calls).toEqual([[ENGINE_STALL_WAIT_S * 1000]]);
    expect(onWait.mock.calls[0][0]).toMatch(/was cut off, carrying on in 20 s/);
  });

  it('carries on after a dropped connection too', async () => {
    const { result, startedAt } = run(upTo(30), new TypeError('Failed to fetch'), done());
    expect(await result).toEqual({ completed: true });
    expect(startedAt).toEqual([0, 30, 30]);
  });

  it('waits and resumes at the move the engines couldn’t evaluate', async () => {
    const { result, startedAt, onWait } = run(stalledAt(12), done());
    expect(await result).toEqual({ completed: true });
    expect(startedAt).toEqual([0, 12]);
    expect(onWait.mock.calls[0][0]).toMatch(/engine isn’t answering/);
  });

  it('gives up after several tries in a row that get no further, saying where', async () => {
    const tries = Array.from({ length: ENGINE_STALL_RETRIES + 1 }, timedOut);
    const { result, startedAt, sleep } = run(upTo(30), ...tries);
    expect(await result).toEqual({ completed: false, message: expect.stringMatching(/cut off, so it stopped at move 16\. .*kept/) });
    expect(startedAt).toEqual([0, 30, 30, 30, 30]);
    expect(sleep).toHaveBeenCalledTimes(ENGINE_STALL_RETRIES);
  });

  it('counts the tries afresh once there is progress, even from a batch that stalled', async () => {
    const { result } = run(timedOut(), timedOut(), timedOut(), stalledAt(4), timedOut(), timedOut(), done());
    expect(await result).toEqual({ completed: true });
  });

  it('stops at an error the server explains, and at a refusal, without trying again', async () => {
    const missing = run(json({ error: 'Game has no PGN data' }, 400));
    expect(await missing.result).toEqual({ completed: false, message: 'Game has no PGN data' });

    const refused = run(new Response('Not found', { status: 404 }));
    expect(await refused.result).toEqual({ completed: false, message: 'Server returned 404: Not found' });
    expect(refused.startedAt).toHaveLength(1);
  });
});
