# Chess Diary — Architecture

## Overview

Chess Diary is a **Next.js 15 (App Router)** web application for daily-chess players. It lets users record their thinking during correspondence games on Chess.com, attach notes to specific positions, get AI-powered analysis of their thought process, and export their journal to a Word document.

All data is private per authenticated user, with one exception: a game's blog the author has shared ("Share link", or by saving the game's post-game summary once it is over). A shared game's blog can be opened by anyone with its link (a random one, so it leads to no other game), and is listed in the author's directory at `/blog`, which is unlisted: it opens only with the author's secret key (or for the author, signed in). Search engines are asked not to index any of it, and views are logged for the author (see "The public directory of games" and "Who read the blog" below).

### Who may sign up
Accounts are by the admin's approval, so strangers can't spend the app's quotas (Vercel, Redis, stockfish.online) or its AI credit (the AI commentary runs on the server's `ANTHROPIC_API_KEY`, or on the Vercel account's AI Gateway credit for other vendors' models). This is **Clerk's Waitlist access mode**, set in the Clerk dashboard (Configure → Restrictions / Access mode → Waitlist, on the production instance; email must be enabled for the invitations). Anyone without an account asks for access at `/waitlist` (Clerk's `<Waitlist />`; `<ClerkProvider waitlistUrl="/waitlist">` makes the sign-in box offer it instead of "Sign up"); the admin approves them on the Clerk dashboard's Waitlist page (⋯ → Invite), and Clerk emails an invitation to sign up. Until then they have no account and so no session: nothing behind `auth.protect()` in `middleware.ts` can be reached, and no app code is involved in keeping them out. Existing accounts still sign in; to remove one, ban or delete it in the Clerk dashboard. `/waitlist` and its sub-paths are public (`lib/public-routes.ts`), `/waitlisted` is not.

### Accounts carried over between Clerk instances
Data is keyed by a Clerk user ID, and the ID is also stored as a value: the admin (`chess-diary:admin`), each shared blog's owner (`chess-diary:public:blog`) and each directory key's owner (`chess-diary:public:directory-keys`). When the app moved from Clerk's Development instance to Production, the author's account got a new ID; rather than migrate the data, `lib/user-id.ts` maps the Production ID to the Development ID the data was created under (`dataUserId`; one entry, `user_3KgY…T1T` → `user_395G…rNI`). `currentUserId()` — the signed-in user's data ID — is what the app uses wherever the user is identified: the data layer (`getUserId` in `lib/db.ts`), the admin check (`lib/admin.ts`), the blog's owner-or-visitor checks (`/blog`, the blog-post route), the visit log and the directory key. Only a bare "is anyone signed in" check (the board-image route) uses `auth()` directly. Local development still signs in through the Development instance, as the old ID, so both reach the same data (they share the Redis database). Nothing was ever written under the Production ID. Anyone else keeps their own Clerk ID. To carry another account over, add its pair to `DATA_ID_OF`.

---

## Technology Stack

| Layer | Technology | Version |
|---|---|---|
| Framework | Next.js (App Router) | 16.x |
| UI | React + Tailwind CSS | 19.x / 4.x |
| Language | TypeScript | 5.x |
| Auth | Clerk | 6.x |
| Database | Redis (via ioredis) | — |
| File storage | Vercel Blob | — |
| Chess engine (local) | @se-oss/stockfish | 1.x |
| Chess engine (Vercel) | @se-oss/stockfish too, falling back to stockfish.online (HTTP) | 1.x |
| AI analysis | Anthropic Claude API; other vendors' models (Google Gemini, OpenAI, DeepSeek, Qwen, …) through Vercel AI Gateway | — |
| Chess logic | chess.js | 1.x |
| Board diagrams | chessvision.ai (HTTP) | — |
| Word export | docx | 9.x |
| Opening book | Polyglot binary (local file) | — |

---

## Frontend / Backend Split

Chess Diary uses Next.js's **App Router** for both frontend and backend in a single repository. There is no separate backend service.

```
Browser
  │
  │  HTTP / fetch()
  ▼
Next.js (Vercel)
  ├── app/**/page.tsx          ← React Server / Client Components (UI)
  ├── app/api/**/route.ts      ← API Route Handlers (backend logic)
  └── lib/*.ts                 ← Shared server-side modules
```

Pages are React Client Components (`'use client'`) that call API routes via `fetch()`. No server-side props or server actions are used — the pattern is a classic SPA backed by JSON API routes. The one exception is the public directory `/blog`, an async server component that reads Redis directly (see below).

---

## Frontend Pages

| Route | File | Purpose |
|---|---|---|
| `/` | `app/page.tsx` | Home / dashboard |
| `/journal` | `app/journal/page.tsx` | Main journal editor — write entries, select games, view history. The history's game **Filter** lists the games with entries as `lib/game-filter-groups.ts` arranges them: active games first (move due soonest at the top, "your move" when it is), then finished games by the month they ended, newest first. Each is "vs opponent · as White/Black", plus the day and result for a finished game: most opponents have been played more than once, and a pair of games started together ends the same day, so without the colour, day and result entries read alike. The closed dropdown is capped at 18rem |
| `/games` | `app/games/page.tsx` | Game list with analysis status and post-game summary forms. Very short games — finished in under 5 moves (whole moves: White's and Black's), with no journal entry — are left out, behind a "Show them" note (`splitVeryShortGames` in `lib/game-status.ts`). A game still being played is always listed, however young, and if the journal can't be read nothing is left out. Moves are counted from the PGN's text (`countPlies`): chess.js takes over a second to load the whole list's Chess.com PGNs, the text count 8 ms, and the two agree on all 128 of the author's games |
| `/games/[id]` | `app/games/[id]/page.tsx` | Individual game detail and journal entries for that game |
| `/games/[id]/analysis` | `app/games/[id]/analysis/page.tsx` | Move-by-move engine analysis viewer |
| `/blog?key=…` | `app/blog/page.tsx` | **Unlisted** directory of an author's shared games, newest first by month, each linking to its blog; searchable and filterable by result. Opens with the author's secret key, or for the signed-in author (who also sees the link to share); anyone else gets a 404. A server component, read per visit |
| `/blog/[token]` | `app/blog/[gameId]/page.tsx` | **Public** blog of one shared game, at its private link: the walkthrough where readers guess the author's moves. "← All games" appears only for a reader who came through the directory. The author can also open any of their games here by game id (a preview, if it isn't shared); readers can by id only for the games shared before private links (see "Private links to shared games") |
| `/visitors` | `app/visitors/page.tsx` | The author's log of who read the blog: totals for the last day / week / month, then each view (when, which page, approximate location, address, browser, where from) |
| `/settings` | `app/settings/page.tsx` | Chess.com username, AI model, analysis depth, blog auto-sharing threshold |
| `/backups` | `app/backups/page.tsx` | Backup history, download, restore, and prune |
| `/sign-in` | `app/sign-in/[[...sign-in]]/page.tsx` | Clerk sign-in |
| `/sign-up` | `app/sign-up/[[...sign-up]]/page.tsx` | Clerk sign-up (for people the admin has invited, see *Who may sign up*) |
| `/waitlist` | `app/waitlist/[[...waitlist]]/page.tsx` | **Public.** Clerk's `<Waitlist />`: anyone else asks for access here |

---

## Backend API Routes

### Games

| Method | Route | Description |
|---|---|---|
| GET | `/api/games` | List all stored games |
| POST | `/api/games/fetch` | Pull games from Chess.com API and store them |
| POST | `/api/games/start` | Record the start of a new game |
| GET | `/api/games/[id]` | One game and its journal entries without their images (`{ game, entries }`), for the game page |
| POST | `/api/games/[id]/toggle-turn` | Toggle whose turn it is |
| GET | `/api/games/[id]/analysis` | Get saved engine analysis for a game |
| POST | `/api/games/[id]/analysis/progress` | Read/write in-progress analysis state |
| POST | `/api/games/analyze` | Run a game's engine analysis, with Stockfish (stockfish.online if that fails): the whole game at once locally, a batch of moves per request on Vercel |
| POST | `/api/games/analyze-thinking` | Run AI analysis (Claude, or another vendor's model via AI Gateway) on the player's recorded thinking |
| GET | `/api/games/analyze-thinking?gameId=` | How many entries a run will go through (`{ total }`), so the progress bar can say "Entry 1 of N" before the first entry is done |
| POST | `/api/games/[id]/blog-post` | Build the blog from analysis + journal: per-move `sections` (each with its engine check, including the engine's `topLine` in numbered SAN and the analysis `depth`), the written `summary`, the `pgn`, `analysisSummary` (both players' accuracy and move-quality counts, for the end-of-game review), `moveQualities` (the engine's verdict on each ply, in the game's order, `null` where the analysis has none — it colours the move lists), and `gameMeta` with the game's `startDate` and `endDate` called out separately and each player's `whiteRating` / `blackRating` (from the PGN; `null` when it has none). `[id]` is the shared game's private link token, readable without sign-in, or a game id, readable by its author (and by anyone for a game shared before private links) |
| POST / DELETE | `/api/games/[id]/share` | Share the game's blog (adds it to the public index, and so to the `/blog` directory; returns `{ shared, token }`, the private link's token, which "Share link" copies as `/blog/<token>`) / un-share it, retiring the link. Signed-in owner only; either way the directory is read afresh on its next visit. Saving a finished game's post-game summary shares it too (see `/api/journal/post-game-summary`). Un-sharing is done from the author's own directory ("Stop sharing" on each game), which can also share it again |
| GET | `/api/games/blog-suggestions` | Every finished, analysed game scored on comment density, learnings (reviews and engine-flagged misses), the fight (both sides' accuracy, game length) and strong moves (the engine's excellent ones, weighted double in close positions) — the whole library, ranked, each marked `shared` / `hasSummary` and carrying a templated reason for its score. No model is called: the Games page shows the score as an indicator on each game's card ("✍ Blog 87/100", the reason as its tooltip) and prompts by the sharing bar that comes with the scores (`shareThreshold`, the same `blog_share_min_score` setting as auto-sharing, 90 by default, null when off): "Worth sharing" with a way to write the summary or share a game at or above the bar, "worth taking down?" with an Un-share button on a shared game below it. The model's own one-sentence reason is the single-game POST, asked while a post-game summary is written |
| POST | `/api/games/blog-suggestions` | The same judgement for one game (`{ gameId }` → `{ assessment }`), asked for as the post-game summary form opens so the author knows whether the game is one for the blog while they write. No exclusions; saves nothing |
| POST | `/api/blog-directory/key` | Replace the signed-in author's secret directory key; the old link stops working at once |
| GET | `/api/blog-visits` | The signed-in author's visit log, newest first, with a "white vs black" name for each game in it, and whether this deployment records visits |

