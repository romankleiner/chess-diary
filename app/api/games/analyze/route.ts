import { NextRequest, NextResponse } from 'next/server';
import { Chess } from 'chess.js';
import { getGame, getAnalysis, getSetting, setGameProgress, getGameProgress, clearGameProgress, saveAnalysis, saveGame } from '@/lib/db';
import { Stockfish } from '@se-oss/stockfish';
import { calculateAccuracy, getMoveQuality, gradedCpLoss } from '@/lib/analysis-utils';
import { isBookMove } from '@/lib/opening-book';
import { terminalEval } from '@/lib/position-eval';
import { fetchStockfishOnlineEval, type EngineEval, type EngineName } from '@/lib/position-eval-server';
import { startOwnStockfish, type OwnStockfish } from '@/lib/own-stockfish';
import { within } from '@/lib/within';
import {
  setProgress as setInMemProgress,
  clearProgress as clearInMemProgress,
} from '@/app/api/games/[id]/analysis/progress/route';

// Detect if running on Vercel
const IS_VERCEL = process.env.VERCEL === '1' || process.env.VERCEL_ENV !== undefined;

// Write progress to in-memory (instant, no Redis) — available via the /progress endpoint
// in the same process.  On Vercel, also persist to Redis so the GET lambda (possibly a
// different instance) can read it.
export async function setProgress(gameId: string, current: number, total: number) {
  setInMemProgress(gameId, current, total);
  if (IS_VERCEL) {
    try {
      await setGameProgress(gameId, current, total);
    } catch (error) {
      console.error('[PROGRESS] Redis write error:', error);
    }
  }
}

// GET endpoint to check progress
export async function GET(request: NextRequest) {
  const searchParams = request.nextUrl.searchParams;
  const gameId = searchParams.get('gameId');
  
  if (!gameId) {
    return NextResponse.json({ error: 'Missing gameId' }, { status: 400 });
  }
  
  try {
    const progress = await getGameProgress(gameId);
    
    if (!progress) {
      return NextResponse.json({ current: 0, total: 0 });
    }
    
    // No manual staleness check needed — Redis TTL handles expiration
    return NextResponse.json({ current: progress.current, total: progress.total });
  } catch (error) {
    console.error('[PROGRESS] GET error:', error);
    return NextResponse.json({ current: 0, total: 0 });
  }
}

// ========== BATCHED ANALYSIS (for Vercel) ==========

/** Pause before asking for a position a second time when neither engine evaluates it. */
const ENGINE_RETRY_PAUSE_MS = Number(process.env.ENGINE_RETRY_PAUSE_MS ?? 1500);
/** The longest our own engine searches one position: it answers with the depth it got to by then. */
const SEARCH_LIMIT_MS = 10_000;
/** Per call to stockfish.online -- don't let one hung request stall the batch. */
const STOCKFISH_ONLINE_TIMEOUT_MS = 10_000;

interface MoveEval {
  /** Centipawns, from White's point of view */
  score: number;
  bestMove: string;
  pv: string[];
  /** Which engine answered, and how deep it searched; none for a position the game ended in */
  engine?: EngineName;
  depth?: number;
}

const toMoveEval = (e: EngineEval): MoveEval =>
  ({ score: e.pawns * 100, bestMove: e.bestMove, pv: e.pv, engine: e.engine, depth: e.depth ?? undefined });

/**
 * The engines of one batch: our own Stockfish, started with the first position,
 * and stockfish.online from the first time that fails until the batch is over
 * (the next batch starts our own afresh).
 */
