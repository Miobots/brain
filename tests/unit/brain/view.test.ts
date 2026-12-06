import { afterAll, beforeAll, expect, it, vi } from "vitest";
import WebSocket from "ws";
import {
    createAck,
    decode,
    DeviceRole,
    encode,
    HeartCapabilities,
    isLiveView,
    Kind,
    LiveViewDefaults,
    liveViewUrl,
    newEnvelope,
    SequenceCounter,
    Topics,
    type LiveView,
} from "@miobots/protocol";
import { mintTicket } from "../../../src/brain/view.ts";

process.env.PORT = "45918";
process.env.DEV_TOKEN = "view-test-token";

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

async function connect(deviceId: string, role: DeviceRole) {
    const address = server.wss.address();
    const port = address && typeof address !== "string" ? address.port : 45918;
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    const seq = new SequenceCounter();
    clients.push(ws);
    await new Promise<void>((resolve) => ws.once("open", () => resolve()));
    const welcome = next(ws, Topics.SYS_WELCOME);
    ws.send(encode(newEnvelope({
        kind: Kind.CMD,
        topic: Topics.SYS_HELLO,
        payload: { device_id: deviceId, role, token: server.configuredToken(), protocol_version: 1 },
        seq,
    })));
    expect((await welcome).payload).toMatchObject({ accepted: true });
    return { ws, seq };
}

async function ask(app: { ws: WebSocket; seq: SequenceCounter }) {
    const answer = next(app.ws, Topics.VIEW_REQUEST, Kind.ACK);
    app.ws.send(encode(newEnvelope({ kind: Kind.CMD, topic: Topics.VIEW_REQUEST, payload: {}, seq: app.seq })));
    return (await answer).payload as { accepted: boolean; reason?: string; view?: LiveView };
}

async function publishCamera(heart: { ws: WebSocket; seq: SequenceCounter }, app: { ws: WebSocket }, state: object) {
    const relayed = next(app.ws, Topics.CAP_MANIFEST);
    heart.ws.send(encode(newEnvelope({
        kind: Kind.EVT,
        topic: Topics.CAP_MANIFEST,
        payload: { capabilities: { [HeartCapabilities.CAMERA_VIEW]: state } } as never,
        seq: heart.seq,
    })));
    await relayed;
}

beforeAll(async () => {
    server = await import("../../../src/brain/server.ts");
    if (!server.wss.address()) await new Promise<void>((resolve) => server.wss.once("listening", resolve));
});

afterAll(() => {
    for (const ws of clients) ws.close();
    server.devices.clear();
    server.deviceSeq.clear();
});

it("mints tickets the protocol accepts, and never the same one twice", () => {
    const tickets = new Set(Array.from({ length: 100 }, mintTicket));
    expect(tickets.size).toBe(100);
    for (const ticket of tickets) {
        expect(ticket).toMatch(/^[A-Za-z0-9_-]+$/);
        expect(ticket.length).toBeGreaterThanOrEqual(LiveViewDefaults.MIN_TICKET_CHARS);
    }
});

