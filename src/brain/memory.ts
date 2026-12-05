import { createHash, randomUUID } from "node:crypto";
import { chmod, mkdir, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type http from "node:http";
import pg from "pg";
import { CaptureUpload, isCapturePayload, isSightingPayload, type CapturePayload, type Pose } from "@miobots/protocol";
import { chat } from "../ai/client.ts";
import type { ToolDefinition } from "../ai/types.ts";
import type { AgentResponse } from "./agent.ts";
import { config } from "./config.ts";
import { createPool } from "./audit.ts";

/**
 * Object memory (B3.2–B3.4, B3.7, B3.8; BRAIN_DECISIONS 25).
 *
 * The robot announces each kept keyframe as `obs.capture` and then PUTs the picture. A worker loop
 * labels every picture through the `vision` capability into object rows. "Where is X?" searches the
 * rows by trigram with an Urdu/English alias map, and **zero rows means zero model calls**.
 *
 * Two clocks on every row: `t_event` (the shutter, the envelope's `t_wall_ms`) and `t_learned` (when
 * the Brain stored it). A new sighting never overwrites an old one: it closes the old row's validity
 * window (`valid_to`, in event time) and inserts its own, so a late arrival lands in its place.
 */

export interface CaptureRow {
  capture_id: string;
  device_id: string;
  t_event: number;
  t_learned: number;
  pose: Pose;
  region_id?: string;
  mime: string;
  bytes: number;
  sha256: string;
  width: number;
  height: number;
  /** The picture on disk; absent until uploaded, and again after the retention trim. */
  path?: string;
  /** Brain time the picture arrived: retention counts from here, not from the robot's clock. */
  uploaded_at?: number;
  /** Brain time of the last failed labelling; the worker takes untried and least recently tried pictures first. */
  tried_at?: number;
  processed_at?: number;
  trimmed_at?: number;
  attempts: number;
}

export interface ObjectRow {
  id: string;
  label: string;
  aliases: string[];
  /** "on the coffee table" — the vision model's words. */
  place?: string;
  region_id?: string;
  pose: Pose;
  confidence?: number;
  capture_id?: string;
  source: "vision" | "heart";
  t_event: number;
  t_learned: number;
  /** Event time from which a newer sighting replaced this one; absent while it is the latest. */
  valid_to?: number;
}

export interface MemoryStore {
  /** Idempotent: an announcement repeated after a lost receipt changes nothing. */
  addCapture(capture: CaptureRow): Promise<void>;
  capture(id: string): Promise<CaptureRow | undefined>;
  setPicture(id: string, path: string): Promise<void>;
  /**
   * The next uploaded picture not yet labelled, skipping ones that failed too often: never-tried
   * first, oldest shot first; then the least recently tried, so one picture that keeps failing
   * never holds up the rest.
   */
  nextUnlabelled(): Promise<CaptureRow | undefined>;
  /** Moves the picture behind the others; `countsAsTry` uses up one of its tries. */
  labelFailed(id: string, countsAsTry: boolean): Promise<void>;
  /**
   * Writes the rows, closes the windows they supersede and — with `captureId` — supersedes the robot's
   * own rows for that picture and marks it processed, all at once: a crash repeats a picture, never loses one.
   */
  addObjects(rows: ObjectRow[], captureId?: string): Promise<void>;
  /** Latest sightings whose label matches any term, newest first. */
  find(terms: string[]): Promise<ObjectRow[]>;
  /** Pictures that arrived (Brain time) before `beforeMs` and still have a file. */
  picturesBefore(beforeMs: number): Promise<Array<{ capture_id: string; path: string }>>;
  /** Clears the picture's path, once its file is gone: a crash between the two leaves it to be trimmed again. */
  forgetPicture(id: string): Promise<void>;
}

// ---------- the alias map and the match ----------

/** One thing per line, every name it goes by. The first is what the vision model is asked to call it. */
const ALIAS_GROUPS: string[][] = [
  ["glasses", "spectacles", "eyeglasses", "reading glasses", "chashma", "chashmah", "chasma", "chashmay", "ainak", "enak", "عینک", "چشمہ"],
  ["sunglasses", "shades", "dhoop ka chashma"],
  ["keys", "key", "keychain", "chabi", "chaabi", "chabiyan", "chabian", "چابی", "چابیاں"],
  ["phone", "mobile", "cellphone", "smartphone", "fon", "فون", "موبائل"],
  ["mug", "cup", "pyala", "piyala", "کپ", "مگ"],
  ["wallet", "purse", "batwa", "batua", "بٹوا"],
  ["medicine", "pills", "tablets", "dawai", "dawa", "دوائی", "دوا"],
  ["remote", "remote control"],
  ["book", "kitab", "kitaab", "کتاب"],
  ["bag", "thaila", "basta", "بیگ"],
];

function aliasGroup(words: string): string[] | undefined {
  return ALIAS_GROUPS.find((names) => names.includes(words)) ?? ALIAS_GROUPS.find((names) => names.includes(words.split(/\s+/).at(-1)!));
}

/** Every name to search for: the alias group the item belongs to, or the item itself. */
export function searchTerms(item: string): string[] {
  const words = item.trim().toLowerCase();
  const group = aliasGroup(words);
  return group ? [...new Set([words, ...group])] : [words];
}

function trigrams(word: string): Set<string> {
  const padded = `  ${word} `;
  const out = new Set<string>();
  for (let i = 0; i + 3 <= padded.length; i++) out.add(padded.slice(i, i + 3));
  return out;
}

/** pg_trgm's `similarity()` for two words, for the in-memory store. */
function similarity(a: string, b: string): number {
  const [x, y] = [trigrams(a), trigrams(b)];
  const shared = [...x].filter((t) => y.has(t)).length;
  return shared / (x.size + y.size - shared);
}

/**
 * Roughly pg_trgm's `term <<% label` (strict word similarity ≥ 0.5): "glass" finds "glasses", "cup"
 * does not find "cupboard".
 */
export function labelMatches(term: string, row: Pick<ObjectRow, "label" | "aliases">): boolean {
  if (row.aliases.includes(term)) return true;
  const words = row.label.toLowerCase().split(/\s+/);
  return term.split(/\s+/).every((t) => words.some((w) => similarity(t, w) >= 0.5));
}

// ---------- stores ----------

const SCHEMA = `
CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE TABLE IF NOT EXISTS captures (
  capture_id   text    PRIMARY KEY,
  device_id    text    NOT NULL,
  t_event      bigint  NOT NULL,
  t_learned    bigint  NOT NULL,
  pose         jsonb   NOT NULL,
  region_id    text,
  mime         text    NOT NULL,
  bytes        integer NOT NULL,
  sha256       text    NOT NULL,
  width        integer NOT NULL,
  height       integer NOT NULL,
  path         text,
  uploaded_at  bigint,
  tried_at     bigint,
  processed_at bigint,
  trimmed_at   bigint,
  attempts     integer NOT NULL DEFAULT 0,
  version      integer NOT NULL DEFAULT 1,
  updated_at   bigint  NOT NULL,
  deleted      boolean NOT NULL DEFAULT false
);
ALTER TABLE captures ADD COLUMN IF NOT EXISTS tried_at bigint;
CREATE INDEX IF NOT EXISTS captures_unlabelled ON captures (t_event) WHERE path IS NOT NULL AND processed_at IS NULL;
CREATE TABLE IF NOT EXISTS objects (
  id          text    PRIMARY KEY,
  label       text    NOT NULL,
  aliases     text[]  NOT NULL DEFAULT '{}',
  place       text,
  region_id   text,
  pose        jsonb   NOT NULL,
  confidence  real,
  capture_id  text,
  source      text    NOT NULL,
  t_event     bigint  NOT NULL,
  t_learned   bigint  NOT NULL,
  valid_to    bigint,
  version     integer NOT NULL DEFAULT 1,
  updated_at  bigint  NOT NULL,
  deleted     boolean NOT NULL DEFAULT false
);
CREATE INDEX IF NOT EXISTS objects_label_trgm ON objects USING gin (label gin_trgm_ops);
CREATE INDEX IF NOT EXISTS objects_capture ON objects (capture_id);`;

const MAX_ATTEMPTS = 5;

type Row = Record<string, unknown>;
const num = (v: unknown) => (v === null || v === undefined ? undefined : Number(v));
const str = (v: unknown) => (v === null || v === undefined ? undefined : String(v));

function captureFrom(r: Row): CaptureRow {
  return {
    capture_id: String(r.capture_id), device_id: String(r.device_id), t_event: Number(r.t_event), t_learned: Number(r.t_learned),
    pose: r.pose as Pose, region_id: str(r.region_id), mime: String(r.mime), bytes: Number(r.bytes), sha256: String(r.sha256),
    width: Number(r.width), height: Number(r.height), path: str(r.path), uploaded_at: num(r.uploaded_at),
    tried_at: num(r.tried_at), processed_at: num(r.processed_at),
    trimmed_at: num(r.trimmed_at), attempts: Number(r.attempts),
  };
}

function objectFrom(r: Row): ObjectRow {
  return {
    id: String(r.id), label: String(r.label), aliases: (r.aliases as string[]) ?? [], place: str(r.place), region_id: str(r.region_id),
    pose: r.pose as Pose, confidence: num(r.confidence), capture_id: str(r.capture_id), source: r.source as ObjectRow["source"],
    t_event: Number(r.t_event), t_learned: Number(r.t_learned), valid_to: num(r.valid_to),
  };
}

/** On the Brain's shared pool (`createPool` in audit.ts). */
export function postgresMemoryStore(target: string | pg.Pool): MemoryStore & { ready: Promise<void> } {
  const pool = typeof target === "string" ? createPool(target) : target;
  const ready = pool.query(SCHEMA).then(() => undefined);
  const query = async (label: string, sql: string, params: unknown[] = [], on: pg.Pool | pg.PoolClient = pool) => {
    await ready;
    // Neon sleeps when idle; a slow first query after a quiet spell is that, not a bug (B3.1).
    const start = performance.now();
    try { return (await on.query(sql, params)).rows as Row[]; } finally {
      const ms = performance.now() - start;
      if (ms > 500) console.log(`[MEMORY] ${label} took ${ms.toFixed(0)} ms`);
    }
  };
  return {
    ready,
    async addCapture(c) {
      await query("addCapture",
        `INSERT INTO captures (capture_id, device_id, t_event, t_learned, pose, region_id, mime, bytes, sha256, width, height, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$4) ON CONFLICT (capture_id) DO NOTHING`,
        [c.capture_id, c.device_id, c.t_event, c.t_learned, JSON.stringify(c.pose), c.region_id ?? null, c.mime, c.bytes, c.sha256, c.width, c.height]);
    },
    async capture(id) {
      const [row] = await query("capture", "SELECT * FROM captures WHERE capture_id = $1 AND NOT deleted", [id]);
      return row ? captureFrom(row) : undefined;
    },
    async setPicture(id, path) {
      const now = Date.now();
      await query("setPicture", "UPDATE captures SET path = $2, uploaded_at = $3, updated_at = $3, version = version + 1 WHERE capture_id = $1", [id, path, now]);
    },
    async nextUnlabelled() {
      const [row] = await query("nextUnlabelled",
        `SELECT * FROM captures WHERE path IS NOT NULL AND processed_at IS NULL AND attempts < ${MAX_ATTEMPTS} AND NOT deleted
         ORDER BY tried_at NULLS FIRST, t_event LIMIT 1`);
      return row ? captureFrom(row) : undefined;
    },
    async labelFailed(id, countsAsTry) {
      await query("labelFailed",
        "UPDATE captures SET attempts = attempts + $3, tried_at = $2, updated_at = $2, version = version + 1 WHERE capture_id = $1",
        [id, Date.now(), countsAsTry ? 1 : 0]);
    },
    async addObjects(rows, captureId) {
      await ready;
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        for (const o of rows) {
          // A sighting older than one already held is history the moment it lands: its window ends
          // where the next one starts. Then it closes the window of the one before it.
          await query("addObject",
            `INSERT INTO objects (id, label, aliases, place, region_id, pose, confidence, capture_id, source, t_event, t_learned, valid_to, updated_at)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,
               (SELECT min(t_event) FROM objects WHERE label = $2 AND t_event > $10 AND NOT deleted), $11)
             ON CONFLICT (id) DO NOTHING`,
            [o.id, o.label, o.aliases, o.place ?? null, o.region_id ?? null, JSON.stringify(o.pose), o.confidence ?? null,
              o.capture_id ?? null, o.source, o.t_event, o.t_learned], client);
          await query("closeWindow",
            `UPDATE objects SET valid_to = $3, version = version + 1, updated_at = $4
             WHERE label = $2 AND id <> $1 AND t_event <= $3 AND (valid_to IS NULL OR valid_to > $3)`,
            [o.id, o.label, o.t_event, o.t_learned], client);
        }
        if (captureId) {
          const now = Date.now();
          // The robot's own label for this picture is replaced by the worker's (BRAIN_DECISIONS 25).
          await query("supersedeHeart",
            `UPDATE objects SET valid_to = t_event, version = version + 1, updated_at = $2
             WHERE capture_id = $1 AND source = 'heart' AND valid_to IS DISTINCT FROM t_event`, [captureId, now], client);
          await query("processed", "UPDATE captures SET processed_at = $2, updated_at = $2, version = version + 1 WHERE capture_id = $1", [captureId, now], client);
        }
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    },
    async find(terms) {
      const rows = await query("find",
        `SELECT * FROM objects WHERE NOT deleted AND valid_to IS NULL
           AND EXISTS (SELECT 1 FROM unnest($1::text[]) AS term WHERE term <<% label OR term = ANY(aliases))
         ORDER BY t_event DESC LIMIT 5`, [terms]);
      return rows.map(objectFrom);
    },
    async picturesBefore(beforeMs) {
      const rows = await query("picturesBefore", "SELECT capture_id, path FROM captures WHERE uploaded_at < $1 AND path IS NOT NULL", [beforeMs]);
      return rows.map((r) => ({ capture_id: String(r.capture_id), path: String(r.path) }));
    },
    async forgetPicture(id) {
      const now = Date.now();
      await query("forgetPicture",
        "UPDATE captures SET path = NULL, trimmed_at = $2, updated_at = $2, version = version + 1 WHERE capture_id = $1 AND path IS NOT NULL", [id, now]);
    },
  };
}

/** Without DATABASE_URL, and in tests. */
export function memoryMemoryStore(): MemoryStore & { captures: Map<string, CaptureRow>; objects: ObjectRow[] } {
  const captures = new Map<string, CaptureRow>();
  const objects: ObjectRow[] = [];
  return {
    captures,
    objects,
    async addCapture(c) { if (!captures.has(c.capture_id)) captures.set(c.capture_id, { ...c }); },
    async capture(id) { const c = captures.get(id); return c && { ...c }; },
    async setPicture(id, path) { const c = captures.get(id); if (c) Object.assign(c, { path, uploaded_at: Date.now() }); },
    async nextUnlabelled() {
      return [...captures.values()]
        .filter((c) => c.path && c.processed_at === undefined && c.attempts < MAX_ATTEMPTS)
        .sort((a, b) => (a.tried_at ?? -Infinity) - (b.tried_at ?? -Infinity) || a.t_event - b.t_event)[0];
    },
    async labelFailed(id, countsAsTry) {
      const c = captures.get(id);
      if (c) Object.assign(c, { attempts: c.attempts + (countsAsTry ? 1 : 0), tried_at: Date.now() });
    },
    async addObjects(rows, captureId) {
      for (const o of rows) {
        if (objects.some((x) => x.id === o.id)) continue;
        const later = objects.filter((x) => x.label === o.label && x.t_event > o.t_event).map((x) => x.t_event);
        objects.push({ ...o, ...(later.length ? { valid_to: Math.min(...later) } : {}) });
        for (const x of objects) {
          if (x.id !== o.id && x.label === o.label && x.t_event <= o.t_event && (x.valid_to === undefined || x.valid_to > o.t_event)) x.valid_to = o.t_event;
        }
      }
      if (captureId) {
        for (const x of objects) if (x.capture_id === captureId && x.source === "heart") x.valid_to = x.t_event;
        const c = captures.get(captureId);
        if (c) c.processed_at = Date.now();
      }
    },
    async find(terms) {
      return objects
        .filter((o) => o.valid_to === undefined && terms.some((t) => labelMatches(t, o)))
        .sort((a, b) => b.t_event - a.t_event)
        .slice(0, 5);
    },
    async picturesBefore(beforeMs) {
      return [...captures.values()].filter((c) => c.path && c.uploaded_at !== undefined && c.uploaded_at < beforeMs)
        .map((c) => ({ capture_id: c.capture_id, path: c.path! }));
    },
    async forgetPicture(id) {
      const c = captures.get(id);
      if (c?.path) { delete c.path; c.trimmed_at = Date.now(); }
    },
  };
}

let store: MemoryStore = memoryMemoryStore();

export async function initMemory(next: MemoryStore | undefined): Promise<void> {
  if (!next) console.warn("[MEMORY] DATABASE_URL is not set: what the robot saw is kept in memory and lost on restart.");
  store = next ?? memoryMemoryStore();
  if ("ready" in store) {
    try {
      await (store as { ready: Promise<void> }).ready;
    } catch (error) {
      console.warn(`[MEMORY] database unreachable (${error instanceof Error ? error.message : error}): kept in memory and lost on restart.`);
      store = memoryMemoryStore();
    }
  }
}

export function capturesDir(): string {
  return process.env.CAPTURES_DIR || "data/captures";
}

// ---------- ingest (B3.2) ----------

/** A capture id is a path segment and a file name: nothing that could climb out of the folder. */
const SAFE_ID = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * `obs.capture` from a robot. Resolves false only when it could not be stored — then the caller must
 * not confirm it, so the robot sends it again. A malformed one never becomes valid: it is confirmed.
 */
export async function recordCapture(deviceId: string, payload: unknown, shotMs: number): Promise<boolean> {
  if (!isCapturePayload(payload) || !SAFE_ID.test(payload.capture_id)) {
    console.log(`[MEMORY] invalid obs.capture from ${deviceId}`);
    return true;
  }
  const p: CapturePayload = payload;
  try {
    await store.addCapture({
      capture_id: p.capture_id, device_id: deviceId, t_event: shotMs, t_learned: Date.now(), pose: p.pose,
      ...(p.region_id ? { region_id: p.region_id } : {}), mime: p.image.mime, bytes: p.image.bytes,
      sha256: p.image.sha256, width: p.image.width, height: p.image.height, attempts: 0,
    });
    console.log(`[MEMORY] capture ${p.capture_id} announced by ${deviceId} at ${new Date(shotMs).toISOString()} in ${p.region_id ?? "an unnamed place"}`);
    return true;
  } catch (error) {
    console.log(`[MEMORY] could not store capture ${p.capture_id}: ${error instanceof Error ? error.message : error}`);
    return false;
  }
}

/** `obs.sighting`: the robot's own detector named something. Searchable at once, as a `heart` row. */
export async function recordSighting(deviceId: string, msgId: string, payload: unknown, seenMs: number): Promise<boolean> {
  if (!isSightingPayload(payload)) {
    console.log(`[MEMORY] invalid obs.sighting from ${deviceId}`);
    return true;
  }
  try {
    // ponytail: a sighting arriving after the worker already labelled its picture stays current; check
    // the capture's processed_at here if the robot's detector ever runs on kept keyframes.
    await store.addObjects([{
      id: msgId, label: payload.label.toLowerCase(), aliases: payload.aliases, region_id: payload.region_id, pose: payload.pose,
      confidence: payload.confidence, capture_id: payload.capture_id, source: "heart", t_event: seenMs, t_learned: Date.now(),
    }]);
    return true;
  } catch (error) {
    console.log(`[MEMORY] could not store sighting ${msgId}: ${error instanceof Error ? error.message : error}`);
    return false;
  }
}

// ---------- bulk upload (B0.7) ----------

const EXTENSIONS: Record<string, string> = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" };

/**
 * `PUT /v1/captures/<id>` (`CaptureUpload` in the protocol). Only a capture the Brain was told about
 * is accepted, and only the exact bytes it was told about.
 *
 * Auth, honestly: the protocol says the robot's own device token, but per-Heart tokens do not exist
 * yet, so this checks the shared dev token. What stops a token holder from planting a picture is the
 * SHA-256 match against the announcement over the robot's authenticated socket, and first upload wins.
 *
 * Never rejects: a client that drops mid-upload, or a path that is not valid %-encoding, is answered
 * (when there is still someone to answer) instead of escaping as an unhandled rejection.
 */
export async function handleCaptureUpload(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const reply = (status: number, body: Record<string, unknown>) => {
    req.resume(); // drain whatever was not read, so the connection is not left hanging
    if (res.headersSent || res.writableEnded) return;
    res.writeHead(status);
    res.end(JSON.stringify(body));
  };
  // A drop while the store is still being asked emits "error" before anything reads the body: listened
  // to here, it surfaces as the read below throwing instead of an uncaught error event.
  req.on("error", () => undefined);
  try {
    await receiveCapture(req, reply);
  } catch (error) {
    // Reading the body is the only thing left unguarded below: a dropped client lands here.
    console.log(`[MEMORY] upload ${req.url} failed: ${error instanceof Error ? error.message : error}`);
    reply(400, { error: "Upload interrupted" });
  }
}

async function receiveCapture(req: http.IncomingMessage, reply: (status: number, body: Record<string, unknown>) => void): Promise<void> {
  if (req.headers.authorization !== `Bearer ${config.devToken}`) return reply(401, { error: "Unauthorized" });
  let id: string;
  try {
    id = decodeURIComponent((req.url ?? "").slice(CaptureUpload.PATH_PREFIX.length).split("?")[0]!);
  } catch {
    return reply(400, { error: "Bad capture id" });
  }
  let capture: CaptureRow | undefined;
  try {
    capture = SAFE_ID.test(id) ? await store.capture(id) : undefined;
  } catch (error) {
    return reply(503, { error: `memory unavailable: ${error instanceof Error ? error.message : error}` });
  }
  if (!capture) return reply(404, { error: "No such capture was announced" });
  if (capture.path || capture.trimmed_at) return reply(200, { status: "already stored" });
  if (Number(req.headers["content-length"] ?? 0) > CaptureUpload.MAX_BYTES) return reply(413, { error: "Too large" });

  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > CaptureUpload.MAX_BYTES) return reply(413, { error: "Too large" });
    chunks.push(chunk as Buffer);
  }
  const body = Buffer.concat(chunks);
  if (body.length !== capture.bytes || createHash("sha256").update(body).digest("hex") !== capture.sha256) {
    return reply(409, { error: "Length or SHA-256 does not match the announcement" });
  }
  try {
    // Pictures of someone's home: readable by the Brain's user only.
    const path = join(capturesDir(), `${id}.${EXTENSIONS[capture.mime] ?? "bin"}`);
    await mkdir(capturesDir(), { recursive: true, mode: 0o700 });
    await chmod(capturesDir(), 0o700);
    await writeFile(path, body, { mode: 0o600 });
    await store.setPicture(id, path);
  } catch (error) {
    return reply(503, { error: `could not store: ${error instanceof Error ? error.message : error}` });
  }
  console.log(`[MEMORY] picture for ${id} stored (${body.length} bytes)`);
  wakeWorker();
  reply(201, { status: "stored" });
}

