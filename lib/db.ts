import Redis from 'ioredis';
import { randomBytes } from 'crypto';
import { currentUserId } from './user-id';
import { withCurrentAccuracy, withCurrentGrading } from './analysis-utils';
import type { Game, JournalEntry } from '@/types';
import { BLOG_VISITS_KEPT } from './access-log';
import { entryGameId, withoutImages } from './journal-copies';
import { filterEntriesByDate } from './timestamps';

export interface DatabaseData {
  games: Record<string, any>;
  journal_entries: any[];
  move_analysis: any[];
  settings: Record<string, string>;
  game_analyses?: Record<string, any>;
}

// Create Redis client
let redis: Redis | null = null;

function getRedisClient(): Redis {
  if (!redis && process.env.REDIS_URL) {
    redis = new Redis(process.env.REDIS_URL, {
      connectTimeout: 5000,       // 5 s to establish a TCP connection
      commandTimeout: 10000,      // 10 s per individual command; prevents indefinite hangs
      maxRetriesPerRequest: 2,    // fail fast instead of retrying 20 times (default)
    });
  }

  if (!redis) {
    throw new Error('Redis not configured');
  }

  return redis;
}

// Get user ID from Clerk
async function getUserId(): Promise<string> {
  // The id the signed-in user's data is kept under, which for a carried-over
  // account is not its Clerk id (see lib/user-id.ts)
  const userId = await currentUserId();

  if (!userId) {
    throw new Error('User not authenticated');
  }
  
  return userId;
}

// Helper: parse all fields of a Redis hash into an object of parsed values
function parseHashRecord(raw: Record<string, string>): Record<string, any> {
  const result: Record<string, any> = {};
  for (const [field, value] of Object.entries(raw)) {
    result[field] = JSON.parse(value);
  }
  return result;
}

// Helper: parse all fields of a Redis hash into an array of parsed values
function parseHashArray(raw: Record<string, string>): any[] {
  return Object.values(raw).map(v => JSON.parse(v));
}

// ============================================================
// Games — Redis Hash: chess-diary:{uid}:games
//   field = gameId, value = JSON game object
// ============================================================

export async function getGame(gameId: string, userId?: string): Promise<any | null> {
  const uid = userId || await getUserId();
  const client = getRedisClient();
  const data = await client.hget(`chess-diary:${uid}:games`, gameId);
  return data ? JSON.parse(data) : null;
}

export async function saveGame(gameId: string, game: any, userId?: string): Promise<void> {
  const uid = userId || await getUserId();
  const client = getRedisClient();
  await client.hset(`chess-diary:${uid}:games`, gameId, JSON.stringify(game));
}

export async function deleteGame(gameId: string, userId?: string): Promise<void> {
  const uid = userId || await getUserId();
  const client = getRedisClient();
  await client.hdel(`chess-diary:${uid}:games`, gameId);
}

export async function getGames(userId?: string): Promise<Record<string, any>> {
  const uid = userId || await getUserId();
  const client = getRedisClient();
  const raw = await client.hgetall(`chess-diary:${uid}:games`);
  return parseHashRecord(raw);
}

// Just the named games, not the whole hash (a game's PGN is long): the public
// directory reads a dozen of a few hundred. Games that are not there are left out.
export async function getGamesById(gameIds: string[], userId: string): Promise<Record<string, Game>> {
  if (gameIds.length === 0) return {};
  const client = getRedisClient();
  const values = await client.hmget(`chess-diary:${userId}:games`, ...gameIds);
  const games: Record<string, Game> = {};
  gameIds.forEach((id, i) => {
    if (values[i]) games[id] = JSON.parse(values[i] as string);
  });
  return games;
}

export async function saveGames(games: Record<string, any>, userId?: string): Promise<void> {
  const uid = userId || await getUserId();
  const client = getRedisClient();
  const key = `chess-diary:${uid}:games`;
  const pipeline = client.pipeline();
  pipeline.del(key);
  for (const [id, game] of Object.entries(games)) {
    pipeline.hset(key, id, JSON.stringify(game));
  }
  await pipeline.exec();
}