it("grants the app a view through the robot, and explains every refusal", async () => {
    const app = await connect("view-app", DeviceRole.SYNAPSE);

    expect(await ask(app)).toMatchObject({ accepted: false, reason: "The robot is offline, so there is no camera to show." });

    const heart = await connect("view-heart", DeviceRole.HEART);
    // A robot that has not said it has a camera is not asked.
    expect((await ask(app)).reason).toBe("The robot has no live camera right now.");
    await publishCamera(heart, app, { state: "unavailable", reason: "the camera stream is not running" });
    expect((await ask(app)).reason).toBe("The robot's camera is unavailable: the camera stream is not running.");

    await publishCamera(heart, app, { state: "available", note: "on the home network only" });
    const logged = vi.spyOn(console, "log");
    const grantSeen = next(heart.ws, Topics.VIEW_GRANT, Kind.CMD);
    const before = Date.now();
    const answer = ask(app);
    const grant = await grantSeen;
    const payload = grant.payload as { ticket: string; app_id: string; expires_at: number };
    expect(payload.app_id).toBe("view-app");
    expect(payload.ticket.length).toBeGreaterThanOrEqual(LiveViewDefaults.MIN_TICKET_CHARS);
    expect(payload.expires_at).toBeGreaterThanOrEqual(before + LiveViewDefaults.TICKET_TTL_MS);
    expect(payload.expires_at).toBeLessThanOrEqual(Date.now() + LiveViewDefaults.TICKET_TTL_MS);
    heart.ws.send(encode(createAck(grant, { accepted: true, stream_url: "http://192.168.1.20:8081/view" }, heart.seq)));

    const granted = await answer;
    expect(granted.accepted).toBe(true);
    expect(isLiveView(granted.view)).toBe(true);
    expect(granted.view).toEqual({ url: "http://192.168.1.20:8081/view", ticket: payload.ticket, expires_at: payload.expires_at });
    expect(liveViewUrl(granted.view!)).toBe(`http://192.168.1.20:8081/view?ticket=${payload.ticket}`);
    // The ticket is never logged in full.
    expect(logged.mock.calls.flat().join(" ")).not.toContain(payload.ticket);
    logged.mockRestore();

    // Asking again re-grants the same ticket with a later expiry, so one app cannot fill the
    // robot's ticket table and evict the others; a different app still gets a ticket of its own.
    const again = next(heart.ws, Topics.VIEW_GRANT, Kind.CMD);
    const second = ask(app);
    const regrant = await again;
    const repeat = regrant.payload as typeof payload;
    expect(repeat.ticket).toBe(payload.ticket);
    expect(repeat.expires_at).toBeGreaterThanOrEqual(payload.expires_at);
    heart.ws.send(encode(createAck(regrant, { accepted: true, stream_url: "http://192.168.1.20:8081/view" }, heart.seq)));
    expect((await second).view?.ticket).toBe(payload.ticket);

    const otherApp = await connect("view-app-2", DeviceRole.SYNAPSE);
    const otherSeen = next(heart.ws, Topics.VIEW_GRANT, Kind.CMD);
    const otherAnswer = ask(otherApp);
    const otherGrant = await otherSeen;
    const other = otherGrant.payload as typeof payload;
    expect(other.app_id).toBe("view-app-2");
    expect(other.ticket).not.toBe(payload.ticket);
    heart.ws.send(encode(createAck(otherGrant, { accepted: true, stream_url: "http://192.168.1.20:8081/view" }, heart.seq)));
    expect((await otherAnswer).view?.ticket).toBe(other.ticket);

    // The robot says no: the app hears why.
    const refusedGrant = next(heart.ws, Topics.VIEW_GRANT, Kind.CMD);
    const refused = ask(app);
    heart.ws.send(encode(createAck(await refusedGrant, { accepted: false, reason: "no_camera_frames" }, heart.seq)));
    expect(await refused).toMatchObject({ accepted: false, reason: "The robot refused the live view: no_camera_frames." });

    // An accepted grant with nowhere to look is not passed on as a view.
    const badGrant = next(heart.ws, Topics.VIEW_GRANT, Kind.CMD);
    const bad = ask(app);
    heart.ws.send(encode(createAck(await badGrant, { accepted: true, stream_url: "http://x/view?ticket=leak" }, heart.seq)));
    expect(await bad).toMatchObject({ accepted: false, reason: "The robot did not say where its camera is." });

    // Only the app may ask; a robot asking gets a refusal and no grant is minted.
    const heartAsks = next(heart.ws, Topics.VIEW_REQUEST, Kind.ACK);
    heart.ws.send(encode(newEnvelope({ kind: Kind.CMD, topic: Topics.VIEW_REQUEST, payload: {}, seq: heart.seq })));
    expect((await heartAsks).payload).toMatchObject({ accepted: false, reason: "Only the app may ask for the live view." });

    await connect("view-heart-2", DeviceRole.HEART);
    expect((await ask(app)).reason).toBe("More than one robot is connected; live view needs exactly one.");
});