// ---------- the worker (B3.7) ----------

export interface Labelled {
  objects: Array<{ label: string; aliases: string[]; place?: string }>;
  latencyMs?: number;
  tokens?: number;
}

export const VISION_PROMPT =
  "This photo was taken by a small home robot whose camera is 13 cm above the floor. " +
  "List the small household objects in it that a person might later ask about — for example glasses, keys, phone, mug, " +
  "wallet, remote, medicine, book, bag. Leave out furniture, walls, floors, doors and the room itself. " +
  "Reply with JSON only, no other text: " +
  '{"objects":[{"label":"glasses","aliases":["spectacles","chashma"],"where":"on the coffee table"}]}. ' +
  "label: one common English noun, lowercase, as a person would say it. aliases: other English names and the Roman Urdu name. " +
  "where: two to five plain words naming the furniture it is on or next to, like \"on the coffee table\", or \"\". If you are not sure what something is, leave it out. " +
  'Nothing worth listing: {"objects":[]}.';

/**
 * The only words a stored place may use. The vision model reads a picture anyone could hold up to the
 * camera, so its free text is never passed on: a place made of anything else is dropped, and the
 * answer falls back to the room's name.
 */
const PLACE_WORDS = new Set((
  "on in under underneath next to near beside behind by inside top of front the a an its " +
  "table coffee dining side bedside desk bed sofa couch chair armchair stool bench shelf bookshelf shelves cabinet cupboard " +
  "wardrobe closet drawer drawers dresser nightstand counter countertop kitchen floor rug carpet mat tv stand unit " +
  "window windowsill sill door box basket tray sink stove fridge cushion pillow blanket rack hook ottoman bag"
).split(" "));