function batchEngines() {
  let own: OwnStockfish | null = null;
  let ownFailed = false;

  const close = () => {
    ownFailed = true; // not to be started again, by an evaluation given up on
    own?.close();
    own = null;
  };

  return {
    close,
    /**
     * One evaluation, or null if no engine gave one, asked twice. A position the game
     * has ended in is worked out here instead (terminalEval): the engines don't say who won.
     */
    async evaluate(fen: string, depth: number): Promise<MoveEval | null> {
      const finished = terminalEval(fen);
      if (finished) return { score: finished.pawns * 100, bestMove: '', pv: [] };

      for (let attempt = 1; attempt <= 2; attempt++) {
        if (attempt > 1) await new Promise(resolve => setTimeout(resolve, ENGINE_RETRY_PAUSE_MS));
        if (!ownFailed) {
          try {
            own ??= startOwnStockfish();
            return toMoveEval(await own.evaluate(fen, depth, SEARCH_LIMIT_MS));
          } catch (error) {
            console.warn('[ENGINE] Our Stockfish failed, using stockfish.online for this batch:', error instanceof Error ? error.message : error);
            close();
          }
        }
        try {
          return toMoveEval(await fetchStockfishOnlineEval(fen, depth, fetch, STOCKFISH_ONLINE_TIMEOUT_MS));
        } catch (error) {
          console.warn(`[ENGINE] stockfish.online, try ${attempt} failed:`, error instanceof Error ? error.message : error);
        }
      }
      return null;
    },
  };
}

/** The engines an analysis was made with, as stored: "Stockfish", or "Stockfish + stockfish.online". */
const engineLabel = (used: Set<string>) => [...used].sort().join(' + ');

