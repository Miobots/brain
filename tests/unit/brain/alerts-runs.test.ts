import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { rmSync } from "node:fs";
import {
    createAck,
    decode,
    DeviceRole,
    Kind,
    newEnvelope,
    SequenceCounter,
    type AlertPayload,
    type Envelope,
} from "@miobots/protocol";
import {
    ackAlert,
    alertFromDockFeedback,
    alertFromDockResult,
    alertFromFault,
    deliverAlerts,
    listAlerts,
    raiseAlert,
    resetAlerts,
} from "../../../src/brain/alerts.ts";
import { activePatrols, appCommand, explainRefusal, handleRobotEvent, startPatrolTool, stopPatrolTool } from "../../../src/brain/robot-runs.ts";
import { notifyAlert } from "../../../src/brain/push.ts";
import { setPushToken } from "../../../src/brain/push.ts";
import { handleAck } from "../../../src/brain/hub.ts";
import { deviceCommands } from "../../../src/brain/command-store.ts";
import { deviceRoles, devices, deviceSeq } from "../../../src/brain/devices.ts";
import { flushState } from "../../../src/brain/state.ts";
import { getTool } from "../../../src/brain/tools.ts";

const heart = "heart-runs-test";
const app = "app-runs-test";
const robotSeq = new SequenceCounter();
type Mock = { send: ReturnType<typeof vi.fn> };

function connect(id: string, role: DeviceRole): Mock {
    const connection = { send: vi.fn() };
    devices.set(id, connection as never);
    deviceSeq.set(id, new SequenceCounter());
    deviceRoles.set(id, role);
    return connection;
}

const sentTo = (connection: Mock): Envelope<string, unknown>[] => connection.send.mock.calls.map(([raw]) => decode(raw));
const alertsTo = (connection: Mock) => sentTo(connection).filter((e) => e.topic === "alert.update").map((e) => e.payload as AlertPayload);

function event(topic: string, payload: unknown, t_wall_ms = Date.now()): Envelope<string, unknown> {
    return { ...newEnvelope({ kind: Kind.EVT, topic, seq: robotSeq, payload: payload as never }), t_wall_ms };
}

function appCmd(topic: string, payload: unknown): Envelope<string, unknown> {
    return newEnvelope({ kind: Kind.CMD, topic, seq: robotSeq, payload: payload as never, idem_key: crypto.randomUUID() });
}

/** Answers the newest command the robot was sent. */
function robotAnswers(robot: Mock, ack: Record<string, unknown>): Envelope<string, unknown> {
    const command = sentTo(robot).at(-1)!;
    handleAck(createAck(command, ack as never, robotSeq));
    return command;
}

const noPush = () => Promise.resolve();
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
    rmSync(process.env.ALERTS_FILE!, { force: true });
    resetAlerts();
});

afterEach(() => {
    devices.clear();
    deviceSeq.clear();
    deviceRoles.clear();
    deviceCommands.clear();
    activePatrols.clear();
});