// ============================================================
// Journal — Redis Hash: chess-diary:{uid}:journal
//   field = entryId (string), value = JSON entry object
//
// The blog's copies, kept in step by every write below (in the same transaction):
//   chess-diary:{uid}:journal-by-game:{gameId}  hash: entryId → the entry without its images
//   chess-diary:{uid}:journal-games             hash: entryId → its gameId ('' for none), for
//                                               every entry: where its copy is filed
// The journal is 98% pasted images, which the blog never shows, so the public
// blog reads one game's copies instead of the whole journal (lib/journal-copies.ts).
// So does the AI analysis, once per entry; it saves with saveAiReview, which
// keeps the stored images, never by writing back the copy it read.
//
//   chess-diary:{uid}:journal-dates             hash: entryId → its date, for every entry
// The journal page does show the images, but only of the days or the game being
// looked at: the ids of those entries are found in the dates or the copies, and
// only they are read in full (getJournalByDate, getGameJournal).
// ============================================================

const journalKey = (uid: string) => `chess-diary:${uid}:journal`;
const gameJournalKey = (uid: string, gameId: string) => `chess-diary:${uid}:journal-by-game:${gameId}`;
const entryGamesKey = (uid: string) => `chess-diary:${uid}:journal-games`;
const entryDatesKey = (uid: string) => `chess-diary:${uid}:journal-dates`;
const copiesRebuiltKey = (uid: string) => `chess-diary:${uid}:journal-copies-rebuilt`;

/** The copies are rebuilt from the whole journal at most this often, whatever happens. */
export const JOURNAL_COPIES_REBUILD_SECONDS = 3600;

export async function getJournalEntry(entryId: number, userId?: string): Promise<any | null> {
  const uid = userId || await getUserId();
  const client = getRedisClient();
  const data = await client.hget(journalKey(uid), String(entryId));
  return data ? JSON.parse(data) : null;
}

export async function saveJournalEntry(entry: any, userId?: string): Promise<void> {
  const uid = userId || await getUserId();
  const client = getRedisClient();
  const id = String(entry.id);
  const gameId = entryGameId(entry);
  // An entry moved to another game leaves its old copy behind unless removed
  const previous = await client.hget(entryGamesKey(uid), id);

  const tx = client.multi();
  tx.hset(journalKey(uid), id, JSON.stringify(entry));
  if (previous && previous !== gameId) tx.hdel(gameJournalKey(uid, previous), id);
  if (gameId) tx.hset(gameJournalKey(uid, gameId), id, JSON.stringify(withoutImages(entry)));
  tx.hset(entryGamesKey(uid), id, gameId);
  tx.hset(entryDatesKey(uid), id, String(entry.date ?? ''));
  await tx.exec();
}

/** An entry's AI review, as the analysis route writes it. */
export interface AiReview {
  content: string;
  timestamp: string;
  model: string;
  engineEval?: number;
  engineBestMove?: string;
}

/**
 * Record an entry's AI review. Only the review changes: it is set on the entry
 * as stored, so whatever the caller read (e.g. an image-free copy from
 * getGamesJournal) can't overwrite the rest. False if the entry no longer exists.
 */
export async function saveAiReview(
  { id, aiReview }: { id: number; aiReview: AiReview },
  userId?: string
): Promise<boolean> {
  const uid = userId || await getUserId();
  const stored = await getJournalEntry(id, uid);
  if (!stored) return false;
  await saveJournalEntry({ ...stored, aiReview }, uid);
  return true;
}

export async function deleteJournalEntry(entryId: number, userId?: string): Promise<void> {
  const uid = userId || await getUserId();
  const client = getRedisClient();
  const id = String(entryId);
  const previous = await client.hget(entryGamesKey(uid), id);

  const tx = client.multi();
  tx.hdel(journalKey(uid), id);
  if (previous) tx.hdel(gameJournalKey(uid, previous), id);
  tx.hdel(entryGamesKey(uid), id);
  tx.hdel(entryDatesKey(uid), id);
  await tx.exec();
}

export async function getJournal(userId?: string): Promise<any[]> {
  const uid = userId || await getUserId();
  const client = getRedisClient();
  const raw = await client.hgetall(journalKey(uid));
  return parseHashArray(raw);
}

