import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type pg from "pg";

/**
 * Small Brain state that must survive a restart: the paired laptops, the push tokens, the
 * approval inbox and the alerts (BRAIN_DECISIONS 30). Each is one JSON document.
 *
 * Without a database each document is a file, as before. With one (`initState(pool)`), documents
 * live in `brain_state`, are read once at start into memory, and every save writes through. A file
 * left from before is imported the first time, so nothing is lost by switching.
 */

const FILES: Record<string, () => string> = {
  paired_ganglions: () => process.env.PAIRED_GANGLIONS_FILE ?? "data/paired-ganglions.json",
  push_tokens: () => process.env.PUSH_TOKENS_FILE ?? "data/push-tokens.json",
  approval_inbox: () => process.env.APPROVAL_INBOX_FILE ?? "data/approval-inbox.json",
  alerts: () => process.env.ALERTS_FILE ?? "data/alerts.json",
};
export type StateKey = keyof typeof FILES;

let db: pg.Pool | undefined;
const cache = new Map<string, unknown>();
let writes: Promise<unknown> = Promise.resolve();

function readFile(key: StateKey): unknown {
  try {
    return JSON.parse(readFileSync(FILES[key]!(), "utf8"));
  } catch {
    return undefined;
  }
}

function writeFile(key: StateKey, value: unknown): void {
  const path = FILES[key]!();
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(`${path}.tmp`, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  renameSync(`${path}.tmp`, path);
}

export function loadState<T>(key: StateKey): T | undefined {
  return (db ? cache.get(key) : readFile(key)) as T | undefined;
}

export function saveState(key: StateKey, value: unknown): void {
  if (!db) return writeFile(key, value);
  cache.set(key, value);
  const pool = db;
  // ponytail: writes are queued in order and a failure is only logged; the memory copy stays right
  // until the next restart. Make saves awaitable if a lost write ever matters.
  writes = writes.then(() => pool.query(
    "INSERT INTO brain_state (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value",
    [key, JSON.stringify(value)],
  )).catch((error: Error) => console.warn(`[STATE] could not save ${key}: ${error.message}`));
}

/**
 * Like `saveState`, but resolves only once the value is durable and throws if it is not. On a failed
 * write the memory copy is put back, unless another save has replaced it since.
 */
export async function saveStateNow(key: StateKey, value: unknown): Promise<void> {
  if (!db) return writeFile(key, value); // atomic rename: a failure leaves the old file
  const previous = cache.get(key);
  cache.set(key, value);
  const pool = db;
  const write = writes.then(() => pool.query(
    "INSERT INTO brain_state (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value",
    [key, JSON.stringify(value)],
  ));
  writes = write.catch((error: Error) => console.warn(`[STATE] could not save ${key}: ${error.message}`));
  try {
    await write;
  } catch (error) {
    if (cache.get(key) === value) cache.set(key, previous);
    throw error;
  }
}

/** Waits for queued writes; for tests and shutdown. */
export function flushState(): Promise<unknown> {
  return writes;
}

/**
 * Moves state into Postgres. Call once at start, before devices connect. If the database can't be
 * reached, state stays in files and Brain still starts; laptop tools refuse anyway, because the
 * audit log can't be written either.
 */
export async function initState(pool: pg.Pool | undefined): Promise<void> {
  db = undefined;
  cache.clear();
  if (!pool) return;
  let rows: { key: string; value: unknown }[];
  try {
    await pool.query("CREATE TABLE IF NOT EXISTS brain_state (key text PRIMARY KEY, value jsonb NOT NULL)");
    rows = (await pool.query<{ key: string; value: unknown }>("SELECT key, value FROM brain_state")).rows;
  } catch (error) {
    console.warn(`[STATE] database unreachable, keeping state in files: ${error instanceof Error ? error.message : String(error)}`);
    return;
  }
  for (const row of rows) cache.set(row.key, row.value);
  db = pool;
  for (const key of Object.keys(FILES) as StateKey[]) {
    if (cache.has(key)) continue;
    const fromFile = readFile(key);
    if (fromFile !== undefined) {
      saveState(key, fromFile);
      console.log(`[STATE] imported ${key} from ${FILES[key]!()}`);
    }
  }
  await flushState();
}
