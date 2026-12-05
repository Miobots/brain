import pg from "pg";
import { randomUUID } from "node:crypto";
import {
  DeviceRole, Topics, WEEKDAYS, isReminder, isReminderDeletePayload, isReminderListPayload, isReminderSnoozePayload,
  isSchedFiredPayload, type AckPayload, type ReminderRule, type ReminderView, type ScheduleOccurrence, type SchedWindowPayload,
} from "@miobots/protocol";
import type { ToolDefinition } from "../ai/types.ts";
import { sendCommand } from "./hub.ts";
import { devices, deviceRoles } from "./devices.ts";
import { createPool } from "./audit.ts";

/**
 * Reminders (B4.1–B4.3). The Brain owns the rule; the robot only ever sees moments.
 *
 * A rule is expanded here into the concrete occurrences of the next 72 h and pushed down as one
 * `sched.window` that replaces whatever the robot held (ENVELOPE §5). The robot fires them on its
 * own clock — with or without us — and reports `sched.fired`, which is recorded once per
 * occurrence. "Heart owns the past, Brain owns the future": cancelling a reminder hides its future
 * occurrences and never touches a firing that already happened.
 */

export type Rule =
  | { kind: "once"; at_ms: number }
  | { kind: "daily" | "weekdays"; time: string }
  | { kind: "weekly"; time: string; days: number[] }; // days: 0 = Sunday … 6 = Saturday

export interface Reminder {
  id: string;
  text: string;
  rule: Rule;
  tz: string;
  deleted: boolean;
  version: number;
  updated_ms: number;
  /** One-off extra occurrences from `reminder.snooze`, as due instants. Expanded like the rule's own. */
  snoozes?: number[];
}

export interface Firing {
  occurrence_id: string;
  reminder_id: string;
  fired_ms: number;
  /** The reminder's text when it fired, so the firing reads right after an edit or delete. */
  text?: string;
}

export interface ReminderStore {
  all(): Promise<Reminder[]>;
  save(reminder: Reminder): Promise<void>;
  /** True if this occurrence had not been recorded before: a repeated report changes nothing. */
  recordFiring(firing: Firing): Promise<boolean>;
  firings(): Promise<Firing[]>;
  /** The newest `limit` firings, newest first: what the app is shown, without reading the whole history. */
  recentFirings(limit: number): Promise<Firing[]>;
}

export const WINDOW_MS = 72 * 60 * 60 * 1000;
/** The window rolls forward: re-sent hourly, so the robot always holds at least 71 h ahead. */
const REFRESH_MS = 60 * 60 * 1000;
export const HOUSEHOLD_TZ = process.env.HOUSEHOLD_TZ || "Asia/Karachi";

// ---------- time ----------

/** Milliseconds the zone is ahead of UTC at instant `ms`. */
function zoneOffsetMs(ms: number, tz: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit",
  }).formatToParts(new Date(ms));
  const n = (t: string) => Number(parts.find((p) => p.type === t)!.value);
  return Date.UTC(n("year"), n("month") - 1, n("day"), n("hour"), n("minute"), n("second")) - Math.floor(ms / 1000) * 1000;
}

/** The instant a wall-clock time happens in `tz`. Checked twice so a DST change between guesses is honoured. */
export function zonedToUtc(y: number, m: number, d: number, hh: number, mm: number, tz: string): number {
  const wall = Date.UTC(y, m - 1, d, hh, mm);
  let utc = wall - zoneOffsetMs(wall, tz);
  utc = wall - zoneOffsetMs(utc, tz);
  return utc;
}

/** The calendar date in `tz` at instant `ms`. */
export function zonedDate(ms: number, tz: string): { y: number; m: number; d: number } {
  const local = new Date(ms + zoneOffsetMs(ms, tz));
  return { y: local.getUTCFullYear(), m: local.getUTCMonth() + 1, d: local.getUTCDate() };
}

function parseTime(time: string): [number, number] {
  const match = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(time.trim());
  if (!match) throw new Error(`time must be HH:MM (24 h), got "${time}"`);
  return [Number(match[1]), Number(match[2])];
}

