import { randomUUID } from "node:crypto";
import {
    AlertCodes,
    AlertSeverity,
    isAlertAckPayload,
    isAlertPayload,
    isBatteryPayload,
    isDockFeedbackPayload,
    isDockResultPayload,
    isFaultPayload,
    Topics,
    type AckPayload,
    type AlertPayload,
} from "@miobots/protocol";
import { sendToApps } from "./devices.ts";
import { notifyAlert } from "./push.ts";
import { loadState, saveState } from "./state.ts";

/**
 * The alert broker (B8.3, S4.1, S4.2; BRAIN_SPEC R8). The robot reports raw facts — `diag.fault`,
 * `dock.result`, `state.battery`, a low-battery dock run — and this decides what a human sees.
 *
 * A repeat inside DEDUPE_WINDOW_MS of the same `dedupe_key` raises `count` on the open alert
 * instead of adding one. Alerts live in `brain_state` (BRAIN_DECISIONS 30), so they survive a
 * restart, and every unacknowledged one is sent again when an app connects. A critical alert is
 * also pushed — "Mio needs attention", nothing more (BRAIN_DECISIONS 28: a push carries nothing).
 *
 * Not raised yet: `REMINDER_MISSED` — the robot logs a reminder it missed but has no topic to
 * report it. Nor is there face recognition yet, so "never alert on a known face" has nothing to
 * filter; the first sighting source that can alert must check it.
 */

export const DEDUPE_WINDOW_MS = 10 * 60_000;
/** HEART_DECISIONS 26: warn at 25 %; the robot docks itself at 15 %. */
export const LOW_BATTERY_PCT = 25;
const LOW_BATTERY_CLEAR_PCT = 30;
const KEEP = 200;
const RANK: Record<AlertSeverity, number> = { info: 0, warning: 1, critical: 2 };

let alerts: AlertPayload[] | undefined; // newest first
/** Devices already warned of low battery in this discharge. */
const warnedLow = new Set<string>();

function all(): AlertPayload[] {
    if (!alerts) {
        const stored = loadState<unknown>("alerts");
        alerts = Array.isArray(stored) ? stored.filter(isAlertPayload) : [];
    }
    return alerts;
}

function changed(alert: AlertPayload, onlyTo?: string): void {
    saveState("alerts", all().slice(0, KEEP));
    sendToApps(Topics.ALERT_UPDATE, alert, onlyTo);
}

/** Forgets what is in memory, so the next use reads storage again; for tests. */
export function resetAlerts(): void {
    alerts = undefined;
    warnedLow.clear();
}

export function listAlerts(): AlertPayload[] {
    return [...all()];
}

export type NewAlert = Omit<AlertPayload, "alert_id" | "count" | "acked_at_ms">;

export function raiseAlert(fact: NewAlert, push: () => Promise<void> = notifyAlert): AlertPayload {
    const list = all();
    const open = list.find((a) =>
        a.dedupe_key === fact.dedupe_key && a.acked_at_ms === undefined &&
        Math.abs(fact.at_ms - a.at_ms) < DEDUPE_WINDOW_MS);
    let alert: AlertPayload;
    let escalated = false;
    if (open) {
        escalated = RANK[fact.severity] > RANK[open.severity];
        alert = Object.assign(open, {
            ...fact,
            severity: escalated ? fact.severity : open.severity,
            at_ms: Math.max(open.at_ms, fact.at_ms),
            count: open.count + 1,
            capture_id: fact.capture_id ?? open.capture_id,
        });
        if (alert.capture_id === undefined) delete alert.capture_id;
        list.splice(list.indexOf(open), 1);
    } else {
        alert = { alert_id: randomUUID(), count: 1, ...fact };
    }
    list.unshift(alert);
    changed(alert);
    console.log(`[ALERT] ${alert.severity} ${alert.code} count=${alert.count} key=${alert.dedupe_key}`);
    if (alert.severity === AlertSeverity.CRITICAL && (!open || escalated)) void push();
    return alert;
}