async function analyzeGameBatched(
  pgn: string,
  depth: number,
  userColor: 'white' | 'black',
  gameId: string,
  startMoveIndex: number = 0
): Promise<{
  moves: any[];
  whiteAccuracy: number;
  blackAccuracy: number;
  completed: boolean;
  nextMoveIndex: number;
  /** The engine couldn't be reached for the move at nextMoveIndex: the batch stopped there, to be resumed */
  stalled: boolean;
  /** The engines the moves so far were evaluated with, earlier batches' included (see engineLabel) */
  engine: string;
  /** The shallowest any of those moves was searched, which can be less than was asked for */
  depth: number;
}> {
  console.log(`[BATCH] Batch analysis starting at move ${startMoveIndex}`);
  const chess = new Chess();
  chess.loadPgn(pgn);
  const history = chess.history({ verbose: true });
  
  console.log('[BATCH] Total moves in game:', history.length);
  
  // Load existing analysis if any
  const existingAnalysis = await getAnalysis(gameId);
  
  // Only keep existing moves if we're continuing a batch (startMoveIndex > 0)
  // If starting from 0, this is a fresh analysis or re-analysis
  // Only those before startMoveIndex: a batch whose moves were stored but whose reply
  // was lost is asked for again, and its moves must not go in twice
  const existingMoves = (startMoveIndex > 0 && existingAnalysis?.moves) ? existingAnalysis.moves.slice(0, startMoveIndex) : [];
  
  // Replay to the start position
  chess.reset();
  for (let i = 0; i < startMoveIndex; i++) {
    chess.move(history[i].san);
  }
  
  const analyses: any[] = [...existingMoves];
  const whiteLosses: number[] = [];
  const blackLosses: number[] = [];
  // Which engines evaluated the moves, those of earlier batches included
  const enginesUsed = new Set<string>(
    startMoveIndex > 0 && typeof existingAnalysis?.engine === 'string' ? existingAnalysis.engine.split(' + ') : [],
  );
  // How deep each evaluation went, the shallowest of earlier batches included
  const depthsSearched: number[] =
    startMoveIndex > 0 && typeof existingAnalysis?.depth === 'number' ? [existingAnalysis.depth] : [];
  
  // Re-calculate losses from existing moves (graded as getAnalysis read them)
  for (const move of existingMoves) {
    const loss = move.gradedLoss ?? move.centipawnLoss;
    if (move.color === 'white') {
      whiteLosses.push(loss);
    } else {
      blackLosses.push(loss);
    }
  }
  
  await setProgress(gameId, startMoveIndex, history.length);

  // A move the engine can't evaluate is never skipped -- that used to leave gaps
  // (once a whole game of them) in an analysis marked complete. The batch stops at
  // it instead, and the caller resumes from there.
  let stoppedAt: number | null = null;

  // No move is begun once this much of the batch's time has gone: the next batch
  // carries on from there. And no move takes longer than its limit, after which the
  // batch stops at it. Together they keep a batch well inside `maxDuration`, however
  // the engines behave. (Read here, for tests.)
  const budgetMs = Number(process.env.ANALYSIS_BATCH_BUDGET_MS ?? 60_000);
  const moveLimitMs = Number(process.env.ANALYSIS_MOVE_LIMIT_MS ?? 90_000);
  const batchStarted = Date.now();
  let endAt = history.length;
  const engines = batchEngines();

  // The position after a move is the one the next move is played from, so its
  // evaluation serves for both: half the engine calls, and no two evaluations of
  // the same position to disagree
  let carried: MoveEval | null = null;

  for (let i = startMoveIndex; i < history.length; i++) {
    if (i > startMoveIndex && Date.now() - batchStarted > budgetMs) {
      console.log(`[BATCH] Out of time after ${i - startMoveIndex} moves: the next batch carries on from move ${i + 1}`);
      endAt = i;
      break;
    }

    const move = history[i];
    const isWhiteMove = chess.turn() === 'w';

    await setProgress(gameId, i + 1, history.length);

    const moveStarted = Date.now();
    const evaluatePosition = (fen: string) =>
      within(engines.evaluate(fen, depth), moveLimitMs - (Date.now() - moveStarted), `Move ${i + 1}`);

    try {
      const fenBefore = chess.fen();

      // ── Opening book detection ─────────────────────────────────────────────
      // Each move is checked independently against the Polyglot book.
      // A sequential "stop on first miss" flag was tried but proved too
      // pessimistic: books don't list every valid sideline, so one unlisted
      // move would suppress all subsequent book detections.
      const uciPlayed = move.from + move.to + (move.promotion ?? '');
      const isBook = await isBookMove(fenBefore, uciPlayed);
      // ── End book detection ────────────────────────────────────────────────

      let evalBefore = carried ?? await evaluatePosition(fenBefore);

      if (!evalBefore) {
        console.log(`[BATCH] Stopping at move ${i + 1}: no evaluation of the position before it`);
        stoppedAt = i;
        break;
      }

      chess.move(move.san);
      const fenAfter = chess.fen();
      const evalAfter = await evaluatePosition(fenAfter);

      if (!evalAfter) {
        console.log(`[BATCH] Stopping at move ${i + 1}: no evaluation of the position after it`);
        stoppedAt = i;
        break;
      }

      // Our engine failed between the two, so the other one answered for the position
      // after: measure the move with that one too, as two engines (searching to
      // different depths) can disagree by more than the move lost
      if (evalBefore.engine && evalAfter.engine && evalBefore.engine !== evalAfter.engine) {
        evalBefore = await evaluatePosition(fenBefore);
        if (!evalBefore) {
          console.log(`[BATCH] Stopping at move ${i + 1}: no evaluation of the position before it from ${evalAfter.engine}`);
          stoppedAt = i;
          break;
        }
      }
      for (const { engine, depth: searched } of [evalBefore, evalAfter]) {
        if (engine) enginesUsed.add(engine);
        if (searched !== undefined) depthsSearched.push(searched);
      }

      // Both engines return evaluations from white's perspective.
      // evalBefore and evalAfter are both in centipawns, white-POV.
      const evalBeforeWhite = evalBefore.score;
      const evalAfterWhite = evalAfter.score;

      // CP loss: how much the eval dropped for the side that just moved
      let cpLoss = 0;
      if (isWhiteMove) {
        cpLoss = evalBeforeWhite - evalAfterWhite; // white wants eval to go up
      } else {
        cpLoss = evalAfterWhite - evalBeforeWhite; // black wants eval to go down
      }
      cpLoss = Math.max(0, Math.round(cpLoss));

      // If the player played the engine's top move, CP loss is exactly zero by
      // definition — the searches before and after it inevitably disagree slightly
      // on the eval, so don't penalise the best move with noise.
      const uciMovePlayed = move.from + move.to + (move.promotion || '');
      if (evalBefore.bestMove && uciMovePlayed === evalBefore.bestMove) {
        cpLoss = 0;
      }

      // Book moves: force cpLoss = 0. They still count in the accuracy, as moves that
      // lost nothing. Evaluation is stored normally so the eval chart has no gaps.
      if (isBook) {
        cpLoss = 0;
        console.log(`[BATCH] Move ${i + 1} (${move.san}) is a book move — eval stored, counted as a perfect move`);
      }

      // Store evaluation in pawn units for display
      const evalAfterPawns = Math.round(evalAfterWhite) / 100;

      // The grade counts a loss for less where the game is already decided (and
      // takes forced mates in its stride): see gradedCpLoss. Measured from the
      // stored evaluation, as getAnalysis regrades it when read.
      const playerEvalAfter = Math.round(isWhiteMove ? evalAfterWhite : -evalAfterWhite);
      const gradedLoss = gradedCpLoss(cpLoss, playerEvalAfter);

      // Accuracy counts every move, book moves as perfect ones (see calculateAccuracy)
      if (isWhiteMove) {
        whiteLosses.push(gradedLoss);
      } else {
        blackLosses.push(gradedLoss);
      }

      const moveNumber = Math.floor(i / 2) + 1;

      analyses.push({
        moveNumber: moveNumber,
        color: isWhiteMove ? 'white' : 'black',
        move: move.san,
        evaluation: evalAfterPawns,
        bestMove: evalBefore.bestMove,
        principalVariation: evalBefore.pv && evalBefore.pv.length > 0 ? evalBefore.pv.slice(0, 5) : undefined,
        centipawnLoss: cpLoss, // how far it fell short of the engine's best
        gradedLoss,            // what the grade counts of that
        moveQuality: isBook ? 'book' : getMoveQuality(gradedLoss),
      });

      console.log(`[BATCH] Move ${i + 1}/${history.length} analyzed: ${move.san}, CP loss = ${cpLoss}${isBook ? ' (book)' : ''}`);
      carried = evalAfter;
    } catch (error) {
      console.error(`[BATCH] Error analyzing move ${i + 1}, stopping there:`, error);
      stoppedAt = i;
      break;
    }
  }
  engines.close();

  const whiteAccuracy = calculateAccuracy(whiteLosses);
  const blackAccuracy = calculateAccuracy(blackLosses);
  const stalled = stoppedAt !== null;
  const nextMoveIndex = stoppedAt ?? endAt;
  const completed = !stalled && endAt >= history.length;

  console.log(`[BATCH] Batch ${stalled ? 'stopped' : 'complete'}. Analyzed ${nextMoveIndex}/${history.length}. White: ${whiteAccuracy}%, Black: ${blackAccuracy}%`);

  return {
    moves: analyses,
    whiteAccuracy,
    blackAccuracy,
    completed,
    nextMoveIndex,
    stalled,
    engine: engineLabel(enginesUsed) || 'Stockfish',
    depth: depthsSearched.length > 0 ? Math.min(...depthsSearched) : depth,
  };
}