/** Queue replacing every copy with copies of `entries`, given the games the old copies were filed under. */
function queueCopies(
  tx: ReturnType<Redis['multi']>,
  uid: string,
  entries: ReadonlyArray<{ id: unknown; gameId?: unknown }>,
  oldGameIds: Iterable<string>,
): void {
  tx.del(entryGamesKey(uid));
  for (const gameId of oldGameIds) tx.del(gameJournalKey(uid, gameId));
  for (const entry of entries) {
    const id = String(entry.id);
    const gameId = entryGameId(entry);
    tx.hset(entryGamesKey(uid), id, gameId);
    if (gameId) tx.hset(gameJournalKey(uid, gameId), id, JSON.stringify(withoutImages(entry)));
  }
}

const filedGames = async (client: Redis, uid: string) =>
  new Set((await client.hvals(entryGamesKey(uid))).filter(Boolean));

export async function saveJournal(entries: any[], userId?: string): Promise<void> {
  const uid = userId || await getUserId();
  const client = getRedisClient();
  const oldGameIds = await filedGames(client, uid);
  const tx = client.multi();
  tx.del(journalKey(uid));
  tx.del(entryDatesKey(uid));
  for (const entry of entries) {
    tx.hset(journalKey(uid), String(entry.id), JSON.stringify(entry));
    tx.hset(entryDatesKey(uid), String(entry.id), String(entry.date ?? ''));
  }
  queueCopies(tx, uid, entries, oldGameIds);
  await tx.exec();
}

/**
 * Make sure the copies are in step with the journal before they are read. They
 * are in step when every entry is filed (one count against another, two cheap
 * commands). If not -- the first time, before any copies existed, or after the
 * journal was changed some other way -- they are rebuilt from the whole journal,
 * but at most once an hour: nothing a reader does can make the blog read the
 * whole journal again and again. Readers in the meantime see the copies as they are.
 */
async function ensureJournalCopies(client: Redis, uid: string): Promise<void> {
  const [entries, filed] = await Promise.all([client.hlen(journalKey(uid)), client.hlen(entryGamesKey(uid))]);
  if (entries === filed) return;
  const claimed = await client.set(copiesRebuiltKey(uid), '1', 'EX', JOURNAL_COPIES_REBUILD_SECONDS, 'NX');
  if (!claimed) return;
  try {
    const [all, oldGameIds] = await Promise.all([getJournal(uid), filedGames(client, uid)]);
    const tx = client.multi();
    queueCopies(tx, uid, all, oldGameIds);
    await tx.exec();
  } catch (error) {
    // Let the next reader try again rather than leave the copies out of step for an hour
    await client.del(copiesRebuiltKey(uid));
    throw error;
  }
}

/**
 * The journal entries of these games, without their images: what the blog and
 * the AI analysis need, read without touching the rest of the journal. Save
 * changes to one with a function that keeps the stored images (saveAiReview).
 */
export async function getGamesJournal(gameIds: string[], userId?: string): Promise<Omit<JournalEntry, 'image'>[]> {
  if (gameIds.length === 0) return [];
  const uid = userId || await getUserId();
  const client = getRedisClient();
  await ensureJournalCopies(client, uid);
  const pipeline = client.pipeline();
  for (const gameId of gameIds) pipeline.hgetall(gameJournalKey(uid, gameId));
  const results = (await pipeline.exec()) ?? [];
  const entries: Omit<JournalEntry, 'image'>[] = [];
  for (const [error, raw] of results) {
    if (error) throw error;
    entries.push(...parseHashArray((raw ?? {}) as Record<string, string>));
  }
  return entries;
}

/** Every entry that belongs to a game, without its images: for lists that cover all games. */
export async function getAllGamesJournal(userId?: string): Promise<Omit<JournalEntry, 'image'>[]> {
  const uid = userId || await getUserId();
  const client = getRedisClient();
  await ensureJournalCopies(client, uid); // before asking which games have copies
  return getGamesJournal([...await filedGames(client, uid)], uid);
}

/** These entries in full, images included. Ones deleted meanwhile are left out. */
async function readEntries(client: Redis, uid: string, ids: string[]): Promise<any[]> {
  if (ids.length === 0) return [];
  const values = await client.hmget(journalKey(uid), ...ids);
  return values.filter((v): v is string => !!v).map(v => JSON.parse(v));
}

/** One game's entries in full, images included. */
export async function getGameJournal(gameId: string, userId?: string): Promise<any[]> {
  const uid = userId || await getUserId();
  const client = getRedisClient();
  await ensureJournalCopies(client, uid);
  return readEntries(client, uid, await client.hkeys(gameJournalKey(uid, gameId)));
}