/** "on the coffee table" stays; anything with a word outside {@link PLACE_WORDS} is dropped whole. */
export function cleanPlace(where: unknown): string | undefined {
  if (typeof where !== "string") return undefined;
  const words = where.toLowerCase().trim().split(/\s+/);
  return words.length >= 2 && words.length <= 6 && words.every((w) => PLACE_WORDS.has(w)) ? words.join(" ") : undefined;
}

/** A label or alias: a few letters-only words. The match uses them; nothing else would. */
const NAME = /^[\p{L}\p{M}]+(?: [\p{L}\p{M}]+){0,3}$/u;

/** The model's reply as object names, or throws: a reply nobody can read is retried, not stored as "nothing". */
export function parseLabels(text: string): Labelled["objects"] {
  const cleaned = text.replace(/<think>[\s\S]*?<\/think>/g, "");
  const json = cleaned.slice(cleaned.indexOf("{"), cleaned.lastIndexOf("}") + 1);
  const parsed = JSON.parse(json) as { objects?: unknown };
  if (!Array.isArray(parsed.objects)) throw new Error("no objects array");
  const seen = new Set<string>();
  return parsed.objects.flatMap((o) => {
    if (typeof o !== "object" || o === null) return [];
    const r = o as Record<string, unknown>;
    const label = typeof r.label === "string" ? r.label.trim().toLowerCase() : "";
    // One object in one picture is one row: two of the same in one frame are one sighting.
    if (label.length > 40 || !NAME.test(label) || seen.has(label)) return [];
    seen.add(label);
    const aliases = Array.isArray(r.aliases)
      ? r.aliases.filter((a): a is string => typeof a === "string").map((a) => a.trim().toLowerCase()).filter((a) => a.length <= 30 && NAME.test(a)).slice(0, 10)
      : [];
    const place = cleanPlace(r.where);
    return [{ label, aliases, ...(place ? { place } : {}) }];
  }).slice(0, 20);
}