### Journal

| Method | Route | Description |
|---|---|---|
| GET/POST | `/api/journal` | List entries (filtered by date or game) / create entry. On the way out, a post-game review saved without an eval gets one worked out from the game's analysis (`lib/review-eval.ts`), and a post-game summary shows the analysis's current accuracy rather than the figure it saved (`lib/summary-accuracy.ts`); nothing is written back |
| GET/PUT/DELETE | `/api/journal/[id]` | Read, update, or delete a single entry |
| GET | `/api/journal/export` | Export entries as JSON or .docx Word document |
| POST | `/api/journal/post-game-summary` | Create a post-game reflection entry. A summary means the review is done, so once the game is over (`isGameOver` in `lib/game-status.ts`) this also shares the game's blog, as "Share link" does — but only if the game is worth sharing: the same bloggability score the suggestions are ranked with (see `/api/games/blog-suggestions`) must reach the sharing bar in Settings → "Blog sharing bar" (`blog_share_min_score`; 90 by default, `0` every finished game, `off` never and nothing suggested). The response's `published` says whether it shared, and `share` carries the score and bar so the Games page can say why not. Never while the game is still being played (the opponent could read the thinking), and a failure to share leaves the summary saved. `PUT` (editing the summary) never shares, so a game the author un-shared stays un-shared |

### Backups

| Method | Route | Description |
|---|---|---|
| GET | `/api/backup` | Create and download a full backup |
| POST | `/api/backup/restore` | Restore database from a backup file |
| GET | `/api/backups/list` | List backups stored in Vercel Blob |
| POST | `/api/backups/prune` | Apply tiered retention policy immediately (admin only) |

### Infrastructure

| Method | Route | Description |
|---|---|---|
| GET | `/api/board-image` | A board diagram for `?fen=&pov=white|black`, by redirect. **Public** (copied blog HTML embeds these addresses), so the position must be a real one; only the signed-in author's requests make and store new images, anyone else gets a stored image or is sent to the image service itself; anonymous requests are rate limited (120 / minute / IP). See "Board Diagram Cache" |
| GET/POST | `/api/settings` | Read / save user settings |
| GET | `/api/models` | Models available for AI analysis: Claude from Anthropic, plus (as `gateway`) other vendors' from Vercel AI Gateway when the server has a gateway credential. Both cached (`?refresh=1` bypasses the caches) |
| GET | `/api/eval` | Engine evaluation of one position (`?fen=&depth=`), used by the public blog to rate a reader's guess. **Public** (listed in `lib/public-routes.ts`), so it validates the FEN, clamps depth to 6–18, caches, and rate-limits (30 / minute / IP → `429` + `Retry-After`) |
| GET | `/api/admin/check` | Check if current user has admin access |
| GET | `/api/cron/daily` | Daily maintenance: backup + prune + image cleanup (Vercel Cron) |

---

## Shared Library Modules (`lib/`)

### `lib/db.ts` — Database
The central data access layer. Wraps ioredis and namespaces all keys by user ID — the signed-in user's *data* ID, which is their Clerk ID except for an account carried over from another Clerk instance (see *Accounts carried over between Clerk instances*). Every read/write calls `currentUserId()` (`lib/user-id.ts`) to resolve the current user.

All data is stored in **Redis hashes** (`HSET` / `HGETALL`):

```
chess-diary:{userId}:games       — one field per gameId
chess-diary:{userId}:journal     — one field per entryId
chess-diary:{userId}:analyses    — one field per gameId
chess-diary:{userId}:settings    — one field per setting key
chess-diary:{userId}:progress:{gameId}  — string with 10-min TTL
chess-diary:admin                — string: userId of the admin user

The blog's own keys:
chess-diary:public:blog                       — hash: shared gameId → owner userId
chess-diary:public:blog-links                 — hash: shared gameId → JSON { token, byId }, its private link
chess-diary:public:blog-tokens                — hash: link token → gameId
chess-diary:{userId}:journal-by-game:{gameId} — hash: entryId → the entry without its images (the blog and the AI analysis read these)
chess-diary:{userId}:journal-games            — hash: entryId → its gameId ('' for none), for every entry
chess-diary:{userId}:journal-dates            — hash: entryId → its date, for every entry (the journal page finds the entries to read by these)
chess-diary:{userId}:journal-copies-rebuilt   — string, 1-hour TTL: the copies were just rebuilt
chess-diary:{userId}:directory-key            — string: the author's secret directory key
chess-diary:public:directory-keys             — hash: directory key → owner userId
chess-diary:{userId}:blog-visits              — list: visit log, newest first, capped at 2,000
```

Exported functions: `getGame`, `saveGame`, `deleteGame`, `getGames`, `getJournal`, `saveJournalEntry`, `deleteJournalEntry`, `getAnalysis`, `saveAnalysis`, `getAnalyses`, `getSetting`, `saveSetting`, `getSettings`, `getDb`, `saveDb`.

### `lib/chesscom.ts` — Chess.com API Client
Fetches player games from `https://api.chess.com/pub`. Handles two response formats (archived games return objects; active games return URL strings). Filters to **daily time control** games only.

Key exports: `fetchPlayerGames(username, year, month)`, `fetchActiveGames(username)`, `parseChessComGame(game, username)`.

### `lib/analysis-utils.ts` — Engine Analysis Utilities
Pure functions for processing engine output:
- `calculateAccuracy(centipawnLosses)` / `moveAccuracy(loss)` — a game's accuracy as the plain average of its moves' accuracies, each `100·exp(−(loss/100)^1.3)`, **book moves counted as perfect**. Fitted to Chess.com's own figures (see *Accuracy* below)
- `accuracyFromMoves(moves, color)` / `withCurrentAccuracy(analysis)` — work an analysis's accuracy out from its moves' graded losses, whatever formula it was saved under
- `winningChances(cp)` / `gradedCpLoss(rawLoss, playerEvalAfter)` / `withCurrentGrading(analysis)` — grade each move by the winning chances it gave away, so a loss counts for less where the game is already decided (see *Grading a move* below)
- `getMoveQuality(centipawnLoss)` — classifies a (graded) loss as excellent / good / inaccuracy / mistake / blunder (≤ 25 / 50 / 100 / 200 / more); book moves are labelled at analysis time
- `summarizeAnalysis(analysis)` — both players' accuracy, average graded centipawn loss (book moves excluded) and how many moves fall in each of `MOVE_QUALITIES` (book, excellent, good, inaccuracy, mistake, blunder — the legend on the game's analysis page). Feeds the blog's end-of-game engine review. There is no "brilliant" category: nothing in the analysis produces one
- `qualitiesByPly(moves, plies)` — the quality of each move of the game, in the game's order (`plies` as chess.js's verbose history gives them), for colouring the blog's move lists. A move is found by its move number and colour and must be the same move (check marks, annotations and case aside), so an analysis of another version of the game colours nothing wrongly; a move the analysis doesn't cover, or rates outside `MOVE_QUALITIES`, is `null`. On the author's 82 analysed games, 4,721 of 4,788 moves get a verdict (the rest are where an analysis stops short of the end)

### Accuracy — how the percentage is worked out and kept current
**The formula.** The old one (`100 − |win%(loss) − 50|`) ran a centipawn loss through a win-probability curve as if it were an evaluation, which made almost any loss look cheap: on the author's games it averaged 98.4% where Chess.com said 89.7%, and a 60-move game with a few inaccuracies read 99%. Chess.com's formula is not published, so the current one is **fitted to its figures**: its public game archive carries an `accuracies` field for reviewed games, and 74 of the author's analysed daily games had one (148 sides; 144 after setting aside two analyses from an older version with a units bug). Findings: Chess.com tracks the average centipawn **loss** (rank correlation −0.83), not the drop in win probability (−0.64; at the time the loss carried the position through step caps where a position was lopsided, since replaced by grading — see *Grading a move*); small losses cost almost nothing and large ones a lot (exponent above 1); and opening-book moves count as perfect rather than being left out. With `ACCURACY_SCALE_CP = 100` and `ACCURACY_SHAPE = 1.3` the average miss is about 2.1 points (8.7 before), unbiased, with 89 of 144 sides within 2 points; fitted on half the games and tested on the other half it was about 2.2. A move losing 10 / 25 / 50 / 100 / 200 cp scores about 95 / 85 / 67 / 37 / 9. It was calibrated on depth 15–18 analyses, so a much shallower analysis (noisier losses) will read somewhat lower.

**Kept current, not stored.** Accuracy is derived from an analysis's moves, so a saved figure can only go stale. `getAnalysis` (one game) works it out with `withCurrentAccuracy`, so the analysis page, the blog's engine review, new post-game summaries and the debug route all show the current formula even for games analysed long ago — nothing is rewritten and no re-analysis is needed. `getAnalyses` (the whole table, which feeds backups) stays raw. New analyses save the same figure, counting book moves as perfect in both the Vercel (batched) and local-Stockfish paths.