/** "Wed 2026-11-25 14:05" in the household's zone — for the agent's situation block. */
export function localTimeLine(nowMs: number = Date.now(), tz: string = HOUSEHOLD_TZ): string {
  const text = new Intl.DateTimeFormat("en-GB", {
    timeZone: tz, weekday: "short", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).format(new Date(nowMs));
  return `Local time: ${text} (${tz})`;
}

// ---------- expansion (B4.1) ----------

export function occurrenceId(reminderId: string, dueMs: number): string {
  return `${reminderId}@${dueMs}`;
}

/** Every occurrence of one reminder due in [fromMs, toMs), oldest first. */
export function expand(reminder: Reminder, fromMs: number, toMs: number): ScheduleOccurrence[] {
  if (reminder.deleted) return [];
  const due: number[] = [];
  const { rule, tz } = reminder;
  if (rule.kind === "once") {
    due.push(rule.at_ms);
  } else {
    const [hh, mm] = parseTime(rule.time);
    // Walk calendar dates in the household's zone, from the day before `from` to the day after `to`.
    // Dates, not 24 h steps: a 23-hour spring-forward day would otherwise be stepped over.
    const start = zonedDate(fromMs - 86_400_000, tz);
    const days = Math.ceil((toMs - fromMs) / 86_400_000) + 3;
    for (let i = 0; i < days; i++) {
      const date = new Date(Date.UTC(start.y, start.m - 1, start.d + i));
      const [y, m, d, weekday] = [date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate(), date.getUTCDay()];
      if (rule.kind === "weekdays" && (weekday === 0 || weekday === 6)) continue;
      if (rule.kind === "weekly" && !rule.days.includes(weekday)) continue;
      due.push(zonedToUtc(y, m, d, hh, mm, tz));
    }
  }
  due.push(...(reminder.snoozes ?? []));
  return [...new Set(due)]
    .filter((ms) => ms >= fromMs && ms < toMs)
    .sort((a, b) => a - b)
    .map((ms) => ({ occurrence_id: occurrenceId(reminder.id, ms), reminder_id: reminder.id, text: reminder.text, due_time_ms: ms }));
}

// ---------- stores ----------

const SCHEMA = `
CREATE TABLE IF NOT EXISTS reminders (
  id          text    PRIMARY KEY,
  text        text    NOT NULL,
  rule        jsonb   NOT NULL,
  tz          text    NOT NULL,
  version     integer NOT NULL DEFAULT 1,
  updated_at  bigint  NOT NULL,
  deleted     boolean NOT NULL DEFAULT false
);
CREATE TABLE IF NOT EXISTS reminder_firings (
  occurrence_id text   PRIMARY KEY,
  reminder_id   text   NOT NULL,
  fired_at      bigint NOT NULL,
  learned_at    bigint NOT NULL
);
ALTER TABLE reminders ADD COLUMN IF NOT EXISTS snoozes jsonb NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE reminder_firings ADD COLUMN IF NOT EXISTS text text;`;

/** On the Brain's shared pool (`createPool` in audit.ts); a connection string gets a pool of its own. */
export function postgresReminderStore(target: string | pg.Pool): ReminderStore & { ready: Promise<void> } {
  const pool = typeof target === "string" ? createPool(target) : target;
  const ready = pool.query(SCHEMA).then(() => undefined);
  const timed = async <T>(label: string, run: () => Promise<T>): Promise<T> => {
    // Neon sleeps when idle; a slow first query after a quiet spell is that, not a bug (B3.1).
    const start = performance.now();
    try { return await run(); } finally {
      const ms = performance.now() - start;
      if (ms > 500) console.log(`[REMINDERS] ${label} took ${ms.toFixed(0)} ms`);
    }
  };
  return {
    ready,
    async all() {
      await ready;
      const { rows } = await timed("all", () => pool.query("SELECT * FROM reminders"));
      return rows.map((r) => ({ id: r.id, text: r.text, rule: r.rule, tz: r.tz, deleted: r.deleted, version: r.version, updated_ms: Number(r.updated_at), snoozes: (r.snoozes as number[]).map(Number) }));
    },
    async save(r) {
      await ready;
      await timed("save", () => pool.query(
        `INSERT INTO reminders (id, text, rule, tz, version, updated_at, deleted, snoozes) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
         ON CONFLICT (id) DO UPDATE SET text=$2, rule=$3, tz=$4, version=$5, updated_at=$6, deleted=$7, snoozes=$8`,
        [r.id, r.text, JSON.stringify(r.rule), r.tz, r.version, r.updated_ms, r.deleted, JSON.stringify(r.snoozes ?? [])],
      ));
    },
    async recordFiring(f) {
      await ready;
      const { rowCount } = await timed("recordFiring", () => pool.query(
        `INSERT INTO reminder_firings (occurrence_id, reminder_id, fired_at, learned_at, text) VALUES ($1,$2,$3,$4,$5)
         ON CONFLICT (occurrence_id) DO NOTHING`,
        [f.occurrence_id, f.reminder_id, f.fired_ms, Date.now(), f.text ?? null],
      ));
      return rowCount === 1;
    },
    async firings() {
      await ready;
      const { rows } = await timed("firings", () => pool.query("SELECT * FROM reminder_firings ORDER BY fired_at"));
      return rows.map(firingRow);
    },
    async recentFirings(limit) {
      await ready;
      const { rows } = await timed("recentFirings", () => pool.query("SELECT * FROM reminder_firings ORDER BY fired_at DESC LIMIT $1", [limit]));
      return rows.map(firingRow);
    },
  };
}

const firingRow = (r: Record<string, unknown>): Firing =>
  ({ occurrence_id: String(r.occurrence_id), reminder_id: String(r.reminder_id), fired_ms: Number(r.fired_at), ...(r.text ? { text: String(r.text) } : {}) });

export function memoryReminderStore(): ReminderStore {
  const reminders = new Map<string, Reminder>();
  const fired = new Map<string, Firing>();
  return {
    async all() { return [...reminders.values()].map((r) => ({ ...r })); },
    async save(r) { reminders.set(r.id, { ...r, snoozes: [...(r.snoozes ?? [])] }); },
    async recordFiring(f) {
      if (fired.has(f.occurrence_id)) return false;
      fired.set(f.occurrence_id, f);
      return true;
    },
    async firings() { return [...fired.values()].sort((a, b) => a.fired_ms - b.fired_ms); },
    async recentFirings(limit) { return [...fired.values()].sort((a, b) => b.fired_ms - a.fired_ms).slice(0, limit); },
  };
}

let store: ReminderStore = memoryReminderStore();
let refresh: ReturnType<typeof setInterval> | undefined;

export async function initReminders(next: ReminderStore | undefined): Promise<void> {
  if (!next) {
    // ponytail: in memory without DATABASE_URL, so reminders vanish with a Brain restart. The robot
    // still fires what it was sent; only creating and history need the database.
    console.warn("[REMINDERS] DATABASE_URL is not set: reminders are kept in memory and lost on restart.");
  }
  store = next ?? memoryReminderStore();
  if ("ready" in store) {
    try {
      await (store as { ready: Promise<void> }).ready;
    } catch (error) {
      // An unreachable database must not stop the Brain: reminders carry on in memory.
      console.warn(`[REMINDERS] database unreachable (${error instanceof Error ? error.message : error}): reminders are kept in memory and lost on restart.`);
      store = memoryReminderStore();
    }
  }
  if (!refresh) {
    refresh = setInterval(() => void pushWindowToHearts(), REFRESH_MS);
    refresh.unref?.();
  }
}

// ---------- window (B4.2) ----------

export async function windowFor(nowMs: number = Date.now()): Promise<SchedWindowPayload> {
  const firedIds = new Set((await store.firings()).map((f) => f.occurrence_id));
  const occurrences = (await store.all())
    .flatMap((r) => expand(r, nowMs, nowMs + WINDOW_MS))
    .filter((o) => !firedIds.has(o.occurrence_id))
    .sort((a, b) => a.due_time_ms - b.due_time_ms);
  return { occurrences };
}

/** The whole window to one Heart — on connect, on every change, and hourly so it keeps rolling. */
export async function pushWindow(deviceId: string): Promise<void> {
  try {
    const window = await windowFor();
    const ack = await sendCommand(deviceId, Topics.SCHED_WINDOW, window);
    const accepted = (ack.payload as Partial<AckPayload> | undefined)?.accepted !== false;
    console.log(`[REMINDERS] window of ${window.occurrences.length} occurrence(s) to ${deviceId}: ${accepted ? "accepted" : "refused"}`);
  } catch (error) {
    // The robot keeps the last window it accepted; the next connect or change sends a fresh one.
    console.log(`[REMINDERS] window to ${deviceId} not delivered: ${error instanceof Error ? error.message : error}`);
  }
}

export async function pushWindowToHearts(): Promise<void> {
  const hearts = [...deviceRoles].filter(([id, role]) => role === "heart" && devices.has(id)).map(([id]) => id);
  await Promise.all(hearts.map(pushWindow));
}

// ---------- firings (B4.3) ----------

/**
 * `sched.fired` from a robot. Recorded once per occurrence, however many times it is reported;
 * the firing stands even if the reminder has since been cancelled, or is unknown here (a Brain that
 * restarted on the memory store): the robot announced it, so it is a fact (R7). Resolves false only
 * when it could not be stored — then the caller must not confirm it, so the robot sends it again.
 */
export async function recordFired(deviceId: string, payload: unknown, firedMs: number): Promise<boolean> {
  if (!isSchedFiredPayload(payload)) {
    console.log(`[REMINDERS] invalid sched.fired from ${deviceId}`);
    return true; // malformed will never become valid: confirm it so it stops coming back
  }
  const reminderId = payload.occurrence_id.split("@")[0]!;
  try {
    const reminder = (await store.all()).find((r) => r.id === reminderId);
    const fresh = await store.recordFiring({ occurrence_id: payload.occurrence_id, reminder_id: reminderId, fired_ms: firedMs, ...(reminder ? { text: reminder.text } : {}) });
    const what = reminder ? `"${reminder.text}"` : `(unknown reminder ${reminderId})`;
    console.log(`[REMINDERS] ${fresh ? "fired" : "already recorded"} ${payload.occurrence_id} ${what} at ${new Date(firedMs).toISOString()} on ${deviceId}`);
    if (fresh) void snapshotToApps();
    return true;
  } catch (error) {
    console.log(`[REMINDERS] could not record ${payload.occurrence_id}: ${error instanceof Error ? error.message : error}`);
    return false;
  }
}

// ---------- create / cancel ----------

const REMINDER_ID = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_TEXT = 200;

/** Why an id or text cannot be a reminder's (the protocol's rules), or undefined if it can. */
function reminderProblem(id: unknown, text: unknown): string | undefined {
  if (typeof id !== "string" || !REMINDER_ID.test(id)) return "A reminder id is 1 to 64 letters, digits, '-' or '_'.";
  if (typeof text !== "string" || !text.trim()) return "A reminder needs some words.";
  if (text.trim().length > MAX_TEXT) return `A reminder is at most ${MAX_TEXT} characters.`;
  return undefined;
}

export async function createReminder(text: string, rule: Rule, nowMs: number = Date.now()): Promise<Reminder> {
  const reminder: Reminder = { id: `rem-${randomUUID().slice(0, 8)}`, text: text.trim(), rule, tz: HOUSEHOLD_TZ, deleted: false, version: 1, updated_ms: nowMs };
  const problem = reminderProblem(reminder.id, reminder.text);
  if (problem) throw new Error(problem);
  await store.save(reminder);
  changed();
  return reminder;
}

/** Future occurrences only: what the robot already announced stays announced. */
export async function cancelReminder(id: string, nowMs: number = Date.now()): Promise<Reminder | undefined> {
  const reminder = (await store.all()).find((r) => r.id === id && !r.deleted);
  if (!reminder) return undefined;
  const cancelled = { ...reminder, deleted: true, version: reminder.version + 1, updated_ms: nowMs };
  await store.save(cancelled);
  changed();
  return cancelled;
}

export async function listReminders(): Promise<Reminder[]> {
  return (await store.all()).filter((r) => !r.deleted);
}

export async function reminderFirings(): Promise<Firing[]> {
  return store.firings();
}

/** Date.UTC rolls 2026-02-30 over to March 2nd; a date that does not round-trip does not exist. */
function realDate(y: number, m: number, d: number): boolean {
  const check = new Date(Date.UTC(y, m - 1, d));
  return check.getUTCFullYear() === y && check.getUTCMonth() === m - 1 && check.getUTCDate() === d;
}

// ---------- the app's view (S3.1) ----------

/** Firings the app is shown, newest first. */
const RECENT_FIRINGS = 20;
let toApps: (view: ReminderView) => void = () => {};

/** The server hands over how to reach every connected app; `reminder.snapshot` goes through it. Returns the one it replaced. */
export function onReminderSnapshot(send: (view: ReminderView) => void): (view: ReminderView) => void {
  const previous = toApps;
  toApps = send;
  return previous;
}

/** Any change, from the app or from a voice tool: the robot gets a new window, every app a new snapshot. */
function changed(): void {
  void pushWindowToHearts();
  void snapshotToApps();
}

async function snapshotToApps(): Promise<void> {
  try {
    toApps(await reminderView());
  } catch (error) {
    console.log(`[REMINDERS] snapshot not sent: ${error instanceof Error ? error.message : error}`);
  }
}

const pad = (n: number) => String(n).padStart(2, "0");

/** The wire rule from the stored one. A one-off is stored as an instant and shown in its own zone. */
export function toWireRule(rule: Rule, tz: string): ReminderRule {
  if (rule.kind === "once") {
    const local = new Date(rule.at_ms + zoneOffsetMs(rule.at_ms, tz));
    return {
      freq: "once",
      date: `${local.getUTCFullYear()}-${pad(local.getUTCMonth() + 1)}-${pad(local.getUTCDate())}`,
      time: `${pad(local.getUTCHours())}:${pad(local.getUTCMinutes())}`,
    };
  }
  if (rule.kind === "weekly") {
    // Stored 0 = Sunday; the wire is mon…sun, listed in that order.
    return { freq: "weekly", time: rule.time, days: WEEKDAYS.filter((day) => rule.days.includes(DAY_NAMES.indexOf(day))) };
  }
  return { freq: rule.kind, time: rule.time };
}

/** The stored rule from the wire one, or the reason it cannot be one. */
export function fromWireRule(rule: ReminderRule, tz: string): Rule | string {
  if (rule.freq === "once") {
    const [y, m, d] = rule.date.split("-").map(Number) as [number, number, number];
    if (!realDate(y, m, d)) return `No such date: "${rule.date}"`;
    const [hh, mm] = parseTime(rule.time);
    return { kind: "once", at_ms: zonedToUtc(y, m, d, hh, mm, tz) };
  }
  if (rule.freq === "weekly") return { kind: "weekly", time: rule.time, days: rule.days.map((day) => DAY_NAMES.indexOf(day)) };
  return { kind: rule.freq, time: rule.time };
}

function knownZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** Every live reminder with its next due time, soonest first, and the recent firings, newest first. */
export async function reminderView(nowMs: number = Date.now()): Promise<ReminderView> {
  const all = await store.all();
  // Only the newest few: an occurrence still ahead that already fired (a snooze, a fast clock) is among them.
  const firings = await store.recentFirings(RECENT_FIRINGS);
  const fired = new Set(firings.map((f) => f.occurrence_id));
  const reminders = all.filter((r) => !r.deleted).map((r) => {
    // A weekly rule recurs within 7 days; a one-off may be further out.
    const horizon = Math.max(nowMs + 8 * 86_400_000, r.rule.kind === "once" ? r.rule.at_ms + 1 : 0);
    const next = expand(r, nowMs, horizon).find((o) => !fired.has(o.occurrence_id));
    return { reminder_id: r.id, text: r.text, rule: toWireRule(r.rule, r.tz), tz: r.tz, ...(next ? { next_due_ms: next.due_time_ms } : {}) };
  }).sort((a, b) => (a.next_due_ms ?? Infinity) - (b.next_due_ms ?? Infinity));
  const byId = new Map(all.map((r) => [r.id, r]));
  return {
    reminders,
    firings: firings.map((f) => ({
      occurrence_id: f.occurrence_id,
      reminder_id: f.reminder_id,
      text: f.text ?? byId.get(f.reminder_id)?.text ?? "A reminder",
      fired_at_ms: f.fired_ms,
    })),
  };
}

const APP_TOPICS = new Set<string>([Topics.REMINDER_LIST, Topics.REMINDER_UPSERT, Topics.REMINDER_DELETE, Topics.REMINDER_SNOOZE]);

export function isReminderCommand(topic: string): boolean {
  return APP_TOPICS.has(topic);
}

/**
 * `reminder.list` / `upsert` / `delete` / `snooze` from the app. Only an app may send them; every
 * accepted one is answered with the whole view, and every change also goes out as a snapshot.
 *
 * Snooze adds a one-off occurrence `minutes` from now to the reminder the firing belongs to — the
 * robot sees it in the next window like any other moment, and the rule itself is untouched.
 */
export async function handleReminderCommand(role: string | undefined, topic: string, payload: unknown, nowMs: number = Date.now()): Promise<AckPayload> {
  if (role !== DeviceRole.SYNAPSE) return { accepted: false, reason: "Only the app manages reminders." };
  try {
    const refusal = await applyReminderCommand(topic, payload, nowMs);
    if (refusal) return { accepted: false, reason: refusal };
    if (topic !== Topics.REMINDER_LIST) changed();
    return { accepted: true, reminders: await reminderView(nowMs) };
  } catch (error) {
    console.log(`[REMINDERS] ${topic} failed: ${error instanceof Error ? error.message : error}`);
    return { accepted: false, reason: "Reminders are unavailable right now." };
  }
}

/** Resolves a refusal reason, or undefined once applied. */
async function applyReminderCommand(topic: string, payload: unknown, nowMs: number): Promise<string | undefined> {
  const all = await store.all();
  switch (topic) {
    case Topics.REMINDER_LIST:
      return isReminderListPayload(payload) ? undefined : "Invalid reminder request.";
    case Topics.REMINDER_UPSERT: {
      const fields = (typeof payload === "object" && payload ? payload : {}) as Record<string, unknown>;
      const problem = reminderProblem(fields.reminder_id, fields.text);
      if (problem) return problem;
      if (!isReminder(payload)) return "Invalid reminder.";
      if (!knownZone(payload.tz)) return "unknown_tz";
      const rule = fromWireRule(payload.rule, payload.tz);
      if (typeof rule === "string") return rule;
      const existing = all.find((r) => r.id === payload.reminder_id);
      if (existing?.deleted) return "That reminder was deleted.";
      const text = payload.text.trim();
      // A create sent again after the app was offline is the same reminder, not an edit.
      if (existing && existing.text === text && existing.tz === payload.tz && JSON.stringify(existing.rule) === JSON.stringify(rule)) return undefined;
      await store.save({
        id: payload.reminder_id, text, rule, tz: payload.tz, deleted: false,
        version: (existing?.version ?? 0) + 1, updated_ms: nowMs, snoozes: existing?.snoozes ?? [],
      });
      return undefined;
    }
    case Topics.REMINDER_DELETE: {
      if (!isReminderDeletePayload(payload) || !REMINDER_ID.test(payload.reminder_id)) return "Invalid reminder request.";
      const existing = all.find((r) => r.id === payload.reminder_id);
      if (!existing) return "No such reminder.";
      // Deleting twice is still deleted. Past firings are separate rows and stay (R7).
      if (!existing.deleted) await store.save({ ...existing, deleted: true, version: existing.version + 1, updated_ms: nowMs });
      return undefined;
    }
    case Topics.REMINDER_SNOOZE: {
      if (!isReminderSnoozePayload(payload)) return "Invalid snooze.";
      // ponytail: reads the whole firing history, but only on a snooze tap; a per-reminder query if it grows.
      const firings = await store.firings();
      const firing = firings.find((f) => f.occurrence_id === payload.occurrence_id);
      if (!firing) return "Only a reminder that has been announced can be snoozed.";
      const reminder = all.find((r) => r.id === firing.reminder_id && !r.deleted);
      if (!reminder) return "That reminder was deleted.";
      const latest = firings.filter((f) => f.reminder_id === reminder.id).reduce((a, b) => (b.fired_ms > a.fired_ms ? b : a));
      if (latest.occurrence_id !== firing.occurrence_id) return "Only the latest announcement of a reminder can be snoozed.";
      // At most one pending snooze per reminder: a second tap (or a retry) moves it, never adds another.
      await store.save({ ...reminder, snoozes: [nowMs + payload.minutes * 60_000], version: reminder.version + 1, updated_ms: nowMs });
      return undefined;
    }
    default:
      return "Unknown reminder command.";
  }
}

// ---------- tools ----------

const DAY_NAMES = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

/** Turns the tool's arguments into a rule. Exported for tests. */
export function ruleFromArgs(args: Record<string, unknown>, nowMs: number = Date.now(), tz: string = HOUSEHOLD_TZ): Rule {
  const repeat = typeof args.repeat === "string" ? args.repeat : "none";
  if (typeof args.in_minutes === "number" && args.in_minutes > 0) {
    if (repeat !== "none") throw new Error("in_minutes is for one-off reminders; give a time for repeating ones");
    return { kind: "once", at_ms: nowMs + Math.round(args.in_minutes * 60_000) };
  }
  if (typeof args.time !== "string") throw new Error("Give either time (HH:MM) or in_minutes");
  const [hh, mm] = parseTime(args.time);
  if (repeat === "daily" || repeat === "weekdays") return { kind: repeat, time: args.time };
  if (repeat === "weekly") {
    const days = (Array.isArray(args.days) ? args.days : [])
      .map((d) => DAY_NAMES.indexOf(String(d).slice(0, 3).toLowerCase()))
      .filter((d) => d >= 0);
    if (days.length === 0) throw new Error("weekly reminders need days, e.g. [\"mon\", \"thu\"]");
    return { kind: "weekly", time: args.time, days };
  }
  // One-off: the given date, or the next time the clock shows this time.
  let { y, m, d } = zonedDate(nowMs, tz);
  if (typeof args.date === "string") {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(args.date.trim());
    if (!match) throw new Error(`date must be YYYY-MM-DD, got "${args.date}"`);
    [y, m, d] = [Number(match[1]), Number(match[2]), Number(match[3])];
    if (!realDate(y, m, d)) throw new Error(`No such date: "${args.date}"`);
  }
  let at = zonedToUtc(y, m, d, hh, mm, tz);
  if (typeof args.date !== "string" && at <= nowMs) {
    ({ y, m, d } = zonedDate(nowMs + 86_400_000, tz));
    at = zonedToUtc(y, m, d, hh, mm, tz);
  }
  if (at <= nowMs) throw new Error("That time has already passed");
  return { kind: "once", at_ms: at };
}

function describe(r: Reminder): Record<string, unknown> {
  const next = expand(r, Date.now(), Date.now() + 365 * 86_400_000)[0];
  return {
    reminder_id: r.id,
    text: r.text,
    repeat: r.rule.kind === "once" ? "none" : r.rule.kind,
    next: next ? localTimeLine(next.due_time_ms, r.tz).replace("Local time: ", "") : "none",
  };
}

export const setReminderTool: ToolDefinition = {
  name: "set_reminder",
  description:
    "Create a reminder the robot will say aloud at the time, even if the internet is down. " +
    "Times are the household's local time (see Local time). Use in_minutes for 'in N minutes'.",
  parameters: {
    type: "object",
    properties: {
      text: { type: "string", description: "What to remind, phrased to be read aloud, e.g. 'take your medicine'." },
      time: { type: "string", description: "Local time, 24-hour HH:MM." },
      date: { type: "string", description: "Optional local date YYYY-MM-DD for a one-off. Omit for the next time the clock shows `time`." },
      in_minutes: { type: "number", description: "Alternative to time: minutes from now, for one-off reminders." },
      repeat: { type: "string", enum: ["none", "daily", "weekdays", "weekly"], description: "Defaults to none." },
      days: { type: "array", items: { type: "string" }, description: "For weekly: days like [\"mon\", \"thu\"]." },
    },
    required: ["text"],
  },
  execute: async (args: Record<string, unknown>) => {
    const text = typeof args.text === "string" ? args.text.trim() : "";
    if (!text) throw new Error("Missing or empty 'text' for set_reminder");
    const reminder = await createReminder(text, ruleFromArgs(args));
    return { status: "set", ...describe(reminder) };
  },
};

export const listRemindersTool: ToolDefinition = {
  name: "list_reminders",
  description: "List the active reminders with their IDs and next time.",
  parameters: { type: "object", properties: {} },
  execute: async () => ({ reminders: (await listReminders()).map(describe) }),
};

export const cancelReminderTool: ToolDefinition = {
  name: "cancel_reminder",
  description: "Cancel a reminder by the reminder_id from list_reminders. Past announcements stay in history.",
  parameters: {
    type: "object",
    properties: { reminder_id: { type: "string", description: "The reminder_id to cancel." } },
    required: ["reminder_id"],
  },
  execute: async (args: Record<string, unknown>) => {
    const id = typeof args.reminder_id === "string" ? args.reminder_id.trim() : "";
    const cancelled = await cancelReminder(id);
    if (!cancelled) throw new Error(`No active reminder with id "${id}"`);
    return { status: "cancelled", reminder_id: id, text: cancelled.text };
  },
};