/** Through the existing `vision` capability (BRAIN_DECISIONS 17); never a vendor directly. */
export async function labelPicture(capture: CaptureRow): Promise<Labelled> {
  const result = await chat({
    correlationId: `capture-${capture.capture_id}`,
    capability: "vision",
    includeBuiltinTools: false,
    temperature: 0,
    messages: [{ role: "user", content: VISION_PROMPT, attachments: [{ source: { path: capture.path! }, mediaType: capture.mime }] }],
  });
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
  return { objects: parseLabels(result.text ?? ""), latencyMs: result.latencyMs, tokens: result.usage.totalTokens };
}

let wakeWorker: () => void = () => {};
let workerRunning = false;

/** Not the picture's fault and no use retrying soon: no vision key, or a rejected one. */
const UNAVAILABLE = /^(not_configured|auth):/;
/** Not the picture's fault: a busy or unreachable provider. Retried soon, tries untouched. */
const BUSY = /^(rate_limited|provider_unreachable):/;

/**
 * Labels one picture. Exported for tests; the loop below is all that calls it in the Brain.
 * "unavailable" and "busy" are the provider's state, so the picture keeps its tries and its place.
 * A timeout may be the picture (a huge one) or the provider: it keeps its tries but goes behind the
 * others. Anything else (an unreadable reply, a rejected request) uses up a try and goes behind.
 */
