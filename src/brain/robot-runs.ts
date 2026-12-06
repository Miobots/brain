import { randomUUID } from "node:crypto";
import {
    isDockCommandPayload,
    isDockFeedbackPayload,
    isDockResultPayload,
    isPatrolFeedbackPayload,
    isPatrolResultPayload,
    isPatrolStartPayload,
    isPatrolStopPayload,
    Topics,
    type AckPayload,
    type Envelope,
    type PatrolStartPayload,
    type PatrolWaypoint,
} from "@miobots/protocol";
import { sendCommand } from "./hub.ts";
import { resolveHeartDeviceId, sendToApps } from "./devices.ts";
import { ackAlert, alertFromDockFeedback, alertFromDockResult, alertFromFault } from "./alerts.ts";
import type { ToolDefinition } from "../ai/types.ts";

/**
 * Docking and patrol (S4, UC-2). The Brain decides what and why; the robot decides how and
 * whether, and refuses when it cannot (a fault, a low battery, already docking). Every refusal
 * comes back as a sentence a person can act on. Progress and results are relayed to the apps.
 *
 * The patrol schedule is the Brain's (protocol #29), but nothing schedules one yet: a patrol runs
 * when the agent or the app asks.
 */

export class RobotRefusalError extends Error {
    constructor(public readonly reason: string, public readonly userMessage: string) {
        super(`Heart refused: ${reason}`);
        this.name = "RobotRefusalError";
    }
}

const WHY: Record<string, string> = {
    active_fault: "it has a fault that needs clearing first",
    docking_unavailable: "docking isn't running on the robot",
    dock_busy: "it is already docking or undocking",
    already_docked: "it is already on its charger",
    not_docked: "it isn't on its charger",
    no_dock: "it doesn't know where its charger is",
    patrol_unavailable: "patrol isn't running on the robot",
    navigation_unavailable: "its navigation isn't running",
    docking: "it is busy with its charger",
    docked: "it is on its charger, so undock it first",
    low_battery: "its battery is too low",
    battery_critical: "its battery is almost empty and it has stopped until it is charged",
    navigation_goal_active: "it is already driving somewhere",
    patrol_active: "it is already patrolling",
    pose_waypoints_unsupported: "it can only patrol named places for now",
    patrol_not_found: "that patrol isn't running",
    expired: "the request arrived too late",
};

export function explainRefusal(what: string, reason: string | undefined, details?: Record<string, unknown>): string {
    if (reason === "unknown_region" && typeof details?.region === "string") {
        return `Mio can't ${what}: it doesn't know a place called "${details.region}".`;
    }
    const why = (reason && WHY[reason]) ?? (reason ? reason.replaceAll("_", " ") : "no reason given");
    return `Mio can't ${what} right now: ${why}.`;
}

/** The patrol each robot is walking for us, so "stop patrolling" needs no id. */
export const activePatrols = new Map<string, string>();

async function command(deviceId: string, topic: string, payload: unknown, what: string, idem?: string, expires?: number): Promise<AckPayload> {
    const ack = await sendCommand(deviceId, topic, payload, idem, expires);
    const answer = ack.payload as AckPayload | undefined;
    if (answer?.accepted !== true) {
        throw new RobotRefusalError(answer?.reason ?? "unknown", explainRefusal(what, answer?.reason, answer?.details));
    }
    return answer;
}

export function dock(deviceId: string, action: "dock" | "undock", idem?: string, expires?: number): Promise<AckPayload> {
    return action === "dock"
        ? command(deviceId, Topics.DOCK_START, {}, "go to its charger", idem, expires)
        : command(deviceId, Topics.DOCK_UNDOCK, {}, "leave its charger", idem, expires);
}

export async function startPatrol(deviceId: string, payload: PatrolStartPayload, idem?: string, expires?: number): Promise<AckPayload> {
    const answer = await command(deviceId, Topics.PATROL_START, payload, "patrol", idem, expires);
    activePatrols.set(deviceId, payload.patrol_id);
    return answer;
}

export function stopPatrol(deviceId: string, patrolId?: string, idem?: string, expires?: number): Promise<AckPayload> {
    const id = patrolId ?? activePatrols.get(deviceId);
    if (!id) return Promise.reject(new RobotRefusalError("patrol_not_found", "Mio isn't patrolling."));
    return command(deviceId, Topics.PATROL_STOP, { patrol_id: id }, "stop patrolling", idem, expires);
}

const RUN_EVENTS: Record<string, (payload: unknown) => boolean> = {
    [Topics.DOCK_FEEDBACK]: isDockFeedbackPayload,
    [Topics.DOCK_RESULT]: isDockResultPayload,
    [Topics.PATROL_FEEDBACK]: isPatrolFeedbackPayload,
    [Topics.PATROL_RESULT]: isPatrolResultPayload,
};