/**
 * The entries dated from `startDate` to `endDate` (both included), in full.
 *
 * The journal says which entries there are; the dates only say which to read. So
 * an entry whose date isn't noted -- all of them, the first time -- is read to
 * find it out, and the date noted for next time, unless a save has just done so.
 */
export async function getJournalByDate(startDate: string, endDate: string, userId?: string): Promise<any[]> {
  const uid = userId || await getUserId();
  const client = getRedisClient();
  const [ids, dates] = await Promise.all([client.hkeys(journalKey(uid)), client.hgetall(entryDatesKey(uid))]);

  const undated = await readEntries(client, uid, ids.filter(id => dates[id] === undefined));
  if (undated.length > 0) {
    const pipeline = client.pipeline();
    for (const entry of undated) {
      dates[String(entry.id)] = String(entry.date ?? '');
      pipeline.hsetnx(entryDatesKey(uid), String(entry.id), dates[String(entry.id)]);
    }
    // Only costs the next reader time, so never this one their journal
    await pipeline.exec().catch(error => console.error('[JOURNAL] Could not note entry dates:', error));
  }

  const found = new Set(undated.map(entry => String(entry.id)));
  const wanted = filterEntriesByDate(ids.map(id => ({ id, date: dates[id] ?? '' })), startDate, endDate);
  const rest = await readEntries(client, uid, wanted.map(({ id }) => id).filter(id => !found.has(id)));
  // Going by the entry's own date in the end, whatever was noted
  return filterEntriesByDate([...undated, ...rest], startDate, endDate);
}

// ============================================================
// Analyses — Redis Hash: chess-diary:{uid}:analyses
//   field = gameId, value = JSON analysis object
// ============================================================

export async function getAnalysis(gameId: string, userId?: string): Promise<any | null> {
  const uid = userId || await getUserId();
  const client = getRedisClient();
  const data = await client.hget(`chess-diary:${uid}:analyses`, gameId);
  // Each move's grade and the accuracy are derived from what was measured, so they are
  // worked out here rather than trusted from storage: an analysis saved under an older
  // rule reads as the current one.
  return data ? withCurrentAccuracy(withCurrentGrading(JSON.parse(data))) : null;
}

export async function saveAnalysis(gameId: string, analysis: any, userId?: string): Promise<void> {
  const uid = userId || await getUserId();
  const client = getRedisClient();
  await client.hset(`chess-diary:${uid}:analyses`, gameId, JSON.stringify(analysis));
}

export async function deleteAnalysis(gameId: string, userId?: string): Promise<void> {
  const uid = userId || await getUserId();
  const client = getRedisClient();
  await client.hdel(`chess-diary:${uid}:analyses`, gameId);
}

// Raw, as stored: this feeds getDb, and so backups, which should hold what is saved.
// getAnalysis (one game) is the one that works the accuracy out.
export async function getAnalyses(userId?: string): Promise<Record<string, any>> {
  const uid = userId || await getUserId();
  const client = getRedisClient();
  const raw = await client.hgetall(`chess-diary:${uid}:analyses`);
  return parseHashRecord(raw);
}

export async function saveAnalyses(analyses: Record<string, any>, userId?: string): Promise<void> {
  const uid = userId || await getUserId();
  const client = getRedisClient();
  const key = `chess-diary:${uid}:analyses`;
  const pipeline = client.pipeline();
  pipeline.del(key);
  for (const [id, analysis] of Object.entries(analyses)) {
    pipeline.hset(key, id, JSON.stringify(analysis));
  }
  await pipeline.exec();
}

// ============================================================
// Settings — Redis Hash: chess-diary:{uid}:settings
//   field = setting key, value = string value
// ============================================================

export async function getSetting(key: string, userId?: string): Promise<string | null> {
  const uid = userId || await getUserId();
  const client = getRedisClient();
  return client.hget(`chess-diary:${uid}:settings`, key);
}

export async function saveSetting(key: string, value: string, userId?: string): Promise<void> {
  const uid = userId || await getUserId();
  const client = getRedisClient();
  await client.hset(`chess-diary:${uid}:settings`, key, value);
}