// ========== LOCAL STOCKFISH ==========
async function analyzeGame(pgn: string, depth: number = 10, userColor: 'white' | 'black', gameId: string): Promise<{ moves: any[]; whiteAccuracy: number; blackAccuracy: number }> {
  const chess = new Chess();
  chess.loadPgn(pgn);
  const history = chess.history({ verbose: true });
  
  const engine = new Stockfish();
  await engine.waitReady();
  
  chess.reset();
  const analyses: any[] = [];
  const whiteLosses: number[] = [];
  const blackLosses: number[] = [];
  
  await setProgress(gameId, 0, history.length);

  console.log(`[STOCKFISH] Starting analysis of ${history.length} moves at depth ${depth}...`);

  try {
    for (let i = 0; i < history.length; i++) {
      const move = history[i];
      const isWhiteMove = chess.turn() === 'w';

      await setProgress(gameId, i + 1, history.length);

      try {
        const fenBefore = chess.fen();

        // ── Opening book detection ───────────────────────────────────────────
        // Each move is checked independently against the Polyglot book.
        const uciPlayed = move.from + move.to + (move.promotion ?? '');
        const isBook = await isBookMove(fenBefore, uciPlayed);
        // ── End book detection ─────────────────────────────────────────────
        console.log(`[STOCKFISH] Move ${i + 1} (${move.san}): starting engine analysis...`);

        const analysisBefore = await engine.analyze(fenBefore, depth);
        const scoreBefore = analysisBefore.lines[0]?.score;
        const bestMove = analysisBefore.bestmove || '';
        
        // PV might be a string or array, normalize to array
        let principalVariation: string[] = [];
        const pvRaw = analysisBefore.lines[0]?.pv;
        if (pvRaw) {
          if (typeof pvRaw === 'string') {
            // Split by space and take first 5 moves
            principalVariation = pvRaw.split(' ').filter(m => m.length > 0).slice(0, 5);
          } else if (Array.isArray(pvRaw)) {
            principalVariation = (pvRaw as string[]).slice(0, 5);
          }
        }
        
        let evalBefore = 0;
        if (scoreBefore) {
          if (scoreBefore.type === 'mate') {
            evalBefore = scoreBefore.value > 0 ? 10000 : -10000;
          } else {
            evalBefore = scoreBefore.value;
          }
        }
        
        if (!isWhiteMove) {
          evalBefore = -evalBefore;
        }
        
        chess.move(move.san);
        
        const fenAfter = chess.fen();
        const analysisAfter = await engine.analyze(fenAfter, depth);
        
        const scoreAfter = analysisAfter.lines[0]?.score;
        
        let evalAfter = 0;
        if (scoreAfter) {
          if (scoreAfter.type === 'mate') {
            evalAfter = scoreAfter.value > 0 ? 10000 : -10000;
          } else {
            evalAfter = scoreAfter.value;
          }
        }
        
        if (isWhiteMove) {
          evalAfter = -evalAfter;
        }
        
        let cpLoss = 0;
        if (isWhiteMove) {
          cpLoss = evalBefore - evalAfter;
        } else {
          cpLoss = evalAfter - evalBefore;
        }

        cpLoss = Math.max(0, cpLoss);

        // If the player played the engine's top move, CP loss is exactly zero by
        // definition — the two independent Stockfish calls inevitably disagree
        // slightly on the eval, so don't penalise the best move with noise.
        const uciMovePlayed = move.from + move.to + (move.promotion || '');
        if (bestMove && uciMovePlayed === bestMove) {
          cpLoss = 0;
        }

        // Book moves: force cpLoss = 0. They still count in the accuracy, as moves that
        // lost nothing. Evaluation is stored normally so the eval chart has no gaps.
        if (isBook) {
          cpLoss = 0;
          console.log(`[STOCKFISH] Move ${i + 1} (${move.san}) is a book move — eval stored, counted as a perfect move`);
        }

        const moveNumber = Math.floor(i / 2) + 1;

        // The grade counts a loss for less where the game is already decided (see
        // gradedCpLoss). evalAfter is white-POV after the sign adjustment above.
        const playerEvalAfter = Math.round(isWhiteMove ? evalAfter : -evalAfter);
        const gradedLoss = gradedCpLoss(cpLoss, playerEvalAfter);

        // Accuracy counts every move, book moves as perfect ones (see calculateAccuracy)
        if (isWhiteMove) {
          whiteLosses.push(gradedLoss);
        } else {
          blackLosses.push(gradedLoss);
        }

        analyses.push({
          moveNumber: moveNumber,
          color: isWhiteMove ? 'white' : 'black',
          move: move.san,
          evaluation: evalAfter / 100, // store in pawn units to match cloud analysis
          bestMove: bestMove,
          principalVariation: principalVariation.length > 0 ? principalVariation : undefined,
          centipawnLoss: cpLoss, // how far it fell short of the engine's best
          gradedLoss,            // what the grade counts of that
          moveQuality: isBook ? 'book' : getMoveQuality(gradedLoss),
        });
      } catch (error) {
        console.error(`[STOCKFISH] Error analyzing move ${i + 1}:`, error);
      }
    }
  } finally {
    engine.terminate();
  }
  
  const whiteAccuracy = calculateAccuracy(whiteLosses);
  const blackAccuracy = calculateAccuracy(blackLosses);
  
  console.log(`[STOCKFISH] Analysis complete! White: ${whiteAccuracy}%, Black: ${blackAccuracy}%`);
  
  return {
    moves: analyses,
    whiteAccuracy,
    blackAccuracy,
  };
}

