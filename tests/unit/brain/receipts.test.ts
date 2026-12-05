import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { DeviceRole, Kind, Topics, decode, encode, newEnvelope, SequenceCounter, type Envelope } from "@miobots/protocol";

process.env.PORT = "45911";
process.env.DEV_TOKEN = "test-dev-token";

let serverModule: typeof import("../../../src/brain/server.ts");
let reminders: typeof import("../../../src/brain/reminders.ts");

function getPort(): number {
    const addr = serverModule?.wss?.address();
    if (addr && typeof addr !== "string") return addr.port;
    return 45911;
}

/**
 * ENVELOPE.md §8: a dialer keeps each event until the Brain confirms it with `ACK sys.receipt`,
 * and re-sends anything unconfirmed after it reconnects. Without receipts the robot's outbox
 * could never be trimmed.
 */
describe("Event receipts (H3.2)", () => {
    beforeAll(async () => {
        serverModule = await import("../../../src/brain/server.ts");
        reminders = await import("../../../src/brain/reminders.ts");
        await new Promise((r) => setTimeout(r, 150));
    });

    afterAll(async () => {
        await reminders.initReminders(reminders.memoryReminderStore());
        serverModule.devices.clear();
        serverModule.deviceSeq.clear();
        serverModule.deviceRoles.clear();
    });

    async function connectHeart(deviceId: string, role: DeviceRole = DeviceRole.HEART): Promise<{ ws: WebSocket; seq: SequenceCounter; received: Envelope[] }> {
        const ws = new WebSocket(`ws://127.0.0.1:${getPort()}/ws`);
        const seq = new SequenceCounter();
        const received: Envelope[] = [];
        ws.on("message", (raw: Buffer) => received.push(decode(raw) as Envelope));
        await new Promise<void>((resolve) => ws.once("open", () => resolve()));
        ws.send(encode(newEnvelope({
            kind: Kind.CMD,
            topic: Topics.SYS_HELLO,
            payload: { device_id: deviceId, token: serverModule.configuredToken(), protocol_version: 1, role },
            seq,
        })));
        await new Promise((r) => setTimeout(r, 120));
        return { ws, seq, received };
    }

    const receipts = (received: Envelope[]) =>
        received.filter((e) => e.kind === Kind.ACK && e.topic === Topics.SYS_RECEIPT).map((e) => (e.payload as { msg_ids: string[] }).msg_ids);

    it("confirms an event by its msg_id, and confirms a re-sent copy without acting on it twice", async () => {
        const { ws, seq, received } = await connectHeart("receipt-heart");
        const log = vi.spyOn(console, "log");
        const result = newEnvelope({
            kind: Kind.EVT,
            topic: Topics.NAV_RESULT,
            corr_id: "no-such-goal",
            payload: { success: true, total_time_s: 3, final_pose: { x: 1, y: 0, yaw: 0 } },
            seq,
        });
        ws.send(encode(result));
        // The same event after a reconnect: same msg_id and clocks, a fresh seq (ENVELOPE §8).
        ws.send(encode({ ...result, seq: seq.next() }));
        await new Promise((r) => setTimeout(r, 150));

        expect(receipts(received)).toEqual([[result.msg_id], [result.msg_id]]);
        const handled = log.mock.calls.filter((args: unknown[]) => String(args[0]).includes("unmatched result"));
        expect(handled.length).toBe(1);
        log.mockRestore();
        ws.close();
    });

    it("never confirms what does not wait in an outbox", async () => {
        const { ws, seq, received } = await connectHeart("receipt-heart-2");
        ws.send(encode(newEnvelope({ kind: Kind.EVT, topic: Topics.SYS_HEARTBEAT, payload: { status: "ok", t_wall_ms: Date.now() }, seq })));
        ws.send(encode(newEnvelope({ kind: Kind.TELEM, topic: Topics.STATE_POSE, payload: { x: 0, y: 0, yaw: 0, confidence: 1 }, seq })));
        await new Promise((r) => setTimeout(r, 150));

        expect(receipts(received)).toEqual([]);
        ws.close();
    });

    /** A store whose firing writes wait on `gate`, and fail when it resolves false. */
    function gatedStore() {
        const ctl = { gate: new Promise<boolean>(() => {}), release: (_ok: boolean) => {} };
        ctl.gate = new Promise<boolean>((r) => { ctl.release = r; });
        const known: import("../../../src/brain/reminders.ts").Reminder =
            { id: "rem-g", text: "water the plants", rule: { kind: "daily", time: "09:00" }, tz: "UTC", deleted: false, version: 1, updated_ms: 0 };
        const store = {
            async all() { return [known]; },
            async save() {},
            async recordFiring() { if (!(await ctl.gate)) throw new Error("db down"); return true; },
            async firings() { return []; },
            async recentFirings() { return []; },
        };
        return { ctl, store };
    }

    it("a re-sent sched.fired is not confirmed until a copy is stored", async () => {
        const { ctl, store } = gatedStore();
        await reminders.initReminders(store);
        const { ws, seq, received } = await connectHeart("receipt-heart-3");
        const fired = newEnvelope({ kind: Kind.EVT, topic: Topics.SCHED_FIRED, payload: { occurrence_id: "rem-g@1000" }, seq });
        ws.send(encode(fired));
        ws.send(encode({ ...fired, seq: seq.next() }));
        await new Promise((r) => setTimeout(r, 100));
        expect(receipts(received)).toEqual([]); // still storing: the robot must keep its copy

        ctl.release(false); // the store fails
        await new Promise((r) => setTimeout(r, 50));
        expect(receipts(received)).toEqual([]);

        ctl.gate = Promise.resolve(true); // the database is back; the robot sends it again
        ws.send(encode({ ...fired, seq: seq.next() }));
        await new Promise((r) => setTimeout(r, 100));
        expect(receipts(received)).toEqual([[fired.msg_id]]);
        ws.close();
    });

    it("sched.fired from anything but a Heart is ignored", async () => {
        const { ctl, store } = gatedStore();
        ctl.gate = Promise.resolve(true);
        await reminders.initReminders(store);
        const { ws, seq, received } = await connectHeart("receipt-app", DeviceRole.SYNAPSE);
        ws.send(encode(newEnvelope({ kind: Kind.EVT, topic: Topics.SCHED_FIRED, payload: { occurrence_id: "rem-g@1000" }, seq })));
        await new Promise((r) => setTimeout(r, 100));
        expect(receipts(received)).toEqual([]);
        ws.close();
    });
});
