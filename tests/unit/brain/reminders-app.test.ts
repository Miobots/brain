import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Topics, type ReminderView } from "@miobots/protocol";
import {
  handleReminderCommand, initReminders, memoryReminderStore, onReminderSnapshot, recordFired, windowFor,
  type ReminderStore,
} from "../../../src/brain/reminders.ts";

// Wed 2026-11-25 10:00 in Karachi (UTC+5) = 05:00 UTC.
const NOW = Date.UTC(2026, 10, 25, 5, 0);
const TZ = "Asia/Karachi";
const app = (topic: string, payload: unknown) => handleReminderCommand("synapse", topic, payload, NOW);
const view = (ack: { reminders?: ReminderView }) => ack.reminders!;

let store: ReminderStore;
let snapshots: ReminderView[] = [];
// The server's own sender is put back afterwards: other suites in this process use it.
let serverSink: ReturnType<typeof onReminderSnapshot>;
beforeAll(() => { serverSink = onReminderSnapshot((v) => snapshots.push(v)); });
afterAll(() => { onReminderSnapshot(serverSink); });
beforeEach(async () => {
  store = memoryReminderStore();
  await initReminders(store);
  snapshots = [];
});
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("reminders from the app (S3.1)", () => {
  it("only an app may send them", async () => {
    for (const role of ["heart", "ganglion", undefined]) {
      expect(await handleReminderCommand(role, Topics.REMINDER_UPSERT, { reminder_id: "r1", text: "x", rule: { freq: "daily", time: "09:00" }, tz: TZ }))
        .toEqual({ accepted: false, reason: "Only the app manages reminders." });
    }
    expect(await store.all()).toEqual([]);
  });

  it("upsert creates with the app's id and answers with the whole view", async () => {
    const ack = await app(Topics.REMINDER_UPSERT, { reminder_id: "01APP", text: " water the plants ", rule: { freq: "daily", time: "21:00" }, tz: TZ });
    expect(ack.accepted).toBe(true);
    expect(view(ack)).toEqual({
      reminders: [{ reminder_id: "01APP", text: "water the plants", rule: { freq: "daily", time: "21:00" }, tz: TZ, next_due_ms: Date.UTC(2026, 10, 25, 16, 0) }],
      firings: [],
    });
  });

  it("rules round-trip: a one-off as its local date and time, weekly days in mon…sun order", async () => {
    await app(Topics.REMINDER_UPSERT, { reminder_id: "once", text: "dentist", rule: { freq: "once", date: "2026-12-31", time: "09:30" }, tz: TZ });
    const ack = await app(Topics.REMINDER_UPSERT, { reminder_id: "wk", text: "bins", rule: { freq: "weekly", time: "07:00", days: ["sun", "mon"] }, tz: TZ });
    const byId = Object.fromEntries(view(ack).reminders.map((r) => [r.reminder_id, r]));
    expect(byId.once!.rule).toEqual({ freq: "once", date: "2026-12-31", time: "09:30" });
    expect(byId.once!.next_due_ms).toBe(Date.UTC(2026, 11, 31, 4, 30));
    expect(byId.wk!.rule).toEqual({ freq: "weekly", time: "07:00", days: ["mon", "sun"] });
    expect(new Date(byId.wk!.next_due_ms!).toISOString()).toBe("2026-11-29T02:00:00.000Z"); // Sun 07:00 local
  });

  it("an edit bumps the version; the same create sent again does not", async () => {
    const r = { reminder_id: "r1", text: "tea", rule: { freq: "daily", time: "17:00" }, tz: TZ };
    await app(Topics.REMINDER_UPSERT, r);
    await app(Topics.REMINDER_UPSERT, r);
    expect((await store.all())[0]!.version).toBe(1);
    await app(Topics.REMINDER_UPSERT, { ...r, text: "green tea" });
    expect((await store.all())[0]).toMatchObject({ text: "green tea", version: 2 });
  });

  it("refuses an unknown zone, a date that does not exist, and blank words", async () => {
    const base = { reminder_id: "r1", text: "x", rule: { freq: "daily", time: "09:00" }, tz: TZ };
    expect(await app(Topics.REMINDER_UPSERT, { ...base, tz: "Mars/Olympus" })).toEqual({ accepted: false, reason: "unknown_tz" });
    expect((await app(Topics.REMINDER_UPSERT, { ...base, rule: { freq: "once", date: "2026-02-30", time: "09:00" } })).accepted).toBe(false);
    expect((await app(Topics.REMINDER_UPSERT, { ...base, text: "   " })).accepted).toBe(false);
    expect((await app(Topics.REMINDER_UPSERT, { ...base, rule: { freq: "weekly", time: "09:00", days: [] } })).accepted).toBe(false);
    expect(await store.all()).toEqual([]);
  });

  it("delete drops the future and keeps past firings, with their text; a deleted id stays deleted", async () => {
    await app(Topics.REMINDER_UPSERT, { reminder_id: "r1", text: "medicine", rule: { freq: "daily", time: "21:00" }, tz: TZ });
    const due = Date.UTC(2026, 10, 24, 16, 0);
    await recordFired("heart-01", { occurrence_id: `r1@${due}` }, due + 1_000);

    const ack = await app(Topics.REMINDER_DELETE, { reminder_id: "r1" });
    expect(view(ack).reminders).toEqual([]);
    expect(view(ack).firings).toEqual([{ occurrence_id: `r1@${due}`, reminder_id: "r1", text: "medicine", fired_at_ms: due + 1_000 }]);
    expect((await windowFor(NOW)).occurrences).toEqual([]);

    expect((await app(Topics.REMINDER_DELETE, { reminder_id: "r1" })).accepted).toBe(true);
    expect(await app(Topics.REMINDER_DELETE, { reminder_id: "nope" })).toEqual({ accepted: false, reason: "No such reminder." });
    expect((await app(Topics.REMINDER_UPSERT, { reminder_id: "r1", text: "medicine", rule: { freq: "daily", time: "21:00" }, tz: TZ })).accepted).toBe(false);
  });

  it("snooze adds a one-off occurrence N minutes on, and the robot's window carries it", async () => {
    await app(Topics.REMINDER_UPSERT, { reminder_id: "r1", text: "stretch", rule: { freq: "daily", time: "21:00" }, tz: TZ });
    const due = NOW - 60_000;
    await recordFired("heart-01", { occurrence_id: `r1@${due}` }, due);

    const ack = await app(Topics.REMINDER_SNOOZE, { occurrence_id: `r1@${due}`, minutes: 10 });
    expect(view(ack).reminders[0]!.next_due_ms).toBe(NOW + 600_000);
    expect(view(ack).reminders[0]!.rule).toEqual({ freq: "daily", time: "21:00" });
    expect((await windowFor(NOW)).occurrences[0]).toEqual({ occurrence_id: `r1@${NOW + 600_000}`, reminder_id: "r1", text: "stretch", due_time_ms: NOW + 600_000 });

    expect((await app(Topics.REMINDER_SNOOZE, { occurrence_id: "r1@123", minutes: 10 })).accepted).toBe(false);
    expect((await app(Topics.REMINDER_SNOOZE, { occurrence_id: `r1@${due}`, minutes: 0 })).accepted).toBe(false);
  });

  it("two quick snoozes leave one occurrence; only the latest firing can be snoozed", async () => {
    await app(Topics.REMINDER_UPSERT, { reminder_id: "r1", text: "stretch", rule: { freq: "daily", time: "21:00" }, tz: TZ });
    const older = NOW - 86_400_000;
    const latest = NOW - 60_000;
    await recordFired("heart-01", { occurrence_id: `r1@${older}` }, older);
    await recordFired("heart-01", { occurrence_id: `r1@${latest}` }, latest);

    expect(await app(Topics.REMINDER_SNOOZE, { occurrence_id: `r1@${older}`, minutes: 10 }))
      .toEqual({ accepted: false, reason: "Only the latest announcement of a reminder can be snoozed." });
    expect((await app(Topics.REMINDER_SNOOZE, { occurrence_id: `r1@${latest}`, minutes: 10 })).accepted).toBe(true);
    expect((await app(Topics.REMINDER_SNOOZE, { occurrence_id: `r1@${latest}`, minutes: 5 })).accepted).toBe(true);
    const snoozed = (await windowFor(NOW)).occurrences.filter((o) => o.due_time_ms < NOW + 3_600_000);
    expect(snoozed.map((o) => o.due_time_ms)).toEqual([NOW + 300_000]);
    expect((await store.all())[0]!.snoozes).toEqual([NOW + 300_000]);
  });

  it("refuses an id or text the protocol would not carry, with the reason", async () => {
    const base = { reminder_id: "r1", text: "x", rule: { freq: "daily", time: "09:00" }, tz: TZ };
    for (const reminder_id of ["", "has space", "a/b", "x".repeat(65), "r1@1"]) {
      expect(await app(Topics.REMINDER_UPSERT, { ...base, reminder_id }))
        .toEqual({ accepted: false, reason: "A reminder id is 1 to 64 letters, digits, '-' or '_'." });
    }
    expect(await app(Topics.REMINDER_UPSERT, { ...base, text: "y".repeat(201) }))
      .toEqual({ accepted: false, reason: "A reminder is at most 200 characters." });
    expect((await app(Topics.REMINDER_UPSERT, { ...base, text: ` ${"y".repeat(200)} ` })).accepted).toBe(true);
    expect((await app(Topics.REMINDER_UPSERT, { ...base, reminder_id: "A-z_9".padEnd(64, "0") })).accepted).toBe(true);
    expect((await app(Topics.REMINDER_DELETE, { reminder_id: "bad id" })).accepted).toBe(false);

    const { createReminder } = await import("../../../src/brain/reminders.ts");
    expect((await createReminder("by voice", { kind: "daily", time: "08:00" })).id).toMatch(/^rem-[0-9a-f]{8}$/);
    await expect(createReminder("z".repeat(201), { kind: "daily", time: "08:00" })).rejects.toThrow("at most 200");
  });

  it("the view reads only the newest 20 firings, newest first", async () => {
    const reads: number[] = [];
    const counting: ReminderStore = {
      ...store,
      async firings() { throw new Error("the view must not read the whole history"); },
      async recentFirings(limit) { reads.push(limit); return store.recentFirings(limit); },
    };
    await initReminders(counting);
    for (let i = 1; i <= 25; i++) await store.recordFiring({ occurrence_id: `r1@${i}`, reminder_id: "r1", fired_ms: i * 1_000 });
    const ack = await app(Topics.REMINDER_LIST, {});
    expect(reads).toEqual([20]);
    expect(view(ack).firings.map((f) => f.fired_at_ms)).toEqual(Array.from({ length: 20 }, (_, i) => (25 - i) * 1_000));
  });

  it("list answers without changing anything", async () => {
    await app(Topics.REMINDER_UPSERT, { reminder_id: "r1", text: "tea", rule: { freq: "weekdays", time: "17:00" }, tz: TZ });
    await settle();
    snapshots = [];
    const ack = await app(Topics.REMINDER_LIST, {});
    expect(view(ack).reminders.map((r) => r.reminder_id)).toEqual(["r1"]);
    await settle();
    expect(snapshots).toEqual([]);
  });
});

describe("reminder.snapshot", () => {
  it("goes to the apps after a change from the app, after a voice tool's change, and after a new firing only", async () => {
    await app(Topics.REMINDER_UPSERT, { reminder_id: "r1", text: "tea", rule: { freq: "daily", time: "17:00" }, tz: TZ });
    await settle();
    expect(snapshots.at(-1)?.reminders.map((r) => r.reminder_id)).toEqual(["r1"]);

    const { createReminder } = await import("../../../src/brain/reminders.ts");
    await createReminder("by voice", { kind: "daily", time: "08:00" });
    await settle();
    expect(snapshots.at(-1)?.reminders).toHaveLength(2);

    snapshots = [];
    await recordFired("heart-01", { occurrence_id: "r1@1000" }, 1_000);
    await settle();
    expect(snapshots.at(-1)?.firings.map((f) => f.occurrence_id)).toEqual(["r1@1000"]);
    snapshots = [];
    await recordFired("heart-01", { occurrence_id: "r1@1000" }, 1_000);
    await settle();
    expect(snapshots).toEqual([]);
  });
});