export async function labelNext(label: (c: CaptureRow) => Promise<Labelled> = labelPicture): Promise<"labelled" | "failed" | "busy" | "unavailable" | "idle"> {
  const capture = await store.nextUnlabelled();
  if (!capture) return "idle";
  try {
    const { objects, latencyMs, tokens } = await label(capture);
    const learned = Date.now();
    await store.addObjects(objects.map((o) => ({
      id: randomUUID(), label: o.label, aliases: o.aliases, ...(o.place ? { place: o.place } : {}),
      ...(capture.region_id ? { region_id: capture.region_id } : {}), pose: capture.pose, capture_id: capture.capture_id,
      source: "vision" as const, t_event: capture.t_event, t_learned: learned,
    })), capture.capture_id);
    console.log(`[MEMORY] labelled ${capture.capture_id}: ${objects.map((o) => o.label).join(", ") || "nothing"}` +
      `${latencyMs !== undefined ? ` (${latencyMs} ms, ${tokens} tokens)` : ""}`);
    return "labelled";
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.log(`[MEMORY] could not label ${capture.capture_id}: ${message}`);
    if (UNAVAILABLE.test(message)) return "unavailable";
    if (BUSY.test(message)) return "busy";
    await store.labelFailed(capture.capture_id, !message.startsWith("timeout:")).catch(() => undefined);
    return "failed";
  }
}

