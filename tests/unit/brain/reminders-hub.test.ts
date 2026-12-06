import { afterAll, beforeAll, expect, it } from "vitest";
import WebSocket from "ws";
import { decode, DeviceRole, encode, Kind, newEnvelope, SequenceCounter, Topics } from "@miobots/protocol";
import { initReminders, memoryReminderStore } from "../../../src/brain/reminders.ts";

process.env.PORT = "45915";
process.env.DEV_TOKEN = "reminders-hub-test-token";

let server: typeof import("../../../src/brain/server.ts");
const clients: WebSocket[] = [];

function next(ws: WebSocket, topic: string, kind?: Kind): Promise<ReturnType<typeof decode>> {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            ws.off("message", onMessage);
            reject(new Error(`No ${topic} received`));
        }, 1500);
        const onMessage = (raw: WebSocket.RawData) => {
            const message = decode(raw as Buffer);
            if (message.topic !== topic || (kind && message.kind !== kind)) return;
            clearTimeout(timer);
            ws.off("message", onMessage);
            resolve(message);
        };
        ws.on("message", onMessage);
    });
}

async function connect(deviceId: string, role: DeviceRole, expectFirst?: string) {
    const address = server.wss.address();
    const port = address && typeof address !== "string" ? address.port : 45915;
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    const seq = new SequenceCounter();
    clients.push(ws);
    await new Promise<void>((resolve) => ws.once("open", () => resolve()));
    const welcome = next(ws, Topics.SYS_WELCOME);
    const first = expectFirst ? next(ws, expectFirst) : undefined;
    ws.send(encode(newEnvelope({
        kind: Kind.CMD,
        topic: Topics.SYS_HELLO,
        payload: { device_id: deviceId, role, token: server.configuredToken(), protocol_version: 1 },
        seq,
    })));
    expect((await welcome).payload).toMatchObject({ accepted: true });
    return { ws, seq, first };
}

beforeAll(async () => {
    server = await import("../../../src/brain/server.ts");
    await initReminders(memoryReminderStore());
    if (!server.wss.address()) await new Promise<void>((resolve) => server.wss.once("listening", resolve));
});

afterAll(() => {
    for (const ws of clients) ws.close();
    server.devices.clear();
    server.deviceSeq.clear();
});

it("an app gets a snapshot on connect, an ACK with the view, and every app a snapshot on change; a robot is refused", async () => {
    const phone = await connect("rem-app-1", DeviceRole.SYNAPSE, Topics.REMINDER_SNAPSHOT);
    expect((await phone.first)!.payload).toMatchObject({ reminders: [], firings: [] });
    const tablet = await connect("rem-app-2", DeviceRole.SYNAPSE, Topics.REMINDER_SNAPSHOT);
    await tablet.first;

    const ack = next(phone.ws, Topics.REMINDER_UPSERT, Kind.ACK);
    const pushed = next(tablet.ws, Topics.REMINDER_SNAPSHOT, Kind.EVT);
    phone.ws.send(encode(newEnvelope({
        kind: Kind.CMD,
        topic: Topics.REMINDER_UPSERT,
        payload: { reminder_id: "01HUB", text: "feed the cat", rule: { freq: "daily", time: "08:00" }, tz: "Asia/Karachi" },
        seq: phone.seq,
    })));
    expect((await ack).payload).toMatchObject({ accepted: true, reminders: { reminders: [{ reminder_id: "01HUB" }] } });
    expect((await pushed).payload).toMatchObject({ reminders: [{ reminder_id: "01HUB", text: "feed the cat" }] });

    const robot = await connect("rem-heart", DeviceRole.HEART);
    const refused = next(robot.ws, Topics.REMINDER_LIST, Kind.ACK);
    robot.ws.send(encode(newEnvelope({ kind: Kind.CMD, topic: Topics.REMINDER_LIST, payload: {}, seq: robot.seq })));
    expect((await refused).payload).toEqual({ accepted: false, reason: "Only the app manages reminders." });
});