export async function POST(request: NextRequest) {
  const startTime = Date.now();
  console.log('[ANALYZE] Analysis request started');
  
  try {
    const body = await request.json();
    const { gameId, startMoveIndex = 0 } = body;
    
    if (!gameId) {
      return NextResponse.json({ error: 'Missing gameId' }, { status: 400 });
    }
    
    const [game, depthSetting, usernameSetting] = await Promise.all([
      getGame(gameId),
      getSetting('analysis_depth'),
      getSetting('chesscom_username'),
    ]);
    
    if (!game) {
      return NextResponse.json({ error: 'Game not found' }, { status: 404 });
    }
    
    if (!game.pgn) {
      return NextResponse.json({ error: 'Game has no PGN data' }, { status: 400 });
    }
    
    const depth = parseInt(depthSetting || '10');
    const username = usernameSetting?.toLowerCase() || '';
    const userColor: 'white' | 'black' = game.white.toLowerCase() === username ? 'white' : 'black';
    
    let result;
    
    if (IS_VERCEL) {
      const batchResult = await analyzeGameBatched(game.pgn, depth, userColor, gameId, startMoveIndex);

      // Stopped before evaluating a single move: nothing has changed, so nothing is
      // written -- a re-analysis begun while the engine is unreachable must not
      // replace a finished analysis with an empty one
      if (batchResult.stalled && batchResult.nextMoveIndex === startMoveIndex) {
        return NextResponse.json({
          success: true,
          completed: false,
          nextMoveIndex: startMoveIndex,
          stalled: true,
        });
      }

      // Save analysis result
      const analysisData = {
        gameId,
        analyzedAt: new Date().toISOString(),
        whitePlayer: game.white,
        blackPlayer: game.black,
        whiteAccuracy: batchResult.whiteAccuracy,
        blackAccuracy: batchResult.blackAccuracy,
        moves: batchResult.moves,
        depth: batchResult.depth,
        engine: batchResult.engine,
      };

      if (batchResult.completed) {
        game.analysisCompleted = true;
        game.analysisDepth = batchResult.depth;
        game.analysisEngine = batchResult.engine;
        console.log(`[ANALYZE] Vercel analysis complete - set flags for game ${gameId}`);
        clearInMemProgress(gameId);
        await Promise.all([
          saveAnalysis(gameId, analysisData),
          saveGame(gameId, game),
          clearGameProgress(gameId),
        ]);
      } else {
        // Until every move is in, the game isn't analysed -- even if an earlier run
        // finished: re-analysing replaces that run's moves from the first batch on
        const saves: Promise<unknown>[] = [saveAnalysis(gameId, analysisData)];
        if (game.analysisCompleted) {
          game.analysisCompleted = false;
          saves.push(saveGame(gameId, game));
        }
        await Promise.all(saves);
      }

      return NextResponse.json({
        success: true,
        completed: batchResult.completed,
        nextMoveIndex: batchResult.nextMoveIndex,
        // The engine couldn't be reached for the move at nextMoveIndex: try again from there shortly
        stalled: batchResult.stalled,
        analysis: analysisData,
      });
    } else {
      // Local analysis ignores startMoveIndex - always analyzes full game  
      const analysis = await analyzeGame(game.pgn, depth, userColor, gameId);
      
      const analysisData = {
        gameId,
        analyzedAt: new Date().toISOString(),
        whitePlayer: game.white,
        blackPlayer: game.black,
        whiteAccuracy: analysis.whiteAccuracy,
        blackAccuracy: analysis.blackAccuracy,
        moves: analysis.moves,
        depth: depth,
        engine: 'Stockfish',
      };
      
      game.analysisCompleted = true;
      game.analysisDepth = depth;
      game.analysisEngine = 'Stockfish';
      console.log(`[ANALYZE] Local analysis complete - set flags for game ${gameId}`);

      clearInMemProgress(gameId);
      await Promise.all([
        saveAnalysis(gameId, analysisData),
        saveGame(gameId, game),
        clearGameProgress(gameId),
      ]);
      
      const duration = ((Date.now() - startTime) / 1000).toFixed(2);
      console.log(`[ANALYZE] Analysis complete in ${duration}s - White: ${analysis.whiteAccuracy}%, Black: ${analysis.blackAccuracy}%`);
      
      return NextResponse.json({
        success: true,
        completed: true,
        analysis: analysisData,
      });
    }
  } catch (error) {
    const duration = ((Date.now() - startTime) / 1000).toFixed(2);
    console.error('[ANALYZE] Error after', duration, 's:', error);
    return NextResponse.json(
      { error: error instanceof Error ? error.message : 'Failed to analyze game' },
      { status: 500 }
    );
  }
}

// The most Vercel allows on any plan with Fluid compute. A batch takes far less: see the
// limits in analyzeGameBatched.
export const maxDuration = 300;