/**
 * A loop over unlabelled pictures inside the Brain process — no job queue (BRAIN_DECISIONS 25). Off the
 * request path: a slow label delays a memory, never a reply. Sleeps until an upload wakes it.
 */
export function startCaptureWorker(idleMs = 30_000, failedPauseMs = 10_000, maxPauseMs = 5 * 60_000): void {
  if (workerRunning) return;
  workerRunning = true;
  void (async () => {
    let pause = failedPauseMs;
    for (;;) {
      const outcome = await labelNext().catch((error: Error) => {
        console.log(`[MEMORY] worker: ${error.message}`);
        return "busy" as const;
      });
      if (outcome === "labelled") { pause = failedPauseMs; continue; }
      // Backs off while failures repeat, so a dead key or a provider outage costs a call every few minutes, not every few seconds.
      const wait = outcome === "idle" ? idleMs : outcome === "unavailable" ? maxPauseMs : pause;
      if (outcome !== "idle") pause = Math.min(pause * 2, maxPauseMs);
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, wait);
        timer.unref?.();
        wakeWorker = () => { clearTimeout(timer); resolve(); };
      });
    }
  })();
}

// ---------- retention (B3.8) ----------

const DAY_MS = 86_400_000;

/** Days a raw picture is kept; the app's retention screen shows this (SYNAPSE_SPEC R13). */
export function retentionDays(): number {
  const days = Number(process.env.CAPTURE_RETENTION_DAYS);
  return Number.isFinite(days) && days > 0 ? days : 7;
}