/** An event from a robot: faults and docking become alerts; run progress goes on to the apps. */
export function handleRobotEvent(deviceId: string, event: Envelope<string, unknown>): void {
    const { topic, payload, t_wall_ms } = event;
    if (topic === Topics.DIAG_FAULT) return alertFromFault(payload, t_wall_ms);
    const valid = RUN_EVENTS[topic];
    if (!valid) return;
    if (!valid(payload)) {
        console.log(`[RUNS] Invalid ${topic} payload from ${deviceId}`);
        return;
    }
    if (topic === Topics.DOCK_FEEDBACK) alertFromDockFeedback(payload, t_wall_ms);
    if (topic === Topics.DOCK_RESULT) alertFromDockResult(payload, t_wall_ms);
    if (topic === Topics.PATROL_RESULT && activePatrols.get(deviceId) === (payload as { patrol_id: string }).patrol_id) {
        activePatrols.delete(deviceId);
    }
    console.log(`[RUNS] ${topic} ${JSON.stringify(payload)}`);
    sendToApps(topic, payload);
}

/**
 * A command from an app that this module answers, or `undefined` when it is not one. The answer's
 * `reason` is always a sentence for a person.
 */
export function appCommand(appId: string, envelope: Envelope<string, unknown>): Promise<AckPayload> | undefined {
    const { topic, payload, idem_key, expires_at } = envelope;
    const robot = () => resolveHeartDeviceId();
    let run: () => Promise<AckPayload>;
    if (topic === Topics.ALERT_ACK) return Promise.resolve(ackAlert(payload, appId));
    else if (topic === Topics.DOCK_START || topic === Topics.DOCK_UNDOCK) {
        if (!isDockCommandPayload(payload)) return Promise.resolve({ accepted: false, reason: "Invalid dock request." });
        run = () => dock(robot(), topic === Topics.DOCK_START ? "dock" : "undock", idem_key, expires_at);
    } else if (topic === Topics.PATROL_START) {
        if (!isPatrolStartPayload(payload)) return Promise.resolve({ accepted: false, reason: "Invalid patrol: it needs an id and at least one place." });
        run = () => startPatrol(robot(), payload, idem_key, expires_at);
    } else if (topic === Topics.PATROL_STOP) {
        if (!isPatrolStopPayload(payload)) return Promise.resolve({ accepted: false, reason: "Which patrol? A patrol_id is needed." });
        run = () => stopPatrol(robot(), payload.patrol_id, idem_key, expires_at);
    } else return undefined;
    return Promise.resolve().then(run).then(
        (answer) => answer,
        (error: unknown): AckPayload => ({ accepted: false, reason: sayWhy(error) }),
    );
}

function sayWhy(error: unknown): string {
    if (error instanceof RobotRefusalError) return error.userMessage;
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes("Heart device")) return "Mio isn't connected right now.";
    if (message.includes("timed out")) return "Mio didn't answer in time.";
    return message;
}

// ---- tools for the agent (allow-listed by being registered in tools.ts) ---------------------------

function toolDevice(args: Record<string, unknown>): string {
    return resolveHeartDeviceId(typeof args.device_id === "string" && args.device_id.trim() ? args.device_id : undefined);
}

const deviceParam = { device_id: { type: ["string", "null"], description: "Optional target Heart device ID." } };

export const dockTool: ToolDefinition = {
    name: "dock",
    description: "Send the robot to its charger and dock. Returns once the robot has accepted; it reports when it is charging.",
    parameters: { type: "object", properties: { ...deviceParam }, required: [] },
    execute: async (args) => ({ status: "docking", ack: await dock(toolDevice(args), "dock") }),
};

export const undockTool: ToolDefinition = {
    name: "undock",
    description: "Make the robot back off its charger.",
    parameters: { type: "object", properties: { ...deviceParam }, required: [] },
    execute: async (args) => ({ status: "undocking", ack: await dock(toolDevice(args), "undock") }),
};

export const startPatrolTool: ToolDefinition = {
    name: "start_patrol",
    description: "Start a patrol: the robot visits the named places in order, optionally several laps. Returns a patrol_id immediately.",
    parameters: {
        type: "object",
        properties: {
            places: { type: "array", items: { type: "string" }, description: "Named places in visiting order, such as kitchen." },
            laps: { type: ["integer", "null"], description: "Times round the route; 1 when omitted." },
            ...deviceParam,
        },
        required: ["places"],
    },
    execute: async (args) => {
        const places = Array.isArray(args.places) ? args.places.filter((p): p is string => typeof p === "string" && p.trim() !== "") : [];
        if (places.length === 0) throw new Error("start_patrol needs at least one place");
        const waypoints: PatrolWaypoint[] = places.map((region) => ({ region: region.trim() }));
        const payload: PatrolStartPayload = { patrol_id: `p-${randomUUID()}`, waypoints };
        if (typeof args.laps === "number" && Number.isInteger(args.laps) && args.laps >= 1) payload.laps = args.laps;
        const ack = await startPatrol(toolDevice(args), payload);
        return { status: "patrolling", patrol_id: payload.patrol_id, ack };
    },
};

export const stopPatrolTool: ToolDefinition = {
    name: "stop_patrol",
    description: "Stop the robot's patrol.",
    parameters: {
        type: "object",
        properties: { patrol_id: { type: ["string", "null"], description: "Optional; the running patrol when omitted." }, ...deviceParam },
        required: [],
    },
    execute: async (args) => {
        const id = typeof args.patrol_id === "string" && args.patrol_id.trim() ? args.patrol_id.trim() : undefined;
        return { status: "stopping", ack: await stopPatrol(toolDevice(args), id) };
    },
};