describe("alert broker", () => {
    it("counts a repeat inside the window on the same alert, and starts a new one after it", () => {
        const phone = connect(app, DeviceRole.SYNAPSE);
        const t = 1_786_000_000_000;
        const first = raiseAlert({ severity: "warning", code: "LOW_BATTERY", text: "low", at_ms: t, dedupe_key: "LOW_BATTERY" }, noPush);
        const again = raiseAlert({ severity: "warning", code: "LOW_BATTERY", text: "lower", at_ms: t + 60_000, dedupe_key: "LOW_BATTERY" }, noPush);
        expect(again.alert_id).toBe(first.alert_id);
        expect(again).toMatchObject({ count: 2, text: "lower", at_ms: t + 60_000 });
        const later = raiseAlert({ severity: "warning", code: "LOW_BATTERY", text: "low", at_ms: t + 11 * 60_000, dedupe_key: "LOW_BATTERY" }, noPush);
        expect(later.alert_id).not.toBe(first.alert_id);
        expect(alertsTo(phone).map((a) => a.count)).toEqual([1, 2, 1]);
    });

    it("pushes a critical alert once, generically, and again only on escalation", async () => {
        const push = vi.fn(noPush);
        alertFromFault({ subsystem: "safety_supervisor", code: "TIP_OVER", severity: "error" }, 1_000);
        // The real push, to see what it carries.
        setPushToken(app, { token: "ExponentPushToken[abc]", platform: "android" } as never);
        const fetcher = vi.fn(async () => new Response(JSON.stringify({ data: [{ status: "ok" }] })));
        await notifyAlert(fetcher as never);
        const sent = JSON.parse((fetcher.mock.calls[0] as unknown as [string, RequestInit])[1].body as string);
        expect(sent[0]).toMatchObject({ title: "Mio needs attention", data: { kind: "alert" } });
        expect(JSON.stringify(sent)).not.toContain("TIP_OVER");

        raiseAlert({ severity: "warning", code: "DOCK_FAILED", text: "a", at_ms: 1, dedupe_key: "DOCK_FAILED" }, push);
        raiseAlert({ severity: "warning", code: "DOCK_FAILED", text: "a", at_ms: 2, dedupe_key: "DOCK_FAILED" }, push);
        expect(push).not.toHaveBeenCalled();
        raiseAlert({ severity: "critical", code: "DOCK_FAILED", text: "b", at_ms: 3, dedupe_key: "DOCK_FAILED" }, push);
        raiseAlert({ severity: "critical", code: "DOCK_FAILED", text: "b", at_ms: 4, dedupe_key: "DOCK_FAILED" }, push);
        expect(push).toHaveBeenCalledTimes(1);
        expect(listAlerts()[0]).toMatchObject({ severity: "critical", count: 4 });
    });

    it("acknowledges for every app, re-sends only unacknowledged alerts on connect, and survives a restart", async () => {
        const phone = connect(app, DeviceRole.SYNAPSE);
        const other = connect("app-two", DeviceRole.SYNAPSE);
        const tip = raiseAlert({ severity: "critical", code: "TIP_OVER", text: "t", at_ms: 5, dedupe_key: "fault:TIP_OVER" }, noPush);
        const low = raiseAlert({ severity: "warning", code: "LOW_BATTERY", text: "l", at_ms: 6, dedupe_key: "LOW_BATTERY" }, noPush);
        expect(ackAlert({ alert_id: tip.alert_id }, app)).toEqual({ accepted: true });
        expect(alertsTo(other).at(-1)).toMatchObject({ alert_id: tip.alert_id, acked_at_ms: expect.any(Number) });
        expect(ackAlert({ alert_id: "nope" }, app).accepted).toBe(false);
        expect(ackAlert({}, app).accepted).toBe(false);

        await flushState();
        resetAlerts(); // a restart: only what was stored is known
        phone.send.mockClear();
        deliverAlerts(app);
        expect(alertsTo(phone).map((a) => a.alert_id)).toEqual([low.alert_id]);
        // An acknowledged alert opens no window: the next tip-over is a new alert.
        const next = raiseAlert({ severity: "critical", code: "TIP_OVER", text: "t", at_ms: 7, dedupe_key: "fault:TIP_OVER" }, noPush);
        expect(next.alert_id).not.toBe(tip.alert_id);
    });

    it("turns the robot's facts into alerts: tip-over, a failed dock, and a low battery from the robot's own word", () => {
        alertFromFault({ subsystem: "safety_supervisor", code: "TIP_OVER", severity: "error" }, 10);
        alertFromDockResult({ action: "dock", trigger: "command", success: false, attempts: 2, reason: "DOCK_BLOCKED", capture_id: "c1" }, 11);
        alertFromDockResult({ action: "dock", trigger: "command", success: false, attempts: 1, reason: "CANCELLED" }, 12);
        alertFromDockResult({ action: "dock", trigger: "command", success: true, attempts: 1 }, 13);
        alertFromFault({ subsystem: "power", code: "BATTERY_LOW", severity: "warning" }, 14);
        alertFromDockFeedback({ action: "dock", trigger: "low_battery", phase: "navigating", attempt: 1 }, 15);
        alertFromDockFeedback({ action: "dock", trigger: "command", phase: "navigating", attempt: 1 }, 16);

        const [low, dock, tip] = listAlerts();
        expect(tip).toMatchObject({ severity: "critical", code: "TIP_OVER", dedupe_key: "fault:TIP_OVER" });
        expect(dock).toMatchObject({ severity: "warning", code: "DOCK_FAILED", capture_id: "c1", count: 1 });
        expect(dock!.text).toContain("blocked");
        expect(low).toMatchObject({ code: "LOW_BATTERY", count: 2, text: "Mio's battery is low, so it is going to its charger." });
        expect(listAlerts()).toHaveLength(3);

        // The next crossing the robot reports, inside the window, counts on the same alert.
        alertFromFault({ subsystem: "power", code: "BATTERY_LOW", severity: "warning" }, 21);
        expect(listAlerts()[0]!).toMatchObject({ code: "LOW_BATTERY", count: 3 });
        expect(listAlerts()).toHaveLength(3);
    });

    it("takes the robot's BATTERY_LOW fault off the wire as LOW_BATTERY, not as a fault of its own", () => {
        handleRobotEvent(heart, event("diag.fault", { subsystem: "power", code: "BATTERY_LOW", severity: "warning" }));
        expect(listAlerts()).toMatchObject([{ code: "LOW_BATTERY", severity: "warning", count: 1, dedupe_key: "LOW_BATTERY" }]);
    });

    it("escalates LOW_BATTERY to critical when the robot reports BATTERY_CRITICAL", async () => {
        raiseAlert({ severity: "warning", code: "LOW_BATTERY", text: "low", at_ms: 1, dedupe_key: "LOW_BATTERY" }, noPush);
        alertFromFault({ subsystem: "power", code: "BATTERY_CRITICAL", severity: "error" }, 2);
        expect(listAlerts()).toMatchObject([{ code: "LOW_BATTERY", severity: "critical", count: 2 }]);
        expect(listAlerts()[0]!.text).toContain("almost empty");
    });

    it("explains the robot's newer refusals", () => {
        expect(explainRefusal("patrol", "battery_critical")).toContain("almost empty");
        expect(explainRefusal("patrol", "docked")).toContain("undock it first");
        expect(explainRefusal("patrol", "navigation_unavailable")).toContain("navigation isn't running");
    });
});