export async function getSettings(userId?: string): Promise<Record<string, string>> {
  const uid = userId || await getUserId();
  const client = getRedisClient();
  return client.hgetall(`chess-diary:${uid}:settings`);
}

export async function saveSettings(settings: Record<string, string>, userId?: string): Promise<void> {
  const uid = userId || await getUserId();
  const client = getRedisClient();
  const key = `chess-diary:${uid}:settings`;
  const pipeline = client.pipeline();
  pipeline.del(key);
  for (const [k, v] of Object.entries(settings)) {
    pipeline.hset(key, k, v);
  }
  await pipeline.exec();
}

// ============================================================
// Public blog index — Redis Hash: chess-diary:public:blog
//   field = gameId, value = owner userId
//
// Games are private by default. Clicking "Share" publishes a game's blog
// here, which is the only way an unauthenticated visitor can resolve its
// owner (and therefore read it). Keyed by gameId globally: if two users
// ever share the same chess.com game id, the most recent publisher wins —
// an acceptable edge case for this single-user app.
// ============================================================

const PUBLIC_BLOG_KEY = 'chess-diary:public:blog';

// ============================================================
// Private links to shared blogs (lib/blog-link.ts)
//   chess-diary:public:blog-links   hash: gameId → JSON { token, byId }
//   chess-diary:public:blog-tokens  hash: token → gameId
//
// A shared game's blog opens for readers at /blog/<token>, a random token, so one
// link (or the author's chess.com game ids, which are public) leads to no other.
// The link is made when a game is shared and removed when it is un-shared, so
// sharing again gives a fresh one. Games shared before links existed keep their
// old /blog/<gameId> links working (byId); a shared game without a link must be
// one of those -- the link is always made before a game joins the index -- and
// gets its link, marked byId, the first time one is needed.
// ============================================================

const BLOG_LINKS = 'chess-diary:public:blog-links';
const BLOG_TOKENS = 'chess-diary:public:blog-tokens';

export interface BlogLink {
  token: string;
  /** Shared before links existed: its old /blog/<gameId> link still opens it for readers. */
  byId: boolean;
}

/** 96 random bits as 16 characters of base64url, never all digits (see isBlogToken). */
function newBlogToken(): string {
  let token: string;
  do token = randomBytes(12).toString('base64url'); while (/^\d+$/.test(token));
  return token;
}

function parseBlogLink(raw: string | null): BlogLink | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw);
    return value && typeof value.token === 'string' ? { token: value.token, byId: value.byId === true } : null;
  } catch {
    return null;
  }
}

/** Make a game's link, unless one exists: two at once agree on one, as only one HSETNX wins. */
async function createBlogLink(client: Redis, gameId: string, byId: boolean): Promise<BlogLink> {
  const candidate: BlogLink = { token: newBlogToken(), byId };
  // The token first: if we stop between the two, a stray token opens nothing
  // (getBlogByToken checks it is the game's link), but a link always has its token
  await client.hset(BLOG_TOKENS, candidate.token, gameId);
  if (await client.hsetnx(BLOG_LINKS, gameId, JSON.stringify(candidate))) return candidate;
  await client.hdel(BLOG_TOKENS, candidate.token);
  const existing = parseBlogLink(await client.hget(BLOG_LINKS, gameId));
  if (!existing) throw new Error('Could not create a blog link');
  return existing;
}

/** Share a game's blog; returns its link. */
export async function publishBlog(gameId: string, userId?: string): Promise<BlogLink> {
  const uid = userId || await getUserId();
  const client = getRedisClient();
  // The link first, so a game in the index without one is always an old share.
  // Sharing a game that is shared already keeps its link (an old share's included).
  let link = parseBlogLink(await client.hget(BLOG_LINKS, gameId));
  if (!link) link = await createBlogLink(client, gameId, (await client.hexists(PUBLIC_BLOG_KEY, gameId)) === 1);
  await client.hset(PUBLIC_BLOG_KEY, gameId, uid);
  return link;
}

// Public read — no auth, by design.
export async function getBlogOwner(gameId: string): Promise<string | null> {
  const client = getRedisClient();
  return client.hget(PUBLIC_BLOG_KEY, gameId);
}

/**
 * A shared game's link, or null if the game isn't shared. A game shared before
 * links existed gets its link here, marked byId, the first time it is asked for.
 */