/** `alert.ack` from an app. Saying it again is harmless; the first time is the one recorded. */
export function ackAlert(payload: unknown, by: string): AckPayload {
    if (!isAlertAckPayload(payload)) return { accepted: false, reason: "Which alert? An alert_id is needed." };
    const alert = all().find((a) => a.alert_id === payload.alert_id);
    if (!alert) return { accepted: false, reason: "That alert is no longer known." };
    if (alert.acked_at_ms === undefined) {
        alert.acked_at_ms = Date.now();
        changed(alert);
        console.log(`[ALERT] acknowledged ${alert.alert_id} by ${by}`);
    }
    return { accepted: true };
}

/** Every alert nobody has acknowledged, oldest first, to an app that has just connected. */
export function deliverAlerts(appId: string): void {
    for (const alert of [...all()].reverse()) {
        if (alert.acked_at_ms === undefined) sendToApps(Topics.ALERT_UPDATE, alert, appId);
    }
}

export function alertFromFault(payload: unknown, at_ms: number): void {
    if (!isFaultPayload(payload)) return;
    const tipped = payload.code === AlertCodes.TIP_OVER;
    raiseAlert({
        severity: tipped ? AlertSeverity.CRITICAL : payload.severity === "error" ? AlertSeverity.WARNING : AlertSeverity.INFO,
        code: payload.code,
        text: tipped
            ? "Mio has tipped over. Its wheels are stopped and it needs a hand to stand up."
            : `Mio reported a problem: ${payload.code.toLowerCase().replaceAll("_", " ")}.`,
        at_ms,
        dedupe_key: `fault:${payload.code}`,
    });
}

const DOCK_REASONS: Record<string, string> = {
    DOCK_NOT_FOUND: "it could not find the charger",
    DOCK_BLOCKED: "the way to the charger is blocked",
    NO_CHARGE_CURRENT: "it is on the charger but not charging",
};

export function alertFromDockResult(payload: unknown, at_ms: number): void {
    if (!isDockResultPayload(payload) || payload.success || payload.reason === "CANCELLED") return;
    const low = payload.trigger === "low_battery";
    const why = DOCK_REASONS[payload.reason ?? ""];
    const what = payload.action === "dock" ? "could not get onto its charger" : "could not leave its charger";
    raiseAlert({
        // Stranded with a low battery, it will soon stop altogether.
        severity: low ? AlertSeverity.CRITICAL : AlertSeverity.WARNING,
        code: AlertCodes.DOCK_FAILED,
        text: `Mio ${what}${why ? `: ${why}` : ""}${low ? ", and its battery is low" : ""}.`,
        at_ms,
        dedupe_key: AlertCodes.DOCK_FAILED,
        ...(payload.capture_id ? { capture_id: payload.capture_id } : {}),
    });
}

/** The robot started for its charger on its own: the same alert as the battery reading, counted. */
export function alertFromDockFeedback(payload: unknown, at_ms: number): void {
    if (!isDockFeedbackPayload(payload) || payload.trigger !== "low_battery") return;
    if (payload.phase !== "navigating" || payload.attempt !== 1) return; // once per run
    raiseAlert(lowBattery("Mio's battery is low, so it is going to its charger.", at_ms));
}

export function alertFromBattery(deviceId: string, payload: unknown, at_ms: number): void {
    if (!isBatteryPayload(payload)) return;
    if (payload.is_charging || payload.percentage > LOW_BATTERY_CLEAR_PCT) {
        warnedLow.delete(deviceId);
        return;
    }
    if (payload.percentage >= LOW_BATTERY_PCT || warnedLow.has(deviceId)) return;
    warnedLow.add(deviceId);
    raiseAlert(lowBattery(`Mio's battery is at ${Math.round(payload.percentage)}%.`, at_ms));
}

function lowBattery(text: string, at_ms: number): NewAlert {
    return { severity: AlertSeverity.WARNING, code: AlertCodes.LOW_BATTERY, text, at_ms, dedupe_key: AlertCodes.LOW_BATTERY };
}