describe("docking and patrol", () => {
    it("lets an app dock, answering with the robot's ACK, and relays progress and results", async () => {
        const robot = connect(heart, DeviceRole.HEART);
        const phone = connect(app, DeviceRole.SYNAPSE);
        const answer = appCommand(app, appCmd("dock.start", {}))!;
        await tick();
        const command = robotAnswers(robot, { accepted: true, exec_status: "executing" });
        expect(command.topic).toBe("dock.start");
        await expect(answer).resolves.toMatchObject({ accepted: true });

        handleRobotEvent(heart, event("dock.feedback", { action: "dock", trigger: "command", phase: "navigating", attempt: 1 }));
        handleRobotEvent(heart, event("dock.result", { action: "dock", trigger: "command", success: true, attempts: 1 }));
        handleRobotEvent(heart, event("dock.result", { action: "dock", success: "yes" })); // invalid: dropped
        expect(sentTo(phone).map((e) => e.topic)).toEqual(["dock.feedback", "dock.result"]);
    });

    it("explains a refusal in words, and says so when no robot is connected", async () => {
        const robot = connect(heart, DeviceRole.HEART);
        connect(app, DeviceRole.SYNAPSE);
        const answer = appCommand(app, appCmd("patrol.start", { patrol_id: "p1", waypoints: [{ region: "kitchen" }] }))!;
        await tick();
        robotAnswers(robot, { accepted: false, reason: "low_battery", exec_status: "rejected" });
        await expect(answer).resolves.toEqual({ accepted: false, reason: "Mio can't patrol right now: its battery is too low." });
        expect(await appCommand(app, appCmd("patrol.start", { patrol_id: "p1", waypoints: [] }))).toMatchObject({ accepted: false });

        devices.delete(heart);
        deviceRoles.delete(heart);
        expect(await appCommand(app, appCmd("dock.undock", {}))).toEqual({ accepted: false, reason: "Mio isn't connected right now." });
        expect(appCommand(app, appCmd("nav.goto", {}))).toBeUndefined();
    });

    it("gives the agent allow-listed tools that start a patrol and stop it without an id", async () => {
        expect(["dock", "undock", "start_patrol", "stop_patrol"].every((name) => getTool(name))).toBe(true);
        const robot = connect(heart, DeviceRole.HEART);
        const started = startPatrolTool.execute!({ places: ["kitchen", "living room"], laps: 2 });
        const command = robotAnswers(robot, { accepted: true });
        expect(command.payload).toMatchObject({ waypoints: [{ region: "kitchen" }, { region: "living room" }], laps: 2 });
        const { patrol_id } = (await started) as { patrol_id: string };

        const stopping = stopPatrolTool.execute!({});
        expect(robotAnswers(robot, { accepted: true }).payload).toEqual({ patrol_id });
        await stopping;
        handleRobotEvent(heart, event("patrol.result", { patrol_id, success: false, laps_done: 0, waypoints_reached: 1, reason: "stopped" }));
        await expect(stopPatrolTool.execute!({})).rejects.toMatchObject({ userMessage: "Mio isn't patrolling." });
    });
});
