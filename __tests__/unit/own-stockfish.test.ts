import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** Stands in for the engine package: records what it is sent, and says what a test tells it to. */
class FakeEngine extends EventEmitter {
  static last: FakeEngine;
  static ready: Promise<void> = Promise.resolve();
  sent: string[] = [];
  terminate = vi.fn();
  /** What it does when told to "go" */
  onGo: () => void = () => {};
  constructor() {
    super();
    FakeEngine.last = this;
  }
  waitReady() {
    return FakeEngine.ready;
  }
  async send(command: string) {
    this.sent.push(command);
    if (command.startsWith('go')) this.onGo();
  }
  waitOutput(target: string) {
    return new Promise<string>(resolve => {
      this.on('output', (line: string) => { if (line.startsWith(target)) resolve(line); });
    });
  }
  say(...lines: string[]) {
    lines.forEach(line => this.emit('output', line));
  }
}
vi.mock('@se-oss/stockfish', () => ({ Stockfish: FakeEngine }));

// Imported here, not at the top, so that FakeEngine exists by then
const { startOwnStockfish } = await import('@/lib/own-stockfish');

const WHITE = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
const BLACK = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1';
const info = (depth: number, cp: string, pv = 'e7e5 g1f3') =>
  `info depth ${depth} seldepth 20 multipv 1 score cp ${cp} nodes 1 time 1 pv ${pv}`;

describe('our own Stockfish', () => {
  beforeEach(() => { FakeEngine.ready = Promise.resolve(); });
  afterEach(() => { vi.useRealTimers(); });

  it('searches a position to a depth, within a time, and answers from White’s side', async () => {
    const own = startOwnStockfish();
    const engine = FakeEngine.last;
    engine.onGo = () => engine.say(info(17, '20'), info(18, '-35'), 'bestmove e7e5 ponder g1f3');

    expect(await own.evaluate(BLACK, 18, 10_000)).toEqual({
      pawns: 0.35, mate: null, depth: 18, bestMove: 'e7e5', pv: ['e7e5', 'g1f3'], engine: 'Stockfish',
    });
    expect(engine.sent).toEqual([`position fen ${BLACK}`, 'go depth 18 movetime 10000']);
  });

  it('says how deep it got when time ran out, going by the last true score, not a bound', async () => {
    const own = startOwnStockfish();
    const engine = FakeEngine.last;
    engine.onGo = () => engine.say(info(21, '30', 'd2d4'), info(22, '39 upperbound', 'e2e4'), 'bestmove d2d4');

    expect(await own.evaluate(WHITE, 30, 3_000)).toMatchObject({ depth: 21, pawns: 0.3, bestMove: 'd2d4' });
  });

  it('keeps one position’s answer out of the next', async () => {
    const own = startOwnStockfish();
    const engine = FakeEngine.last;
    engine.onGo = () => engine.say(info(18, '30'), 'bestmove e2e4');
    await own.evaluate(WHITE, 18, 1_000);
    engine.onGo = () => engine.say('bestmove (none)');

    await expect(own.evaluate(WHITE, 18, 1_000)).rejects.toThrow('gave no evaluation');
  });

  it('fails at once if the engine dies in the middle of a search', async () => {
    const own = startOwnStockfish();
    const engine = FakeEngine.last;
    engine.onGo = () => engine.emit('error', new Error('Engine process exited with code 1'));

    await expect(own.evaluate(WHITE, 18, 10_000)).rejects.toThrow('exited with code 1');
  });

  it('fails at once if the engine dies while starting, when the package would wait for ever', async () => {
    FakeEngine.ready = new Promise(() => {});
    const own = startOwnStockfish();
    FakeEngine.last.emit('error', new Error('spawn ENOENT'));

    await expect(own.evaluate(WHITE, 18, 10_000)).rejects.toThrow('spawn ENOENT');
  });

  it('gives up on an engine that never starts', async () => {
    vi.useFakeTimers();
    FakeEngine.ready = new Promise(() => {});
    const answer = expect(startOwnStockfish().evaluate(WHITE, 18, 10_000)).rejects.toThrow('Starting Stockfish took longer than 20 s');
    await vi.advanceTimersByTimeAsync(20_000);
    await answer;
  });

  it('gives up on an engine that says nothing, a little after its time is up', async () => {
    vi.useFakeTimers();
    const answer = expect(startOwnStockfish().evaluate(WHITE, 18, 10_000)).rejects.toThrow('Stockfish took longer than 15 s');
    await vi.advanceTimersByTimeAsync(15_000);
    await answer;
  });

  it('stops the process when closed', () => {
    startOwnStockfish().close();
    expect(FakeEngine.last.terminate).toHaveBeenCalledOnce();
  });
});