export async function getSharedBlogLink(gameId: string): Promise<BlogLink | null> {
  const client = getRedisClient();
  const [owner, raw] = await Promise.all([client.hget(PUBLIC_BLOG_KEY, gameId), client.hget(BLOG_LINKS, gameId)]);
  if (!owner) return null;
  return parseBlogLink(raw) ?? createBlogLink(client, gameId, true);
}

/** The shared game a link token opens, and its owner; null for any other token. Public read: the token is the permission. */
export async function getBlogByToken(token: string): Promise<{ gameId: string; ownerId: string } | null> {
  const client = getRedisClient();
  const gameId = await client.hget(BLOG_TOKENS, token);
  if (!gameId) return null;
  const [owner, raw] = await Promise.all([client.hget(PUBLIC_BLOG_KEY, gameId), client.hget(BLOG_LINKS, gameId)]);
  // Only the game's current link, and only while it is shared
  return owner && parseBlogLink(raw)?.token === token ? { gameId, ownerId: owner } : null;
}

export async function unpublishBlog(gameId: string, userId?: string): Promise<void> {
  const uid = userId || await getUserId();
  const client = getRedisClient();
  // Only the publisher may un-share their own game.
  const owner = await client.hget(PUBLIC_BLOG_KEY, gameId);
  if (owner !== uid) return;
  // Its link goes with it, in one step: a fresh link if it is shared again
  const link = parseBlogLink(await client.hget(BLOG_LINKS, gameId));
  const tx = client.multi().hdel(PUBLIC_BLOG_KEY, gameId).hdel(BLOG_LINKS, gameId);
  if (link) tx.hdel(BLOG_TOKENS, link.token);
  await tx.exec();
}

// Every published game and who owns it, for the public directory. Public
// read — no auth, by design: it lists only what its authors chose to share.
export async function listPublishedBlogs(): Promise<Array<{ gameId: string; ownerId: string }>> {
  const client = getRedisClient();
  const raw = await client.hgetall(PUBLIC_BLOG_KEY);
  return Object.entries(raw).map(([gameId, ownerId]) => ({ gameId, ownerId }));
}

// ============================================================
// Directory keys — the secret link to an author's directory of shared games
//   chess-diary:{uid}:directory-key    string: the author's current key
//   chess-diary:public:directory-keys  hash:   key → uid, to find whose directory a key opens
//
// Kept apart from the settings hash, which the Settings page rewrites as a whole.
// A key opens a directory only while it is still its author's current key, so a
// replaced key stops working even if its entry in the lookup somehow survives.
// ============================================================

const DIRECTORY_KEYS = 'chess-diary:public:directory-keys';
const directoryKeyOf = (uid: string) => `chess-diary:${uid}:directory-key`;

/** 128 random bits as 22 characters of base64url. */
function newDirectoryKey(): string {
  return randomBytes(16).toString('base64url');
}

/** Whose directory a key opens, or null. Public read, by design: the key is the permission. */
export async function getDirectoryOwner(key: string): Promise<string | null> {
  const client = getRedisClient();
  const uid = await client.hget(DIRECTORY_KEYS, key);
  if (!uid) return null;
  return (await client.get(directoryKeyOf(uid))) === key ? uid : null;
}

/** The author's key, made the first time it is asked for. */
export async function getOrCreateDirectoryKey(userId: string): Promise<string> {
  const client = getRedisClient();
  const own = directoryKeyOf(userId);
  let key = await client.get(own);
  if (!key) {
    // Two first visits at once must agree on one key: only one SET NX wins
    const candidate = newDirectoryKey();
    key = (await client.set(own, candidate, 'NX')) ? candidate : await client.get(own);
    if (!key) throw new Error('Could not create a directory key');
  }
  // Also mends a lookup lost to a partial restore
  await client.hset(DIRECTORY_KEYS, key, userId);
  return key;
}

/** Replace the author's key: the old link stops working at once. */
export async function rotateDirectoryKey(userId: string): Promise<string> {
  const client = getRedisClient();
  const own = directoryKeyOf(userId);
  const old = await client.get(own);
  const key = newDirectoryKey();
  const pipeline = client.pipeline();
  pipeline.set(own, key);
  pipeline.hset(DIRECTORY_KEYS, key, userId);
  if (old) pipeline.hdel(DIRECTORY_KEYS, old);
  await pipeline.exec();
  return key;
}

