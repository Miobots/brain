import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { loadState, saveState, saveStateNow } from "./state.ts";
import { ProtocolDefaults, type AckPayload } from "@miobots/protocol";

/**
 * Pairing a laptop daemon (G0.2, GANGLION_DECISIONS 29).
 *
 * The laptop shows a six-digit code, a human types it into the app, and Brain issues the daemon its
 * own token. Only the token's hash is kept. Finding a device on the network is never permission to
 * use it, so a daemon is admitted by its paired token and nothing else.
 */

export interface PairedGanglion {
  device_id: string;
  name: string;
  token_sha256: string;
  paired_at: string;
  /**
   * A human switched desktop approval on for this laptop from the app (BRAIN_DECISIONS 31): which
   * app, and when. Absent means off — the default, also for laptops paired before the switch existed.
   * It lives on the pairing, so re-pairing or removing the laptop clears it.
   */
  desktop_approval?: { by: string; at: string };
}

interface Pending {
  deviceId: string;
  name: string;
  timer: ReturnType<typeof setTimeout>;
  complete: (ack: AckPayload) => void;
}

/** Wrong codes in a row before every waiting laptop is turned away and must show a new code. */
export const MAX_WRONG_CODES = 5;

const pending = new Map<string, Pending>();
let wrongCodes = 0;

// A file, or `brain_state` in Postgres when there is a database (BRAIN_DECISIONS 30).
function load(): PairedGanglion[] {
  const parsed = loadState<unknown>("paired_ganglions");
  return Array.isArray(parsed) ? (parsed as PairedGanglion[]) : [];
}

function save(list: PairedGanglion[]): void {
  saveState("paired_ganglions", list);
}

const sha256 = (token: string): Buffer => createHash("sha256").update(token).digest();

/**
 * Laptops switched off whose switch could not be saved. Off fails safe: they stay off until the Brain
 * restarts, even though the stored pairing still says on.
 */
const offUnsaved = new Set<string>();

/** What the app may see about each paired laptop: never its token hash. */
export function listPaired(): { device_id: string; name: string; paired_at: string; desktop_approval: boolean }[] {
  return load().map(({ device_id, name, paired_at, desktop_approval }) =>
    ({ device_id, name, paired_at, desktop_approval: Boolean(desktop_approval) && !offUnsaved.has(device_id) }));
}

/** A human switched desktop approval on for this laptop. Its own `desktop-approval` claim never does. */
export function desktopApprovalEnabled(deviceId: string): boolean {
  return !offUnsaved.has(deviceId) && Boolean(load().find((entry) => entry.device_id === deviceId)?.desktop_approval);
}

/**
 * Switches desktop approval for a paired laptop, as app `by` asked, and resolves once that is saved.
 * False if no such laptop is paired. Throws if it could not be saved: then on stays off, and off is
 * off in memory anyway (`offUnsaved`) but would come back on after a restart.
 */
export async function setDesktopApproval(deviceId: string, enabled: boolean, by: string): Promise<boolean> {
  const list = load().map((entry) => ({ ...entry })); // a copy: the stored list must stay as it was if the save fails
  const entry = list.find((candidate) => candidate.device_id === deviceId);
  if (!entry) return false;
  if (enabled) entry.desktop_approval = { by, at: new Date().toISOString() };
  else {
    delete entry.desktop_approval;
    offUnsaved.add(deviceId);
  }
  await saveStateNow("paired_ganglions", list);
  offUnsaved.delete(deviceId);
  return true;
}

export function isPaired(deviceId: string): boolean {
  return load().some((entry) => entry.device_id === deviceId);
}

export function isPairedToken(deviceId: string, token: string): boolean {
  const entry = load().find((candidate) => candidate.device_id === deviceId);
  if (!entry) return false;
  const stored = Buffer.from(entry.token_sha256, "hex");
  const offered = sha256(token);
  return stored.length === offered.length && timingSafeEqual(stored, offered);
}

/** Issues (or replaces) a device's token. Exported so tests can pre-pair a daemon. */
export function pairDevice(deviceId: string, name: string, token = randomBytes(32).toString("hex")): string {
  const list = load().filter((entry) => entry.device_id !== deviceId);
  list.push({ device_id: deviceId, name, token_sha256: sha256(token).toString("hex"), paired_at: new Date().toISOString() });
  save(list);
  return token;
}

/**
 * A laptop starts waiting with its code. Returns a refusal to send at once, or undefined when the
 * answer will arrive later through `complete` — on confirmation, expiry, or a lockout.
 */
export function requestPairing(
  code: string,
  request: { deviceId: string; name: string; complete: (ack: AckPayload) => void },
): AckPayload | undefined {
  if (pending.has(code)) return { accepted: false, reason: "That code is already waiting; show a new one." };
  const timer = setTimeout(() => finish(code, { accepted: false, reason: "expired" }), ProtocolDefaults.PAIRING_CODE_TTL_MS);
  timer.unref?.();
  pending.set(code, { ...request, timer });
  console.log(`[PAIRING] waiting device=${request.deviceId} name=${request.name}`);
  return undefined;
}

/** The laptop hung up before anyone typed its code. */
export function cancelPairing(code: string): void {
  const entry = pending.get(code);
  if (!entry) return;
  clearTimeout(entry.timer);
  pending.delete(code);
}

/** A human typed a code into the app. */
export function confirmPairing(code: string): AckPayload {
  const entry = pending.get(code);
  if (!entry) {
    wrongCodes++;
    if (wrongCodes >= MAX_WRONG_CODES) {
      wrongCodes = 0;
      for (const waiting of [...pending.keys()]) {
        finish(waiting, { accepted: false, reason: "Too many wrong codes; pairing was reset. Show a new code." });
      }
      console.warn("[PAIRING] too many wrong codes, every waiting laptop was turned away");
      return { accepted: false, reason: "Too many wrong codes. Start pairing again on the laptop." };
    }
    return { accepted: false, reason: "No laptop is waiting with that code." };
  }
  wrongCodes = 0;
  const token = pairDevice(entry.deviceId, entry.name);
  finish(code, { accepted: true, token, name: entry.name });
  console.log(`[PAIRING] paired device=${entry.deviceId} name=${entry.name}`);
  return { accepted: true, name: entry.name };
}

function finish(code: string, ack: AckPayload): void {
  const entry = pending.get(code);
  if (!entry) return;
  clearTimeout(entry.timer);
  pending.delete(code);
  entry.complete(ack);
}