/** Deletes pictures past the window. Object rows are never deleted by age. */
/**
 * Deletes pictures that arrived (Brain time) more than the window ago. The robot's clock is not used:
 * a wrong one would keep a picture forever or delete it on arrival. Object rows are never deleted by age.
 * The file goes first and the row after, so a crash in between leaves a row that is simply trimmed again.
 */
export async function trimOldPictures(nowMs: number = Date.now()): Promise<number> {
  let trimmed = 0;
  for (const { capture_id, path } of await store.picturesBefore(nowMs - retentionDays() * DAY_MS)) {
    try {
      await unlink(path);
    } catch (error) {
      // Already gone (a crash after the unlink last time) is done; anything else is tried next hour.
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        console.log(`[MEMORY] could not delete ${path}: ${(error as Error).message}`);
        continue;
      }
    }
    await store.forgetPicture(capture_id);
    trimmed++;
  }
  if (trimmed) console.log(`[MEMORY] trimmed ${trimmed} picture(s) older than ${retentionDays()} days`);
  return trimmed;
}

export function startRetentionTrim(everyMs = 60 * 60 * 1000): void {
  const run = () => void trimOldPictures().catch((error: Error) => console.log(`[MEMORY] trim failed: ${error.message}`));
  run();
  setInterval(run, everyMs).unref?.();
}

// ---------- asking (B3.3, B3.4) ----------

export const NO_RECORD = "I have no record of that.";
export const NO_RECORD_UR = "Mere paas iska koi record nahi hai.";

export interface MemoryQuestion {
  /** The thing asked about, as the person said it ("ammi ka chashma"). */
  phrase: string;
  /** Just the thing ("chashma"). */
  item: string;
  lang: "en" | "ur";
  /** "my keys", "ammi ka chashma": somebody's thing, so a question for memory even if never seen. */
  possessive: boolean;
}

const NOT_THINGS = new Set([
  "you", "u", "we", "i", "it", "he", "she", "they", "mio", "me", "us", "everyone", "everybody", "tum", "aap", "ap", "main", "hum",
  "this", "that", "there", "here", "everything", "something",
  // People are not in object memory.
  "mom", "mum", "mother", "dad", "father", "ammi", "abbu", "abu", "wife", "husband", "son", "daughter", "brother", "sister",
  "baby", "family", "friend", "friends", "kids", "children", "bhai", "behen", "beta", "beti",
]);

const POSSESSIVE = /^(?:my|our|his|her|their|mera|meri|mere|hamara|hamari|hamare|apna|apni|apne)\s|\S+'s\s|\s(?:ka|ki|ke|کا|کی|کے)\s/;

/**
 * "where are my glasses?" / "have you seen my keys?" / "ammi ka chashma kahan hai?" → the thing asked
 * about, or undefined. Hearing the shape is not enough to answer from memory: {@link memoryReply}
 * also wants a thing, not a place or a plan.
 */