// ============================================================
// Blog visits — Redis List: chess-diary:{uid}:blog-visits, newest first
//   value = JSON visit (see lib/access-log.ts). Capped at BLOG_VISITS_KEPT,
//   so a flood of requests can't grow it without limit.
// ============================================================

const blogVisitsOf = (uid: string) => `chess-diary:${uid}:blog-visits`;

export async function recordBlogVisit(userId: string, visit: object): Promise<void> {
  const client = getRedisClient();
  const key = blogVisitsOf(userId);
  const pipeline = client.pipeline();
  pipeline.lpush(key, JSON.stringify(visit));
  pipeline.ltrim(key, 0, BLOG_VISITS_KEPT - 1);
  await pipeline.exec();
}

/** The most recent visits, newest first; a line that isn't JSON is skipped. */
export async function getBlogVisits(userId: string, limit = BLOG_VISITS_KEPT): Promise<unknown[]> {
  // LRANGE 0 -1 means "to the end", so asking for none must not reach Redis
  if (limit <= 0) return [];
  const client = getRedisClient();
  const lines = await client.lrange(blogVisitsOf(userId), 0, limit - 1);
  const visits: unknown[] = [];
  for (const line of lines) {
    try { visits.push(JSON.parse(line)); } catch { /* skip */ }
  }
  return visits;
}

// ============================================================
// Progress — per-game keys with TTL (unchanged from task 3)
// ============================================================

const PROGRESS_TTL = 600; // 10 minutes

export async function setGameProgress(gameId: string, current: number, total: number, userId?: string): Promise<void> {
  const uid = userId || await getUserId();
  const client = getRedisClient();
  const key = `chess-diary:${uid}:progress:${gameId}`;
  await client.setex(key, PROGRESS_TTL, JSON.stringify({ current, total }));
}

export async function getGameProgress(gameId: string, userId?: string): Promise<{ current: number; total: number } | null> {
  const uid = userId || await getUserId();
  const client = getRedisClient();
  const key = `chess-diary:${uid}:progress:${gameId}`;
  const data = await client.get(key);
  return data ? JSON.parse(data) : null;
}

export async function clearGameProgress(gameId: string, userId?: string): Promise<void> {
  const uid = userId || await getUserId();
  const client = getRedisClient();
  await client.del(`chess-diary:${uid}:progress:${gameId}`);
}

// Legacy bulk progress helpers (kept for getDb/saveDb compatibility)
export async function getProgress(userId?: string): Promise<Record<string, any>> {
  const uid = userId || await getUserId();
  const client = getRedisClient();
  const data = await client.get(`chess-diary:${uid}:progress`);
  return data ? JSON.parse(data) : {};
}

export async function saveProgress(progress: Record<string, any>, userId?: string): Promise<void> {
  const uid = userId || await getUserId();
  const client = getRedisClient();
  await client.set(`chess-diary:${uid}:progress`, JSON.stringify(progress));
}

// ============================================================
// getDb / saveDb — legacy full-database operations
// Used by backup/restore and debug routes.
// ============================================================

function getEmptyDb(): DatabaseData {
  return {
    games: {},
    journal_entries: [],
    move_analysis: [],
    settings: {}
  };
}

export async function getDb(userId?: string): Promise<DatabaseData> {
  const uid = userId || await getUserId();

  try {
    const [games, journalEntries, analyses, settings] = await Promise.all([
      getGames(uid),
      getJournal(uid),
      getAnalyses(uid),
      getSettings(uid),
    ]);

    return {
      games,
      journal_entries: journalEntries,
      move_analysis: [],
      settings,
      game_analyses: analyses,
    };
  } catch (error) {
    console.error('[REDIS] Error reading database:', error);
    return getEmptyDb();
  }
}

export async function saveDb(data: DatabaseData, userId?: string): Promise<void> {
  const uid = userId || await getUserId();

  try {
    await Promise.all([
      saveGames(data.games, uid),
      saveJournal(data.journal_entries, uid),
      saveAnalyses(data.game_analyses || {}, uid),
      saveSettings(data.settings, uid),
    ]);
    console.log('[REDIS] Saved database');
  } catch (error) {
    console.error('[REDIS] Error saving database:', error);
    throw new Error(`Failed to save database: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export default getDb;