**Saved summaries.** A post-game summary also copies the accuracy into its own statistics when written. `lib/summary-accuracy.ts` replaces that copy with the analysis's current figure for the author's side (the side the opponent didn't play, read from the summary's game snapshot — which also corrects the few summaries that had saved the opponent's figure) wherever summaries are read: `GET /api/journal` and the Word export. Nothing is written back; a summary whose side or analysis can't be determined keeps what it has.

**Caveat.** Analyses made by an old version that stored pawns where centipawns belong (two of the 74 games turned up, with losses of 0–5 cp throughout) read as near-perfect whatever the formula; re-analysing such a game fixes it.

### Grading a move — a loss counts for less when the game is decided
A pawn given away from +5 to +4 leaves the game won; from +1 to 0.00 it throws an advantage away. So each move is graded by the **winning chances it gave away**: an evaluation `e` (centipawns, the mover's side) becomes an expected score `W(e) = 1 / (1 + exp(−k·e))` with `k = WIN_CURVE_STEEPNESS = 0.005`, and the move's graded loss is `(W(after + loss) − W(after)) / (k/4)` — the chances given away, in the centipawns that would give away as many in a level position (k/4 is the curve's slope at 0.00). Near equality that is the plain loss (100 cp at +0.30 counts 96), so the accuracy formula and the 25 / 50 / 100 / 200 thresholds hold there as before; the further from level, the less a loss counts, and symmetrically in lost games:

| Move | Plain loss | Graded | Category |
|---|---|---|---|
| +5 → +4 | 100 | 35 | good (was an inaccuracy) |
| +1 → 0.00 | 100 | 98 | inaccuracy |
| +3 → +1 | 200 | 156 | mistake |
| +5 → 0.00 | 500 | 339 | blunder |
| +8 → +6 / −5 → −6 | 200 / 100 | 24 / 23 | excellent |

Forced mates (stored as ±100 pawns or more) sit at the ends of the curve, so a slower win, or allowing mate from a long-lost position, counts for next to nothing, and walking into mate from level is a blunder (400). This **replaced the stepped caps** analyses used to be saved under (`normalizeCpLoss`: a loss cut to a pawn once the position after was +3 or the one before −3, half a pawn at ±5, six pawns in all), which gave +5 → +4 no relief at all. Steepness 0.005 was chosen as the gentlest that makes +5 → +4 "good": Lichess's 0.00368 leaves it an inaccuracy (54), 0.007 makes it excellent but already shrinks +3 → +1 to 127.

**What each move carries.** `centipawnLoss` is how far the move fell short of the engine's best — the real gap, shown wherever a "cp" figure appears and used wherever an evaluation is rebuilt (the blog's top-line evaluation and the guess baseline, the AI commentary's evaluation before the move). `gradedLoss` is what the grade counts of it, and `moveQuality` its category: accuracy, the average losses (engine review, post-game summary statistics), the categories' counts and the blog's move colours all go by these. The analysis page colours the CP column by category, with a note on hover ("Counted as 35 cp: the game was already decided") where grading made the category milder; the blog's engine check adds "— the game was already decided" where the category is milder than the gap alone would make it; both legends say a loss counts for less when the game is decided.

**Kept current, not stored.** Like accuracy, grades are derived, so `getAnalysis` regrades every move when read (`withCurrentGrading`, then `withCurrentAccuracy`), and every analysis reads by the current rule without re-analysis or a write. New analyses store the true gap in `centipawnLoss` beside `gradedLoss`. Older ones stored the capped loss: a stored loss below its old cap is taken as it was; one exactly at its cap may have been cut, so the drop between the stored evaluations before and after the move stands in when larger (66 of the author's moves). The drop isn't used otherwise because two separate engine readings of the same position are noisy (within 4 cp on a typical move, but over 3 pawns out on 1 in 100). Regrading is idempotent. Readers that resume an analysis (`/api/games/analyze`) count the graded losses of the moves already done.

**Effect, and Chess.com.** On the author's 84 analysed games their accuracy averages 94.8 instead of 92.3; 36 games rise by more than 2 points (at most 19), none falls. Across both players' moves, categories move up accordingly (213 good → excellent, 115 inaccuracies → good or excellent, 59 mistakes → milder, 24 blunders → milder, the ones to excellent being moves like +20 → +17). Chess.com doesn't grade this way, so the figure now departs from it on purpose: on 152 sides of 76 games with Chess.com's accuracy, the average miss went from 2.5 to 4.5 points, reading 3.9 higher. Refitting the accuracy formula's two constants on graded losses gets no closer than 4.0 (and would lower some games by up to 4 points), so they were left as they were.

### `lib/analysis-prompt.ts` — Claude Prompt Builder
Constructs the prompt sent to Claude for AI analysis of player thinking. Incorporates: position FEN, engine evaluation before/after, best move, principal variation, the player's recorded thought process, and game context. Adjusts wording when the move is in the opening book. An optional `PromptGrounding` argument adds the verified position facts, the engine line in SAN, and the `[[line: ...]]` marker rules described below.

### `lib/position-facts.ts` and `lib/line-verifier.ts` — Keeping AI chess commentary legal
LLMs decode a bare FEN badly, so the AI analyzer invents pieces, threats and moves. Two layers address that (both pure chess.js, no I/O):

1. **Ground the prompt** (`position-facts.ts`): `describePosition(fen)` computes side to move, an ASCII board, every piece's square, check status, all legal moves (with the checks and captures among them), and loose / under-attacked pieces. `uciLineToSan` converts the engine's UCI best move and main line to numbered SAN, and `historyFromPgn` replays the game's PGN for the true move history (the journal-derived history is only a fallback).
2. **Verify the answer** (`line-verifier.ts`): the prompt asks Claude to wrap every move or variation it proposes in `[[line: Nxe5 Nxe5 d4]]`. `verifyAndClean` replays each marker from the entry's FEN (also accepting a line that starts after the move the player made), rewrites legal lines as canonical SAN, and replaces illegal ones with `[illegal line removed]`. The route first sends Claude one correction message (`buildCorrectionPrompt`, listing the failed move and the legal alternatives); whichever attempt has fewer illegal lines is kept.
3. **Moves already played are history, not lines.** Claude sometimes marks a move the game already played — typically the opponent's last move ("After [[line: a4]] the b5-pawn…"), which replayed from the position, with the other side to move, can't be legal and used to be removed (1 of 195 comments, in October 2026). So the prompt now names the move that led to the position (`lastMoveText`, e.g. "16. a4") and says played moves are written as plain text; and `verifyAndClean`, given the game's moves to the position (`playedMovesBefore`), keeps a marker that matches a run of them as numbered history ("16. a4") instead of removing it (`matchPlayed`; checked only after the line fails as a suggestion, so a line legal from the position is still read as one).

This checks *legality* (impossible moves, misplaced pieces), not *soundness* — a legal line can still be a bad idea. Entries without a valid FEN skip both layers.

### `lib/model-catalog.ts` and `lib/model-catalog-server.ts` — The AI model list
The Settings dropdown is built from two fetched lists instead of a hand-edited one, so a newly released model appears without a code change:
- **Claude**, from Anthropic's Models API (`GET /v1/models`). Called directly with `ANTHROPIC_API_KEY`. IDs like `claude-sonnet-5`.
- **Other vendors**, from Vercel AI Gateway's public list (`GET https://ai-gateway.vercel.sh/v1/models`). Called through the gateway (see `lib/ai-gateway-server.ts` below). IDs name the vendor, like `google/gemini-4-neon`; the `/` is how the code tells the two apart (`isGatewayModel`).

- **Server** (`model-catalog-server.ts`, behind `/api/models`): each list is cached in memory for 6 hours (re-fetched on the first request after that; the Settings page's Refresh button forces both). If a source can't be reached it serves its last good list marked `stale`. Claude falls back to the built-in `FALLBACK_MODELS` if there has never been a successful fetch; the gateway has no built-in list (it would be stale within weeks), so until a fetch works only Claude is offered. The gateway list is only fetched and offered when the server has a gateway credential. Simultaneous requests share one fetch.
- **Shared logic** (`model-catalog.ts`):
  - Claude: orders models newest-first by version (then release date), shows the newest of each family plus two older ones.
  - Gateway: keeps only chat models with text output from the vendors in `GATEWAY_VENDORS` (Google first; Anthropic left out because Claude is called directly), drops speed/batch/snapshot copies (`-fast`, `-batch`, `-1017`, …) and special editions (`-code`, `-legal`), then shows the newest 3 per vendor by release date, each labelled with its list price per million tokens in / out. Add a line to `GATEWAY_VENDORS` to offer another vendor.
  - Keeps a saved choice selectable even if it has since disappeared from the list (a saved `claude-haiku-4-5` still matches the listed `claude-haiku-4-5-20251001`), and only calls it "no longer available" if the list it belongs to was actually fetched.
  - `shortModelName` gives the name shown on a review in the journal and the Word export (`sonnet-4`, `gemini-4-neon`).
  - **Reasoning effort** (setting `ai_reasoning_effort`: empty for the model's default, or `low` / `medium` / `high`). `effortToSend` decides what each request carries. Claude gets `output_config.effort`, but only on models that accept it (`claudeSupportsEffort`: Opus 4.5+, Sonnet 4.6+, Haiku 5+, Fable, Mythos; older ones reject the field). A gateway model gets `reasoning.effort`, at the nearest level among those in its `reasoning_options` (`nearestEffort`: the lower one on a tie, never `none`); a model without levels, or one missing from the gateway list, stays at its default. Settings says when the level used differs from the one chosen. Lower effort is the cure for a slow reasoning model: one that thinks past the analysis route's 55-second deadline times out, and the client retries it up to three times.
- **The list refreshes; the selection never does.** A newer model can change cost and behaviour (e.g. a different tokenizer), so Settings only *suggests* one in the same family (Claude only), and `DEFAULT_AI_MODEL` is a fixed constant rather than "latest Sonnet".

### `lib/ai-gateway-server.ts` — Other vendors' models through Vercel AI Gateway
One OpenAI-compatible endpoint (`POST https://ai-gateway.vercel.sh/v1/chat/completions`) for many vendors' models, billed to the Vercel account at the vendors' list prices (Vercel adds no markup). `callGatewayChat` returns the same `{ text, truncated } | { error, retryable }` shape as the Claude call, so the analysis route treats both alike; `finish_reason: "length"` counts as truncated. Errors the user must fix aren't retried and say what to do: 402 means no gateway credit left, 401/403 a rejected credential.

The credential (`gatewayCredential`), first found wins:
1. `AI_GATEWAY_API_KEY`: a key made in the Vercel dashboard (AI Gateway → API Keys). Works anywhere.
2. The `x-vercel-oidc-token` request header: Vercel adds it to every request a deployed function receives, so **production needs no key**. It rotates, so it is read per request, never stored.
3. `VERCEL_OIDC_TOKEN`: written to `.env.local` by `vercel env pull` for local development. Expires after 12 hours; pull again.
- **Thinking-token headroom.** The Models API doesn't say which models think unprompted, so the analyzer route gives known ones extra `max_tokens` up front (scaled by reasoning effort, as above) and, for any other model, retries once with that headroom if a reply is cut off at the limit — so a model released tomorrow works without being named in the code.
- **No answer at all.** A thinking model can spend the whole budget reasoning and return no text (MiniMax M3.1 Flash does, at 7,200 tokens). The route then asks once more with twice the budget, if at least 10 s remain. An empty answer is never saved as a review. It is reported as a failure that suggests a lower effort, or, if it wasn't cut off, as one worth retrying. A move-correction reply that is empty, or cut off when the first answer wasn't, is ignored in favour of the first answer.

### `lib/guess-eval.ts`, `lib/position-eval.ts`, `lib/position-eval-server.ts`, `lib/rate-limit.ts` — Rating a reader's guess
On the public blog, a wrong guess is rated by the engine and set beside my move and the engine's top line (`GuessEvalCard` in `components/blog-shared.tsx`). The pure logic is split from the I/O so it can be unit-tested:

- **`position-eval.ts`** (pure, browser-safe): the `PositionEval` shape (`pawns` White's point of view, `mate`, `depth`), `parseUciInfo` (a line of our own Stockfish's output, which scores from the side to move; a bound, which a search cut short can end on, is passed over), `parseStockfishOnlineEval` (a forced mate is `evaluation: null` plus a signed `mate`, a finished game is `mate: 0` whoever won, and failures are HTTP 200 with `success: false`), `terminalEval` (a checkmated or drawn position is answered locally — the engines don't say who won), `formatPawns` (`+0.3`, `-M2`, `+Mate`, `Checkmate`) and `roundPawns`.
- **`guess-eval.ts`** (pure, browser-safe): `compareGuess` and `rateGuess`. Where each number comes from: the guess is evaluated live; my move's evaluation is the one stored with the blog section; the **top line is reconstructed** as my move's evaluation plus (for White) or minus (for Black) its recorded centipawn loss — the same reconstruction the AI analysis uses. If the reader plays the engine's top move the answer is that reconstructed value and no request is made. The shortfall is graded with the same `getMoveQuality` bands as my own moves, and a difference of 0.1 or less counts as "about the same" because engines wobble that much between runs.
- **Rounding must match the screen.** Comparisons are made on `roundPawns` values (`toFixed`-style), the same rounding `formatPawns` prints, so a sentence can't contradict the number beside it. (`Math.round(x * 10) / 10` does not agree at values like 0.35.)
- **`position-eval-server.ts`** (server): stockfish.online (`fetchStockfishOnlineEval`), which is also game analysis's fallback (see *Engine Analysis*). The blog is public, so a reader's guess isn't rated by our own Stockfish, which would spend the app's Vercel compute. `getPositionEval` — terminal shortcut, then a 24 h in-memory cache (500 entries, oldest dropped first) keyed by position + depth and ignoring the move counters, with simultaneous requests for one position sharing a single engine call. Failures are never cached.
- **`rate-limit.ts`** (server): a small fixed-window limiter keyed by caller. State is per serverless instance, so the limit is approximate; it exists to stop one visitor from spending the free engine API's goodwill, not as a security boundary.
- **Depth.** The blog-post route passes the stored analysis depth through as `engineEval.depth`, and the guess is evaluated at that depth (15 at most, stockfish.online's limit) so the numbers are comparable.
- **Caveat.** The stored evaluation and the live one can come from different engines or depths, so small differences (~0.1) are noise rather than signal. The top line is rebuilt from the true gap (`centipawnLoss`), not the graded loss; for an analysis saved under the old step caps that gap is recovered as described in *Grading a move*.
- **A guess as good as mine, or better, moves the reader on.** If the engine rates a reader's guess at least as well as my move (`comparison.vsMine` is `'better'` or `'same'` — the same judgement the card's sentence is made from, and "same" means within the engine's 0.1 noise), the card resolves as `guessed_better` or `guessed_equal`, as though they had found my move — whether or not either move is the top line. The engine's own top move is accepted at once (`guessed_best`) without a request: `rateEngineBest` rates it from the stored numbers, synchronously, so it can be scored on the spot. Because the verdict arrives after the guess, `earnsMoveOn` decides whether a late answer still applies: it must not already be solved (solving unlocks the next card, which must happen once, e.g. if the reader gave up or found my move meanwhile) and the card must still be mounted. An earlier good guess still counts if the reader has since tried another move, and the card then shows the guess that earned it. If the evaluation fails, nothing advances (and the try is given back — see scoring).

### `lib/guess-score.ts`, `components/blog-score.tsx` — Scoring the reader's guesses
Every move the reader is asked to guess is scored. The rules are constants at the top of `guess-score.ts`, and the on-page legend (`ScoreLegend`) is built from them, so the text can't drift from the rules. All of it is pure and unit-tested; the card only feeds it events.

| Outcome | Thinking hidden | After revealing my thinking |
|---|---|---|
| My move, or one the engine rates the same (within 0.1) | 100 | 50 |
| A move better than mine | 100 + bonus | 100 + bonus + 25 |
| Skip, or out of tries | 0 | 0 |

- **Better-than-mine bonus** by how far above my move the reader's move evaluates: 25 (under 0.5 pawns), 50 (under 1), 75 (under 2), 100 (2 or more, which includes a forced mate I missed or walked into). The extra 25 is for finding it *despite* having read my thinking.
- **Tries.** 3 per move; what is found is worth ×1, ×0.6, ×0.3 on the first, second, third try (the whole positive score, extras included; never a penalty). A move already tried is free and is not sent to the engine again. A guess the engine can't rate (network or API failure) gives its try back. Where the section has no engine check (about 7% of positions) a guess can't be rated, so it carries no penalty and no better-than-mine credit, but it still uses a try — otherwise there would be nothing to stop brute-forcing the move.
- **Penalties** are for a *rated* guess that is *worse than mine*, by how far it sits behind the engine's top line — the same bands as the label on the guess card (`getMoveQuality`), so card and score can't disagree: inaccuracy (more than 0.5 pawns) −10, mistake (more than 1) −20, blunder (more than 2) −30, walking into a forced mate −40 (unless the engine sees mate against the reader whatever they play). At most −60 a move. Revealing the thinking changes none of it, and a guess at least as good as mine is never penalised, however far it is from the top line (so a better move is not also called a blunder).
- **The ledger.** A move's state is a `Ledger`: its attempts (`pending` → `rated`, `unrated`, or `failed`, each remembering whether the thinking was open *when it was played*) and how the move ended (`solved` by one of them, `skipped`, or `out_of_tries`). `scorePosition(ledger)` derives the score and a line-by-line breakdown whose lines always add to the total. Because it is derived, a rating that arrives late — the engine answers after the reader has moved on — changes the score exactly as if it had arrived at once: a poor guess still costs its penalty after the move is solved or skipped (`ScoreBreakdown` says "still checking" meanwhile). A refund can renumber the tries of later guesses.
- **Running out of tries** ends the move only when every try is spent *and* every answer is in, since the last answer may yet prove good enough. `WalkthroughMoveCard.updateLedger` is the single place the ledger changes: it keeps a ref as the latest ledger (handlers and late answers would otherwise see the one from the render they were made in), and ends the move itself when `isOutOfTries` — an event, not an effect. A rating and the solve it earns are one change, so a last try that turns out good enough is never mistaken for one that ran out. While answers are outstanding and no tries are left, further guesses are refused.
- **Display.** `blog-score.tsx` is presentational: `TriesLeft` (dots), `ScoreBreakdown` (one move), `ScoreCard` (the whole game, shown once the game is played through or skipped to the end — a move still locked keeps its name masked), `ScoreLegend` (a closed `<details>` under the introduction). The sticky progress chip also shows the running total. A score is out of 100 per move (a flawless blind game) and can exceed 100%.
- **Client-side only.** The score lives in page state, like the walkthrough's progress: nothing is stored, and there is no leaderboard. The answers are in the page data anyway, so it is an honor system by design.

### `lib/blog-directory.ts`, `lib/blog-directory-server.ts`, `components/BlogDirectory.tsx`, `lib/public-routes.ts` — The public directory of games
`/blog` lists every game its author has shared, so readers can browse instead of following links one by one. The split follows the other blog modules:

- **What is listed.** Exactly the games in the public index (`chess-diary:public:blog`, written by "Share link" or by saving a finished game's post-game summary, read by `listPublishedBlogs`), each author's in their own directory. A game that isn't shared can't be opened by anyone else, so it isn't listed; un-sharing removes it.
- **Unlisted, by a secret key.** `/blog?key=<key>` opens the directory of the author whose key it is; with no key a signed-in author gets their own (and a box with the link, a copy button and "Make a new link"); anyone else, or any key that opens nothing, gets a plain 404 — so the directory can't be found by scanning the site. A key is 128 random bits as 22 characters of base64url (`isDirectoryKey` rejects any other shape before anything is looked up). Each author's current key is a string at `chess-diary:{uid}:directory-key` — kept apart from the settings hash, which the Settings page rewrites whole — with a lookup `chess-diary:public:directory-keys` (key → uid). A key opens a directory only while it is still its author's current key, so replacing it (`rotateDirectoryKey`) cuts off the old link at once; the first key is made with `SET NX`, so two first visits agree on one. This is obscurity, not access control: anyone with the link can pass it on.
- **A game's own link doesn't lead to the rest.** The directory leaves its key in the reader's `sessionStorage` (`DIRECTORY_KEY_STORAGE`), and a game page shows "← All games" only when it finds a well-formed one there — so someone sent a single game can't get from it to the directory. Nor to the author's other games: each is at its own random link (see "Private links to shared games" below), not at its Chess.com game id, which isn't secret.
- **`blog-directory.ts`** (pure, browser-safe): `buildDirectoryEntry` turns a stored game into a row — its private link's token (passed in), players, each player's rating (`ratingsFromPgn`), the author's side (from their Chess.com name), result (`win`/`draw`/`loss`, `null` for anything else), `inProgress` (no result yet), start and end dates (`resolveGameDates`, so a game in progress has no end date), the time control in words (`1/86400` → "1 day per move"), and how much was written (`countCommentary`: entries with something in them, plus whether there's an overall summary — the same entries the blog turns into move sections). `sortDirectory` puts the game that ended last first (an unfinished one by when it began, undated ones last, ties by start then game number), `groupByMonth` makes the headings, `filterDirectory` applies the search (either player, or the game number) and the result filter.
- **`blog-directory-server.ts`** (server): `loadBlogDirectory` reads the published index, then for each owner just their shared games (`getGamesById` — one `HMGET`, not the whole games hash with every PGN), those games' journal entries for the commentary counts (`getGamesJournal` — the image-free copies, not the whole journal), their Chess.com name, and each game's private link (`getSharedBlogLink`), which the row links to. A shared game whose record is gone is skipped. The result is cached in memory for 60 s; the share route calls `clearBlogDirectoryCache` so a change shows at once on the instance that made it (another instance can take up to 60 s).
- **The page** (`app/blog/page.tsx`) is an async server component with `dynamic = 'force-dynamic'`: read per visit, never at build time, so the build needs no database. If the read fails (or the key can't be checked) it says so in an alert rather than failing the page; a keyless stranger still gets the 404 without the database being touched. `BlogDirectory` is the only client part (search and filter state).
- **Stopping sharing.** On the author's own directory (signed in, with or without their key — never for a reader holding the key) each game has a "Stop sharing" button, above the card's link overlay like the profile links. It asks first, in the row ("Stop sharing this game? …" with Stop sharing / Cancel, focus moving to the confirm button and back on Cancel), then calls `DELETE /api/games/[id]/share`: the game leaves the list and the tallies at once, and a note at the top (focused, as the row has gone) says so and offers "Share it again" (`POST` to the same route), which puts it back. A failure says so in the row and leaves the game listed. The author's visits read the directory afresh (the page clears the per-instance cache first), so a game they just stopped sharing can't come back on a reload from another server instance's minute-old copy; readers' visits stay cached.
- **Search engines.** `app/blog/layout.tsx` gives every page under `/blog` `robots: noindex, nofollow, nocache` (and `noimageindex` for Google), and `next.config.js` sends `X-Robots-Tag: noindex, nofollow, noarchive` for `/blog`, `/blog/*` and the blog-post API. `/blog` is deliberately *not* in a `robots.txt`: that file is public and would advertise the path, and a crawler that obeys a Disallow can't see the noindex.
- **A row's markup.** The title (`romank66 (1523) vs opponent_a (1480)`) is the link to the blog, and its `::after` overlay (`after:absolute after:inset-0` on a `relative` `<li>`) makes the whole card clickable. A link can't contain another link, so the two Chess.com profile links live in a separate "Chess.com profiles" line, each wrapped in `relative z-10` so they sit above the overlay (the rest of that line still opens the blog).
- **Public routes** now live in `lib/public-routes.ts` (imported by `middleware.ts`) so a test can pin them. `/blog` is public alongside `/blog/(.*)`; `/blogger` and `/api/blog` are not. Note the test setup replaces Clerk's `createRouteMatcher` with a stub that matches nothing, so the test uses `createPathMatcher` from `@clerk/shared`, which it wraps.

### `lib/blog-link.ts` and the private-links section of `lib/db.ts` — Private links to shared games
Chess.com game ids are public and close together, so a blog at `/blog/<game id>` would let anyone sent one game look up the author's others. A shared game's blog is at `/blog/<token>` instead.

- **The token.** 96 random bits as 16 characters of base64url (`newBlogToken` in `lib/db.ts`), never all digits, so `isBlogToken` (`lib/blog-link.ts`, browser-safe, with `blogPath`) tells one from a game id by shape alone. Stored both ways: `chess-diary:public:blog-links` (gameId → `{ token, byId }`) and `chess-diary:public:blog-tokens` (token → gameId).
- **Lifecycle.** `publishBlog` makes the link (if the game has none) before adding the game to the public index, and returns it; sharing a shared game again keeps it. `unpublishBlog` removes the game, its link and its token in one `MULTI`, so sharing again gives a fresh link and the old one opens nothing. A link is made with `HSETNX`, so two at once agree on one; its token is written first and cleared if it loses, so a crash leaves at worst a stray token, which opens nothing.
- **Resolving.** `getBlogByToken` opens a game only while it is shared and only by its current link. The blog-post route (`resolveBlog`) takes a token from anyone; a game id it takes from the game's author (a shared game, or a preview of an unshared one) and from nobody else — except for a game marked `byId`.
- **Old links (`byId`).** The games shared before private links keep their `/blog/<game id>` addresses, as links to them were already out. Because a link is always made before a game joins the index, a shared game with no link must be one of those: `getSharedBlogLink` gives it its link the first time one is asked for (by the directory or the route), marked `byId`, and `publishBlog` keeps the mark if its author shares it again. Once un-shared it loses the mark, so sharing it again is like any new share. The directory and "Share link" always give the token link, old games included.

### `lib/journal-copies.ts` and the journal section of `lib/db.ts` — What a blog view reads
The journal keeps pasted screenshots inline as data URLs, and they are 98% of its bytes (81 of 82.6 MB on the author's journal). The blog never shows them, yet a blog view used to read the whole journal — every game, images and all — so any page view, a crawler's included, cost ~82 MB of database reads. Now each entry that belongs to a game is also kept **without its images, filed under its game** (`withoutImages`, `entryGameId`), and the public blog reads only those: `getGamesJournal([gameId])` for a game (1–46 KB on the author's shared games), the shared games' copies for the directory's counts. Checked on all 12 shared games: the blog comes out byte-for-byte the same.

- **Kept in step by every write.** `saveJournalEntry`, `deleteJournalEntry` and `saveJournal` (which backup restore and the debug repairs also go through) update the journal and its copies in one `MULTI` transaction. `journal-games` records where each entry's copy is filed, so an entry moved to another game, or off its game, leaves nothing behind, and `saveJournal` can drop the copies of games no longer in the journal.
- **Built once, mended if needed — at most once an hour.** Before reading, `ensureJournalCopies` compares the number of journal entries with the number filed (`HLEN` each: two cheap commands). If they differ — the first time after this change, or if the journal was ever changed some other way — the copies are rebuilt from the whole journal, but only by a reader who wins `SET … EX 3600 NX`: nothing a reader does can make the blog read the whole journal again and again. Readers meanwhile see the copies as they are (on the very first view after deploying, a second simultaneous reader may briefly see a game without its commentary). A rebuild that fails releases the claim, so the next reader tries again.
- **The AI analysis reads them too.** It ran once per journal entry and read the whole journal each time (89 MB by December 2026: several seconds per move before the model was even asked). It now reads the one game's copies. Because what it holds is image-free, it saves only the review (`saveAiReview`, which sets it on the stored entry), never the entry it read, which would erase the images. A failed entry isn't written at all.
- **So does the game page** (`GET /api/games/[id]`). It used to download every game and the whole journal, and pick out one game's entries in the browser.
- **So does the list of which games have entries** (`GET /api/journal/summary`, for the Games and Journal pages), through `getAllGamesJournal`: every game's copies, 1.9 MB rather than 89. Saving a post-game summary reads the one game's, to check it has none yet.
- **The journal page reads only the entries on screen**, in full, since it shows the images: 0.1 MB for the usual seven days rather than 89. A game's are found by its copies (`getGameJournal`), a range of days by `journal-dates` (`getJournalByDate`), which every write keeps in step. The journal itself says which entries there are, so one whose date isn't noted is never missed: it is read to find out, and the date noted for next time. The first visit after this change does that for every entry, so it is as slow as before, once.
- **So does the Word export,** for its range of dates. Only a view or an export that covers every day still reads the whole journal, images included.

### `lib/access-log.ts`, `lib/blog-visits-server.ts`, `components/BlogVisits.tsx` — Who read the blog
Every view of the directory (from `app/blog/page.tsx`) and of a game (from the blog-post route, which each blog page calls once) is logged for its author, and shown on the `/visitors` page.

- **What is recorded** (`visitFromHeaders`): the time, the page (directory or which game), whether it was the author, the address (`x-real-ip`, else the first hop of `x-forwarded-for`), Vercel's location headers (`x-vercel-ip-city` — URL-encoded —, `-country-region`, `-country`), the user agent, and the referring page's origin and path only — never its query, which may carry the directory key. Every header but Vercel's own is the visitor's to set, so each is cut to a few hundred characters, and none of it identifies a person: an address can be shared by a whole network, and the location is worked out from it.
- **Storage.** A Redis list per author (`chess-diary:{uid}:blog-visits`), newest first, trimmed to `BLOG_VISITS_KEPT` (2,000) on every write, so a flood of requests can't grow it — one `LPUSH` + `LTRIM` per view. Records read back are checked (`asVisit`) before they are shown.
- **Only the live site records** (`visitLoggingOn`: `VERCEL_ENV === 'production'`, or `BLOG_VISIT_LOG=1` to try it): development and preview deployments use the same database, and would otherwise fill the log with test visits. A failed write is logged and ignored — a page never fails because its visit couldn't be written.
- **The Visitors page** totals views and distinct addresses by others (not the author) for the last 24 hours, 7 and 30 days, with how many were bots (`describeAgent`: crawlers, link previews, scripts and headless browsers say so in their user agent); then lists each view with the browser in words ("Chrome on Windows"), the place, the address, and where the reader came from ("The directory", a page of this site, or another site's host). The author's own views are hidden unless asked for.

### `lib/review-eval.ts` — The eval on a post-game review
The journal shows the engine's eval beside a post-game review ("Added 61 days after game · +0.40 · good · 25 cp"). It used to come only from a copy saved *with* the review, taken in the browser when the review was written — so it was missing whenever the game hadn't been analysed yet, the review had been edited (an edit saves a fresh review without it), or the recorded move text didn't match the analysis exactly (`0-0` for `O-O`, `Nd2` for `Nbd2`). On the author's real journal that was 234 of 724 reviews. Now `GET /api/journal` works it out from the game when it is read:

- **Anchoring.** `resolveReviewEval` finds the move an entry is about by the *position* it was written from (its FEN, ignoring move counters), because the recorded move is often missing or loosely written; with no FEN it falls back to move number + recorded move. A position reached twice is settled by the recorded move.
- **Only the move actually played.** The eval is attached only if the move the entry recorded *is* the move played there — `0-0`, check/annotation marks and an ambiguous `Nd2` for `Nbd2` all count as the same move — so an entry about a move that wasn't played gets no eval rather than another move's. An entry with no recorded move is about the move played from its position. An analysis whose move text doesn't match the game's (a stale analysis) is not trusted.
- **Read-time, not stored.** `addMissingReviewEvals` fills in only reviews that have none, leaves a saved eval alone (including `0`), skips summaries and entries with no game, loads each game once, and writes nothing back, so it also follows an analysis that is re-run later. A game that can't be loaded, or one malformed entry, only costs its own reviews' evals, and the route returns the journal as stored if anything else goes wrong.
- **Display.** `formatPawnsFine` shows two decimals but reads a mate-sized stored value (the analyses hold some ±100 and beyond) as `+Mate` instead of `+104.00`.
- The Word export doesn't show a review's eval at all (only "Added … days after game").

**While a review is being typed,** the same lookup (`resolveReviewMove`) runs in the browser and `components/ReviewMoveSummary.tsx` shows the result above the box: the move and its category in colour, the eval before and after, the centipawns lost and the engine's best move, or why there is nothing to show. The numbers are saved with the review; an edit that can't find them keeps the ones it had.

### `lib/game-dates.ts` — When a game started and ended
A stored game has a single `date`: the day of its last move (from Chess.com's `end_time`), or for a game still being played just the day it was fetched. A daily game can run for weeks, so the blog calls out the start and end separately (`GameDates` in `components/blog-shared.tsx`). `resolveGameDates` takes the **start** from the PGN's `[Date]` tag (falling back to `[UTCDate]`), which Chess.com sets to the day the game began — checked against real daily games, where the stored end date also equals `[EndDate]`. Tags are read from the PGN text directly (`pgnTag`), so a PGN whose moves can't be parsed still yields them. The placeholder `????.??.??` and impossible dates count as unknown, a start after the end is dropped, and an unfinished game reports no end date (its stored date isn't one). The blog shows whichever of the two is known, and nothing when neither is.

### `lib/players.ts` — Ratings and profile links
Both players are shown with their rating and a link to their Chess.com profile, in the blog's heading and the preview modal's header (`GamePlayers` / `PlayerLink` in `components/blog-shared.tsx`) and in the directory.

- **Ratings come from the PGN**, not from the stored game, which has no rating field: Chess.com writes `[WhiteElo]` and `[BlackElo]` (all 123 of the author's stored PGNs, including games still being played, have both). `ratingsFromPgn` accepts three or four digits and gives `null` for `?`, `0`, a missing tag or anything else; the blog-post route returns them as `gameMeta.whiteRating` / `blackRating`, and the directory builds them into each entry. They are the ratings as recorded in that game's PGN, so they may differ from a player's rating today.
- **Profile links** are `https://www.chess.com/member/<name>`, built by `chesscomProfileUrl`. Usernames arrive from Chess.com's API, so they are not trusted: a name is linked only if it is 1–50 characters of letters, digits, underscore or hyphen (what Chess.com allows), which also guarantees the address stays on chess.com. Anything else (a `/`, `?`, `.`, `@`, a space, non-ASCII…) is shown as plain text. Links open in a new tab with `rel="noopener noreferrer"` so a reader keeps their place in the walkthrough, and carry screen-reader text saying so; the rating is read as "rating 1523".

### `lib/linkify.ts` — Web addresses in prose
`splitLinks(text)` splits commentary into ordinary text and `http(s)://` addresses, so `renderInline` can turn them into links (new tab, `rel="noopener noreferrer"`, long addresses wrap). Addresses are split out *before* notation highlighting, so text inside one is never mistaken for a move. Only addresses with a scheme are linked — `www.…` or a bare filename are not — and only `http`/`https`, enforced at two independent points, so no `javascript:` or `data:` link can be produced whatever the author or the AI wrote. Trailing sentence punctuation is left outside the link, and a closing bracket belongs to the address only if it matches an opener inside it (`…Ruy_Lopez_(opening)` keeps its `)`; `(see https://x.com/a)` does not). A host with no letter or digit (`https://-`) is not a link.

### `lib/notation.ts` — Chess notation in prose
`splitNotation(text, options?)` splits commentary into ordinary text, chess notation and (optionally) branch labels, so the blog can set moves apart from the words around them (a monospaced, tinted chip; see `renderInline` in `components/blog-shared.tsx`). Pure and browser-safe. Each segment is `{ text, kind }` with `kind` one of `'text' | 'move' | 'branch'`; joining the segments always gives back the original text.

- **What counts as notation:** standard algebraic moves (`Nf3`, `exd5`, `Bxd2+`, `e8=Q#`, `O-O-O`) with an optional move number (`10.`, `9...`, a bare `...`) and annotation (`!?`). Moves written one after another are **one run**, so `9...Bxd2+ 10. Nxd2` is a single chip. It accepts both the author's `9...Bxd2+` and the AI's canonical `9... Bxd2+` (`formatSanLine`).
- **It is a pattern match, not a legality check.** `a4` is marked whether it is a move or a square, and look-alikes are marked too; that suits commentary, where the author is nearly always talking about the board. Words and numbers that merely resemble moves (`B2`, `1-0`, `3.5`, `e2e4`, `abc4`) are left alone.
- **No regex lookbehind.** Older Safari can't parse one, and a parse error would take down the whole public blog page; the character before a run is captured and handed back as plain text instead.
- **Branch labels (`branchLabels: true`).** When calculating, the author names the lines they are working through — `(a)`, `(a3)` (sub-variation 3 of variation a), `(b21)`, `(iii)`, or `b1)` opening a line. `(a3)` has the same shape as a pawn move and used to be chipped as one. With the option on, such a label is reported as `kind: 'branch'` and drawn as an indigo, upright, proportional-font pill (`BranchLabel`), so it reads differently from the slate monospaced move chip. Labels are found *first*, and moves are looked for only in the text between them, so nothing inside a label is ever a move. Grammar, taken from the author's real journal: a single letter `a`–`h`; a letter `a`–`e` with a rank `1`–`4`; a letter and two or more digits; roman numerals `i`–`x`. A label is a token on its own: the brackets must not run into a word before (`move(s)`, `f(a)`) or after (`(a)typical`, `(a3)Nf3`), and `(a)(b)` is two labels.
  - **Ranks 5–8 stay moves.** `(a5)`…`(a8)`, `(c5)`, `(f6)`, `(h4)` and anything with a piece or more text in the brackets (`(Nf3)`, `(a3 Nf6)`, `(O-O)`) are moves: a real square in brackets is far more likely than a fifth sub-variation. Of the bracketed squares in the author's journal, only `(f6)` was a real move, and it stays one.
  - **Author's own words only.** The option is off by default, and the blog turns it on (`AUTHOR_WORDS`) only for the author's thinking, post-game review and overall summary — never for `aiReview`. In the AI's text a lone `(e4)`, `(c5)` or `(g5)` really is a square, and would be wrongly marked as a branch.
  - **`startsLine`.** The list form `b1)` is a label only where it opens a line. `renderInline` passes `startsLine: false` for text that carries on after a bold phrase (and for the bold text itself) and for the pieces after a web address, so `**Note:** b1) go on` still treats `b1` as a move, as before. The bracketed form needs no such rule.
  - Not applied to the Word export or the copy-to-clipboard text, which have no chips.

### `lib/figurine.ts`, `components/Figurines.tsx` — Pieces drawn as figurines
Moves are shown in figurine notation, `♞f3` for `Nf3`: on the blog (prose chips, move lists, engine lines, headings, the score card) and in the diary (the Journal page's entries, AI comments, post-game reviews and move labels; the game page; the post-game summary card). Display only: what is stored, typed, copied to the clipboard or exported to Word keeps the letters.

- **The switch.** Settings → "Chess Pieces in Text" stores `piece_notation` (`PIECE_NOTATION_SETTING`) as `figurines` or `letters`; unset, or anything else, reads as figurines (`pieceNotation`). It is the author's choice for their blog too: the blog-post route returns the owner's as `pieceNotation`, so every reader sees what the author chose. Pages pass it down through `PieceNotationProvider` (the Journal page and the game page from `/api/settings`, the blog page and the preview modal from the blog-post response); under `letters`, `<Figurines>` shows its text as it is. With no provider it draws figurines.
- **Which letters.** `<Figurines>` runs any text through `splitNotation` and changes only the moves it finds, so a word (`Bad`, `Kasparov`) or a hand-typed move that isn't notation keeps its letters. Within a move, `splitPieces` takes the letter a piece move opens with (`Nbd2`, `R1e2`, `Qh4+`) and a promotion's piece (`e8=Q`); pawns and castling are unchanged.
- **The symbols.** One per piece whichever side moves, as in print: the solid shapes (♚♛♜♝♞), which stay legible at text size. Monospace fonts lack them, so each sits in a span naming fonts that draw them (Segoe UI Symbol, Noto Sans Symbols 2, DejaVu Sans, Apple Symbols) and `font-variant-emoji: text`. The span carries the letter as `data-figurine`; tests about something other than the symbols read markup through `renderWithLetters` (`__tests__/helpers/render-letters.ts`), which puts the letters back.

### `lib/opening-book.ts` — Opening Book Lookup
Reads a Polyglot binary opening book from `public/books/opening-book.bin` (or `data/opening-book.bin` locally) using Zobrist hashing. Returns candidate moves for a position. Pure file I/O — no network calls. Used during analysis to tag book moves.

- **The book.** dec2015 (69 MB, 4.3 million entries), which replaced Titans (1.9 MB) in November 2026: Titans had nothing at all after 1.e4 c5 2.c3 Nc6, for one, so a game in that line lost its book moves at move 3.
- **Bundled with one route.** `next.config.js` includes the file in the analysis route's function only (`outputFileTracingIncludes`); it used to go into all 36 API routes, which was harmless at 1.9 MB but not at 69.
- **A move is checked by its position**, not by how the game got there, so a move can be book again after some that weren't, when the game transposes into a known position. (With Titans, 6.Nf3 in 1.e4 c5 2.c3 Nc6 3.d4 cxd4 4.cxd4 d5 5.exd5 Qxd5 was book after six moves that weren't: the same position arises from 2...d5 3.exd5 Qxd5 4.d4 cxd4 5.cxd4 Nc6.) Stopping at the first move out of book was tried and dropped: a book doesn't list every sideline.

### `lib/board-image-request.ts`, `lib/board-image-storage.ts`, `/api/board-image` — Board Diagram Cache
Board diagrams are PNGs drawn by `https://fen2image.chessvision.ai` and kept in Vercel Blob (public), keyed by the position (placement, side to move, castling, en passant) and the side it is drawn from. The daily cron deletes images older than 90 days.

- **Checked requests** (`parseBoardImageRequest`): the endpoint is public, because the blog's copied HTML embeds `/api/board-image` addresses that readers elsewhere load without signing in. So the position must pass chess.js's `validateFen` (four to six fields; missing move counters are filled in), at most 100 characters, and the side must be exactly `white` or `black`; anything else is a 400 before the store is touched. The image service's address and the storage key are built only from the checked fields, so a request can't steer either (path or query injection into the image service was possible before). The storage key is unchanged, so images stored before are still found; every position in the author's journal and games (829 and 112) passes the check.
- **Only the author makes images.** `findCachedBoardImage` is a single `head()` on the store; `generateBoardImage` fetches from the image service and `put()`s the result — the part that costs. The endpoint generates only for a signed-in request. Anyone else is redirected to the stored image if there is one, or else straight to the image service, so their browser fetches the picture and nothing is spent on this account. (The chess-api.com renderer used as a fallback before no longer returns an image.)
- **Anonymous requests are rate limited** (120 a minute per address, per server instance, `lib/rate-limit.ts`) before the store is asked. A stored image's redirect is cacheable at the CDN for an hour (`s-maxage=3600`), so repeat views of a page don't run the function; anything else is `no-store`, so the author's next request makes the real image.
- **The Word export** calls `getCachedBoardImage` directly (find, else generate) rather than the public endpoint, which as a server-side request carries no session and could no longer make images. A failure leaves the position as text in the document. Note that the export also writes each generated diagram back into its journal entry (`images[0]`), which adds to the journal's size.

### `lib/backup-prune.ts` — Backup Retention Policy
Tiered deletion strategy for Vercel Blob backups:
- **Last 7 days** — keep every daily backup
- **Days 8–35** — keep the newest backup per calendar week
- **Older** — keep the newest backup per calendar month

### `lib/admin.ts` — Admin Access
The first authenticated user is automatically promoted to admin. Admin status is stored in a single Redis key (`chess-diary:admin`). Admin-only endpoints include backup management and debug routes.

### `lib/timestamps.ts`
Generates local-timezone ISO timestamps and filters journal entries by date range.

---

## Reusable Components (`components/`)

| Component | Purpose |
|---|---|
| `PostGameSummaryCard.tsx` | Collapsible card displaying a post-game reflection entry (stats grid + coloured reflection sections). A summary may also hold free text (`reflections.overall`, e.g. comments imported from the author's older Word diary), shown first with no heading — likewise in the blog's overall summary and the Word export |
| `PostGameSummaryForm.tsx` | Form for writing post-game reflections: "What went well", "Mistakes", "Lessons Learned", "Next Steps" |
| `BlogPostModal.tsx` | Modal for generating and viewing a game analysis as a formatted blog post |
| `BlogDirectory.tsx` | The directory of shared games at `/blog`: games by month, each linking to its blog, with a search box and a result filter; remembers the directory key for the visit. On the author's own directory each game has "Stop sharing" |
| `DirectoryShareLink.tsx` | On the author's own directory: the secret link, a copy button, and "Make a new link" |
| `BlogVisits.tsx` | The Visitors page's totals and table of who read the blog |
| `blog-score.tsx` | The scoring game's display (`TriesLeft`, `ScoreBreakdown`, `ScoreCard`, `ScoreLegend`); numbers come from `lib/guess-score.ts` |
| `blog-shared.tsx` | Types and interactive pieces shared by the modal and the public `/blog/[gameId]` page: `GameWalkthrough` (guess-the-move cards), the commentary boxes (`ThinkingBlock`, `AiAnalysisBlock`, `PostGameBlock`), `EvalCallout`, and `GuessEvalCard` (engine check of a reader's guess). `renderProse` / `renderInline` render commentary text with `**bold**`, web addresses as links, and chess notation set apart. A move has three phases (`puzzle` → optionally `thinking_shown` → `complete`); solving it — by playing my move, the engine's top move, any move the engine rates as well as or above mine, by skipping it (offered from the start), or by running out of tries — goes straight to `complete`, which shows the score breakdown, the thinking, engine check (with the engine's top line when my move wasn't its top move), AI analysis and post-game review together. At the end of the game `EngineSummaryCard` shows both players' accuracy and move-quality counts, sealed behind the same unlock as the overall summary. Step counters count whole moves (`formatMoveCount`: 16 plies read "8", an odd ply "4.5") |

### Blog layout
The public blog and the preview modal share `GameWalkthrough`, and the page is `max-w-6xl` (the modal `max-w-5xl`). Each guess card lays itself out with a **container query** (`@container` / `@4xl:` — about 896px of card width), not a viewport breakpoint, so the narrower modal adapts correctly: below that it is one column; above it the board and its controls sit on the left (28rem) and the prompts, feedback and commentary read down the right. **The board column is sticky** (`self-start`, `top-4`) so the diagram stays in view while the reader scrolls a tall right-hand column (thinking, engine check, AI and post-game commentary). Three things make that safe: the card uses `overflow-clip`, not `overflow-hidden` (hidden makes the card a scroll container, and the board would stick to the card instead of the window); sticky applies only when the window is at least 42rem tall (`[@media(min-height:42rem)]`), because a column taller than the window would leave its bottom out of reach; and, in two columns, the move list is capped at four rows (`max-h-24`) and scrolls, keeping the current move in sight as the board steps, so the column is at most about 39rem tall (28rem board, step controls, four rows of moves) however long the stretch of moves — under the 42rem guard. In one column nothing is sticky or capped. The single-column grid track is `minmax(0,1fr)` — a plain `auto` track grows to the widest control row and clips a phone-sized card. Running prose (intro, overall summary) is capped at `max-w-3xl` so lines stay readable on a wide page, and the "Unlocked" progress chip (which also carries the running score) sits at the top-right except on `2xl` screens, where the margin is wide enough to hold it beside the column.

**Move colours.** The move lists (`MoveChips`) tint each move by the engine's verdict (`moveQualities` from the blog-post route), in the analysis page's legend colours (`QUALITY_BADGE`: book purple, excellent green, good blue, inaccuracy light yellow, mistake orange, blunder red), explained by `MoveQualityLegend` under the introduction. A move is coloured only once the reader is past it: in a guess card, the moves leading to my move and my move itself are coloured when it is solved (guessed, skipped or out of tries) — sooner, an opponent's blunder just before the guess would point at the answer — and the next card's moves stay plain until that one is solved. In "The rest of the game", where nothing is left to guess, each move is coloured once the reader has stepped onto it (and stays so on stepping back), so a blunder further on doesn't give the story away. A coloured move that is the current one keeps its tint and gets a purple ring (a book move's tint is the current move's purple); the guessed move is bold in its verdict's colour (without an analysis it keeps showing how the reader did, green or amber, as before). Each coloured move also says its verdict in its `title` and `aria-label`, not by colour alone. A game without an analysis has no colours and no legend.

---

## Key Architectural Patterns

### Engine Analysis
Stockfish 17.1 (WebAssembly, from the `@se-oss/stockfish` npm package) analyses every game, run as a child process of the server:

- **Local / non-Vercel**: the whole game in one request, no time limit (`analyzeGame`).
- **Vercel**: in batches (`analyzeGameBatched`), each stored as it ends, so the browser asks for one after another until the game is done. `lib/own-stockfish.ts` starts the engine with the batch and stops it at the end.

**Shipping the engine.** `next.config.js` keeps the package out of the bundle (`serverExternalPackages`; bundled, it looks for its files in the wrong place) and adds its 79 MB to the one route that needs it (`outputFileTracingIncludes`), beside the 69 MB opening book. Vercel allows 250 MB per function, so a much bigger book or engine would not fit. The engine process takes about 470 MB of memory.

**One evaluation per position.** The position after a move is the one the next move is played from, so its evaluation serves for both: a batch of N moves makes N + 1 searches, not 2N, and a move's "before" can't disagree with the previous move's "after".

**Time limits.** The route may run 300 s (`maxDuration`), and several limits keep a batch far from it:
- a search stops after 10 s (`movetime`), answering with the depth it got to;
- a move that takes over 90 s, whatever is holding it up, ends the batch there (`ANALYSIS_MOVE_LIMIT_MS`);
- a batch begins no move once 60 s have gone (`ANALYSIS_BATCH_BUDGET_MS`), ending early (`completed: false`, not stalled) for the next one to carry on.

If a batch is cut off all the same (a 504 from Vercel, a dropped connection), the browser (`runEngineAnalysis` in `lib/engine-analysis-client.ts`) waits 20 s and asks for it again from the last move it knows was stored. Moves beyond that point, from a batch that was stored but whose reply was lost, are replaced rather than stored twice.

**The fallback.** When our own engine doesn't start, crashes or goes quiet, stockfish.online (Stockfish over HTTP, no key) does the rest of that batch; the next batch tries our own again. Things to know about it:
- **Rate limit.** Behind Cloudflare, it turns away more than about five requests in ten seconds (HTTP 429, `Retry-After: 10`). Calls are spaced 2.5 s apart per instance (`STOCKFISH_ONLINE_SPACING_MS`; 2 s still drew 429s over a long run), and a 429 holds the next call back for as long as it says (at most 15 s).
- **Depth.** It searches to 15 at most.
- **One engine per move.** If our engine fails between a move's two positions, the position before is evaluated again with stockfish.online, so the move's loss isn't the gap between two engines searching to different depths.

**What was used.** `analysis.engine` and `game.analysisEngine` say `Stockfish`, `stockfish.online`, or `Stockfish + stockfish.online` when a game was shared, earlier batches included. `analysis.depth` and `game.analysisDepth` are the *shallowest* depth any of the game's positions was really searched to, which can be less than the setting. (Analyses stockfish.online made between 23 November and 11 December 2026 recorded the setting instead: "18" there means 15.)

**chess-api.com**, the main engine until December 2026, is gone: from November it accepted requests and never replied ("You are #2614 in public queue", said its WebSocket), which cost a 10 s wait each time it was tried. Older analyses still name it.

**No gaps.** A move used to be *skipped* whenever the engine didn't answer, and the run still marked the game analysed — on the author's games 20 analyses were short of moves, two of them entirely empty (accuracy 100% for both sides). Now:
- **A finished position** (checkmate, stalemate) is worked out locally (`terminalEval`).
- **If neither engine answers**, the position is tried again once after a pause (1.5 s; `ENGINE_RETRY_PAUSE_MS`). If it still fails, the batch stops *at* that move (`stalled: true`, `nextMoveIndex` = that move) instead of skipping it; the browser waits 20 s and resumes from there, up to 3 times in a row without progress, then says where it stopped. A batch that stops before evaluating any move writes nothing, so a re-analysis begun while the engines are failing can't replace a finished analysis with an empty one; and while a re-run is unfinished, the game is marked not analysed.
- **Anything thrown** while analysing a move stops the batch there too.

The analysis page warns when an analysis has fewer moves than the game ("Only 0 of 55 moves were evaluated…") and points to re-analysing it; that covers analyses saved before this.

### AI Thinking Analysis
Requires engine analysis to be completed first. Sends the player's recorded thought process, engine evaluation, best move and principal variation to the chosen model: Claude directly, or another vendor's model through Vercel AI Gateway. The model, verbosity and reasoning effort are user-configurable via Settings. Thinking counts against the token limit, so models that think get headroom on top of the verbosity limit, following the effort level the model is actually sent: 4,000 tokens at low, 6,000 at medium or the model's default, 12,000 at high for Claude; 16,000, or 32,000 at high, for every gateway model, held to the longest reply the gateway says the model gives (`maxOutputTokens`). Supports re-analysis and batching across multiple journal entries for a single game.

**Time limits.** The browser (`lib/thinking-analysis-client.ts`) first asks for the number of entries (`countThinkingEntries`, the `GET` above), then sends one request per journal entry, three at a time (`CONCURRENCY`; nearly all of the wait is the model thinking, and each review is saved to its own entry, so they can't overwrite each other). Each request reads only that game's image-free entries (see the journal copies above) and logs one `[AI-ANALYSIS] Entry N timings:` line: load, model (with the number of calls), save and total.
- **Why other vendors' models are slower.** Not the gateway: a reply's time is the tokens written divided by the host's speed, and these models write far more hidden reasoning. On one made-up entry in December 2026 (default effort, called directly) Opus 5.5 wrote 1,647 tokens, 861 of them thinking, in 20 s; Fable 5.2 2,281 (1,559 thinking) in 26 s; Sonnet 5.5 1,729 (1,030 thinking) in 15 s: 83 to 117 tokens a second. DeepSeek V4 Pro at high effort wrote 8,314 (7,719 thinking) on a real entry, in 42 s at 198 tokens a second, and its six hosts ranged from 48 to 185 tokens a second. So gateway requests ask for the fastest host (`providerOptions.gateway.sort: 'tps'`; the gateway's own choice goes by uptime and time to the first token), and the headroom above is generous, because a reply that runs out is thrown away and asked again.
- **Trusting the engine.** The prompt tells the model to take the engine's moves and evaluations as given, and exempts the engine's line from the rule to replay a line before quoting it (`lib/analysis-prompt.ts`). This is meant to cut the thinking spent working out again what the engine has already said; compare the speed log before and after.
- **Speed log.** Each model call logs one line (`logModelSpeed`): `entry 7 speed: deepseek/deepseek-v4-pro on azure, 23.4s, 4100 tokens (3500 thinking), 175 tokens/s`.
- Server side, the route runs for up to 300 s: `maxDuration`, the most Vercel allows on any plan with Fluid compute. It stops its own work at 290 s (`DEADLINE_MS`), so the answer is always clean JSON. The model call gets whatever is left; a second call (a cut-off reply, or illegal moves to correct) is skipped if under 10 s remain, and the first answer is kept.
- Browser side, the client waits up to 310 s per request. It retries overloads, server errors and network failures up to three tries in all.
- A timeout is never retried. That covers the model call running out of time (`timeoutResult`, `retryable: false`), Vercel's 504 at its limit, and the browser's own wait. A model that needed longer than the whole time allowed will need it again, and each try is billed. The entry is left without a comment, the run carries on, and the message suggests a lower reasoning effort or a faster model.

### Word Document Export (`/api/journal/export`)
1. Load the journal entries of the requested date range (`getJournalByDate`) and the games
2. Group by date, sort chronologically
3. For each entry, resolve the board image (cached base64 → Vercel Blob → chessvision.ai generation)
4. Render using the `docx` library: date headings, game headers with timestamps, board diagrams, entry content, move metadata, AI reviews, post-game reviews, and post-game summary cards with coloured shading
5. Stream the resulting `.docx` buffer as a download

### Board Image Caching
FEN strings are base64-encoded to produce a filesystem-safe blob key (`boards/{encodedFen}-{pov}.png`). A HEAD request checks existence before fetching from chessvision.ai, keeping redundant external calls to zero once an image is cached.

### Backup & Restore
The daily cron snapshots all Redis keys for all users into a single JSON file uploaded to private Vercel Blob storage (`backups/journal-{YYYY-MM-DD}.json`). Restore reads the file, parses each Redis key type (hash vs string), and writes back using the appropriate command. The prune policy runs after every backup.

---

## Data Flow: Writing a Journal Entry

```
User types thought + selects game
         │
         ▼
POST /api/journal
  ├── auth() → resolve userId
  ├── Attach FEN from game, opponentLastMove from PGN (san|from|to)
  └── saveJournalEntry() → Redis HSET chess-diary:{userId}:journal
```

## Data Flow: AI Analysis

```
User clicks "Analyse Thinking"
         │
         ▼
POST /api/games/analyze-thinking
  ├── Verify engine analysis exists (GET analysis from Redis)
  ├── Load journal entries for the game
  ├── Ground the prompt: position facts, SAN engine line, PGN history (lib/position-facts.ts)
  ├── Build prompt (lib/analysis-prompt.ts)
  ├── Call the model: Anthropic for Claude, Vercel AI Gateway for any other vendor (lib/ai-gateway-server.ts)
  ├── Verify [[line: ...]] markers with chess.js; one correction retry if any are illegal (lib/line-verifier.ts)
  └── Save aiReview to journal entry → Redis HSET
```

## Data Flow: Fetching Games

```
User clicks "Fetch Games"
         │
         ▼
POST /api/games/fetch
  ├── getSetting('chesscom_username')
  ├── Promise.all([
  │     fetchPlayerGames(username, month-0),   ← parallel
  │     fetchPlayerGames(username, month-1),
  │     fetchPlayerGames(username, month-2),
  │     fetchActiveGames(username)
  │   ])
  ├── parseChessComGame() → filter to daily only, deduplicate
  ├── getGames() → load existing flags in one Redis call
  └── Promise.all(uniqueGames.map(saveGame))  ← parallel saves
```

---

## Environment Variables

| Variable | Required | Purpose |
|---|---|---|
| `REDIS_URL` | Yes | Redis connection string |
| `ANTHROPIC_API_KEY` | Yes | Claude API key for AI analysis |
| `AI_GATEWAY_API_KEY` | No | Vercel AI Gateway key for other vendors' models. Not needed on Vercel, where each request carries an OIDC token; locally `VERCEL_OIDC_TOKEN` from `vercel env pull` works too |
| `CRON_SECRET` | Yes | Bearer token to authenticate Vercel Cron calls |
| `BLOB_IMAGES_READ_WRITE_TOKEN` | Yes | Vercel Blob token for board images and backups |
| `LOG_AI_PROMPTS` | No | Set to `1` to log Claude prompts to `ai-prompt-debug.log` |

Clerk authentication variables (`NEXT_PUBLIC_CLERK_*`) are managed separately by the Clerk dashboard integration.

---

## Scheduled Jobs

Configured in `vercel.json`:

```json
{
  "crons": [{ "path": "/api/cron/daily", "schedule": "0 2 * * *" }]
}
```

Runs daily at **2:00 AM UTC**. Tasks (in order):
1. **Database backup** — full Redis snapshot → private Vercel Blob
2. **Backup prune** — apply tiered retention policy
3. **Board image cleanup** — delete cached board PNGs older than 90 days

Max function duration: 60 seconds.