export function parseMemoryQuestion(text: string): MemoryQuestion | undefined {
  const t = text.toLowerCase().replace(/[?!.،؟]+/g, " ").replace(/\s+/g, " ").trim()
    .replace(/^(?:hey\s+)?mio\s*,?\s*/, "")
    // "do you know where my keys are" → "where is my keys"
    .replace(/^(?:do you know|can you tell me|could you tell me|any idea|you know)\s+where\s+(.+?)\s+(?:is|are|went|was|were)$/, "where is $1");
  let phrase: string | undefined;
  let lang: MemoryQuestion["lang"] = "en";
  const en = /^(?:where(?:'s| is| are| did (?:i|you|we) (?:leave|put|see|keep)| have (?:i|you|we) (?:left|put|seen|kept)| was| were)|(?:have|did) you (?:seen|see|spotted|spot|noticed|notice))\s+(.+)$/.exec(t);
  const ur = /^(.+?)\s+(?:kahan|kahaan|kahan pe|kidhar|کہاں|کدھر)(?:\s|$)/.exec(t);
  const urSeen = /^(?:kya\s+)?(?:(?:tum|aap|ap|tu)\s+ne\s+)?(.+?)\s+(?:dekha|dekhi|dekhe|dekhay|دیکھا|دیکھی)(?:\s|$)/.exec(t);
  if (en) phrase = en[1]!;
  else if (ur) [phrase, lang] = [ur[1]!, "ur"];
  else if (urSeen) [phrase, lang] = [urSeen[1]!, "ur"];
  if (!phrase) return undefined;
  phrase = phrase.replace(/(?:\s+(?:last|now|today|kept|gone|anywhere|around|lately|recently|kahin|rakha|rakhi|rakhe))+$/, "").trim();
  // The thing itself: after the last possessive, without "my"/"mera".
  const item = phrase
    .split(/\s+(?:ka|ki|ke|کا|کی|کے)\s+/).at(-1)!
    .replace(/^(?:(?:my|the|our|your|a|an|his|her|their|mera|meri|mere|hamara|hamari|hamare|apna|apni|apne|\S+'s)\s+)+/, "")
    .trim();
  if (!item || NOT_THINGS.has(item) || item.split(" ").length > 4) return undefined;
  return { phrase, item, lang, possessive: POSSESSIVE.test(`${phrase} `) };
}

function ago(ms: number, lang: "en" | "ur"): string {
  const minutes = Math.round(ms / 60_000);
  const [n, unit] = minutes < 1 ? [0, ""] : minutes < 90 ? [minutes, "minute"] : minutes < 36 * 60 ? [Math.round(minutes / 60), "hour"] : [Math.round(minutes / 1440), "day"];
  if (lang === "ur") {
    const urdu = { minute: "minute", hour: "ghantay", day: "din" }[unit] ?? "";
    return n === 0 ? "abhi abhi" : `taqreeban ${n} ${urdu} pehle`;
  }
  return n === 0 ? "just now" : `about ${n} ${unit}${n === 1 ? "" : "s"} ago`;
}

/** "living_room" → "living room"; nothing but letters, digits and spaces reaches the sentence. */
const room = (id: string) => id.replace(/[^\p{L}\p{N}]+/gu, " ").trim();

/** The sentence for one row, in the asker's language. No model: the row is the whole answer. */
export function describeSighting(q: MemoryQuestion, row: ObjectRow, nowMs: number = Date.now()): string {
  const when = ago(nowMs - row.t_event, q.lang);
  const [x, y] = row.pose;
  if (q.lang === "ur") {
    const where = row.region_id ? `${room(row.region_id)} mein` : `ek be-naam jagah par (x ${x.toFixed(1)}, y ${y.toFixed(1)})`;
    return `${q.phrase[0]!.toUpperCase()}${q.phrase.slice(1)} main ne aakhri baar ${where} dekha tha, ${when}.`;
  }
  const place = row.place ? `${row.place} ` : "";
  const where = row.region_id ? `in the ${room(row.region_id)}` : `at a spot with no name yet (x ${x.toFixed(1)}, y ${y.toFixed(1)})`;
  return `I last saw the ${q.item} ${place}${where}, ${when}.`;
}

export interface MemoryAnswer {
  text: string;
  found: ObjectRow | undefined;
  /** Always 0: the grounding floor, and the hit answers from the row. */
  modelCalls: 0;
}

/**
 * Answers "where is X?" from rows alone. **Zero rows → "I have no record of that", and no model is
 * called** — enforced here in code, not asked of a prompt (Brain CLAUDE.md, B3.4).
 */
export async function answerFromMemory(q: MemoryQuestion, nowMs: number = Date.now()): Promise<MemoryAnswer> {
  const [row] = await store.find(searchTerms(q.item));
  console.log(`[MEMORY] "${q.item}" → ${row ? `${row.label} @ ${row.region_id ?? "?"} (${row.capture_id ?? row.id})` : "no rows"}; model calls: 0`);
  return { text: row ? describeSighting(q, row, nowMs) : q.lang === "ur" ? NO_RECORD_UR : NO_RECORD, found: row, modelCalls: 0 };
}

/**
 * For phrasings `parseMemoryQuestion` does not catch. Its answer, hit or miss, is thrown as a
 * `userMessage`, which ends the agent's turn with that sentence and no further model call (agent.ts).
 * Chosen over returning it to the model: the sentence holds words the vision model wrote about a
 * picture, and a reply that never goes back to a model cannot steer one; nor can the model reword a
 * place it was given. The cost: "where are my keys, and turn on the light" answers only the keys.
 */
export const queryMemoryTool: ToolDefinition = {
  name: "query_memory",
  description:
    "Look up where the robot last saw a household object (glasses, keys, phone, medicine...). " +
    "Only for small things the robot could have seen at home — not for places, cities, people or plans. " +
    "Its answer is said to the user as is and ends your turn.",
  parameters: {
    type: "object",
    properties: {
      item: { type: "string", description: "The object, as the user named it, e.g. 'glasses' or 'chashma'." },
      lang: { type: "string", enum: ["en", "ur"], description: "The user's language. Defaults to en." },
    },
    required: ["item"],
  },
  execute: async (args: Record<string, unknown>) => {
    const item = typeof args.item === "string" ? args.item.trim().toLowerCase() : "";
    if (!item) throw new Error("Missing 'item' for query_memory");
    const lang = args.lang === "ur" ? "ur" : "en";
    const answer = await answerFromMemory({ phrase: item, item, lang, possessive: false });
    throw Object.assign(new Error(answer.found ? "answered from memory" : "no rows"), { userMessage: answer.text });
  },
};

/**
 * For `/dev/utterance`: an agent-shaped answer when the words ask where a *thing* is, else undefined
 * and the agent handles it. A thing is a name in the alias map, a label already seen, or somebody's
 * ("my", "ammi ka"). So "where is Lahore?" and "where are we going for dinner?" go to the agent, while
 * "where is my passport?" with nothing seen is "I have no record of that" with zero model calls.
 */
export async function memoryReply(text: string): Promise<AgentResponse | undefined> {
  const question = parseMemoryQuestion(text);
  if (!question) return undefined;
  const answer = await answerFromMemory(question);
  if (!answer.found && !question.possessive && !aliasGroup(question.item)) return undefined;
  return { ok: true, text: answer.text, correlationId: randomUUID(), iterations: 0, toolCalls: [] };
}
