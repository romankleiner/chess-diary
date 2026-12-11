/**
 * Our own copy of Stockfish, run on the server: the engine game analysis uses on
 * Vercel (stockfish.online stands in when it fails). It is the same package the
 * analysis uses on the author's computer, but driven by UCI commands rather than
 * its `analyze`, which has no time limit and never settles if the engine dies.
 *
 * The package runs the engine as a child process of Node, from its own folder:
 * next.config.js keeps it out of the bundle and ships its files (79 MB) with the
 * one route that imports this. Nothing else should import it.
 */
import { Stockfish } from '@se-oss/stockfish';
import { parseUciInfo, type PositionEvalWithLine } from './position-eval';
import type { EngineEval } from './position-eval-server';
import { within } from './within';

/** The engine takes a second or so to load; a cold server longer. */
const START_LIMIT_MS = 20_000;
/** Past its time limit for a search, how long the engine gets to answer before it is taken for dead. */
const ANSWER_GRACE_MS = 5_000;

export interface OwnStockfish {
  /**
   * Search a position to `depth`, or as deep as `maxMs` allows: `depth` in the
   * result is the depth reached. Throws if the engine didn't start, or died;
   * it is of no more use then. One position at a time.
   */
  evaluate(fen: string, depth: number, maxMs: number): Promise<EngineEval>;
  /** Stop the engine's process. */
  close(): void;
}

export function startOwnStockfish(): OwnStockfish {
  const engine = new Stockfish();

  // Without a listener, an 'error' event would take the whole server process down
  const died = new Promise<never>((_, reject) => engine.on('error', reject));
  died.catch(() => {}); // seen by whoever is waiting on the engine, if anyone
  const ready = within(Promise.race([engine.waitReady(), died]), START_LIMIT_MS, 'Starting Stockfish');
  ready.catch(() => {});

  return {
    async evaluate(fen, depth, maxMs) {
      await ready;
      const turn = fen.split(' ')[1] === 'b' ? 'b' : 'w';
      const lines: PositionEvalWithLine[] = [];
      const listen = (output: string) => {
        const info = parseUciInfo(output, turn);
        if (info) lines.push(info);
      };
      engine.on('output', listen);
      try {
        const answer = engine.waitOutput('bestmove');
        await engine.send(`position fen ${fen}`);
        await engine.send(`go depth ${depth} movetime ${maxMs}`);
        const bestMove = (await within(Promise.race([answer, died]), maxMs + ANSWER_GRACE_MS, 'Stockfish')).split(' ')[1] ?? '';
        const deepest = lines.at(-1);
        if (!deepest) throw new Error('Stockfish gave no evaluation');
        return { ...deepest, bestMove: bestMove === '(none)' ? '' : bestMove, engine: 'Stockfish' };
      } finally {
        engine.off('output', listen);
      }
    },
    close() {
      engine.terminate();
    },
  };
}
