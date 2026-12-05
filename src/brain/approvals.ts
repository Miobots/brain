import { createHash, randomUUID } from "node:crypto";
import {
  APPROVAL_META_KEY,
  canonicalJson,
  DeviceRole,
  ProtocolDefaults,
  Topics,
  type AckPayload,
  type ApprovalPayload,
  type ApprovalTicket,
  type JsonObject,
  isDesktopApprovalPayload,
} from "@miobots/protocol";
import { approvalDesktops, devices, deviceRoles } from "./devices.ts";
import { sendCommandHandle, type CommandHandle } from "./hub.ts";
import { desktopApprovalEnabled, setDesktopApproval } from "./pairing.ts";
import type { MCPToolPermissionProvider } from "../agents/mcp-agent/tool-executor.ts";
import { killSwitchActive, recordRefusal, recordToolCall } from "./audit.ts";
import { loadState, saveState } from "./state.ts";

/**
 * Asking a human before a laptop action runs (B5.2, B5.3, G2.3, G2.5; BRAIN_DECISIONS 27).
 *
 * The only way to approve is an ACK to `sys.approval` from a connection it was sent to: the hub
 * matches it by corr_id *and* by that connection, so a Heart or an utterance cannot answer. It goes
 * to every app, and to the one laptop the call runs on if that laptop offered `desktop-approval`
 * **and** a human switched desktop approval on for it from the app (BRAIN_DECISIONS 30, 31); no
 * other laptop is asked or can answer. Voice may announce; never approve.
 */

export type ApprovalOutcome =
  | { approved: true; approvedBy: string }
  | { approved: false; reason: string; unanswered?: boolean; by?: string };

/** How long Ganglion may act on a ticket after the tap. */
const TICKET_TTL_MS = 30_000;
const INBOX_LIMIT = 20;

interface InboxItem {
  approvalId: string;
  toolName: string;
  qualifiedName: string;
  args: Record<string, unknown>;
}

const inbox = new Map<string, InboxItem>();
/** `sys.approval` requests still waiting for an answer, so switching a laptop off can withdraw its own. */
const asking = new Set<CommandHandle>();
/** Tickets for inbox items a human has since approved, waiting for the re-run to consume them. */
const preApproved = new Map<string, ApprovalTicket>();
let runLater: ((qualifiedName: string, args: Record<string, unknown>) => Promise<string>) | undefined;
let announceLater: ((text: string) => Promise<void>) | undefined;

const argsDigest = (args: unknown): string => createHash("sha256").update(canonicalJson(args)).digest("hex");
const callKey = (toolName: string, args: unknown): string => `${toolName}\n${argsDigest(args)}`;

/**
 * Every connected app, plus `laptopId` (the laptop the call runs on) if it offered a desktop approval
 * surface and a human switched it on. The laptop's own claim alone counts for nothing.
 */
export function approvers(laptopId?: string): string[] {
  return [...deviceRoles]
    .filter(([id, role]) => devices.has(id) && (role === DeviceRole.SYNAPSE ||
      (role === DeviceRole.GANGLION && id === laptopId && approvalDesktops.has(id) && desktopApprovalEnabled(id))))
    .map(([id]) => id);
}

/**
 * `sys.desktop_approval` from a connection with role `role` (BRAIN_DECISIONS 31). Only an app may
 * switch it. Switching off withdraws every request already put to that laptop, so a late click there
 * counts for nothing; the phone can still answer.
 */
export async function handleDesktopApproval(from: string, role: string | undefined, payload: unknown): Promise<AckPayload> {
  if (role !== DeviceRole.SYNAPSE) return { accepted: false, reason: "Only the app can change who approves." };
  if (!isDesktopApprovalPayload(payload)) return { accepted: false, reason: "Desktop approval needs a device_id and on or off." };
  // "accepted" only once the switch is saved: a restart must not quietly turn a laptop back on.
  let saved = true;
  try {
    if (!(await setDesktopApproval(payload.device_id, payload.enabled, from))) return { accepted: false, reason: "No laptop is paired with that id." };
  } catch (error) {
    saved = false;
    console.warn(`[STATE] desktop approval for ${payload.device_id} not saved: ${error instanceof Error ? error.message : error}`);
  }
  // Off takes effect even unsaved (fail-safe); on never does.
  if (!payload.enabled) for (const handle of asking) if (handle.deviceId === payload.device_id) handle.cancel("desktop approval switched off");
  // ponytail: a console line, not a hash-chained row; the protocol has no AuditEvent for this yet.
  console.log(`[AUDIT] desktop approval ${payload.enabled ? "ON" : "off"} for laptop=${payload.device_id} by=${from}${saved ? "" : " (not saved)"}`);
  if (saved) return { accepted: true };
  return {
    accepted: false,
    reason: payload.enabled
      ? "Could not save the change, so desktop approval stays off. Try again."
      : "Desktop approval is off for now, but the change could not be saved and it would come back on after a Brain restart. Switch it off again.",
  };
}

/** Sends `sys.approval` to every connected app; the first answer wins. */
export function askApps(
  approvalId: string,
  toolName: string,
  args: Record<string, unknown>,
  apps: string[] = approvers(),
  timeoutMs: number = ProtocolDefaults.DEFAULT_APPROVAL_TIMEOUT_MS,
): Promise<ApprovalOutcome> {
  if (apps.length === 0) {
    return Promise.resolve({ approved: false, unanswered: true, reason: "No phone is connected to approve it." });
  }
  const payload: ApprovalPayload = {
    approval_id: approvalId,
    tool_name: toolName,
    args: JSON.parse(JSON.stringify(args)) as JsonObject,
    expires_at: Date.now() + timeoutMs,
  };
  const handles = apps.map((id) => sendCommandHandle(id, Topics.SYS_APPROVAL, payload, `approval-${approvalId}-${id}`, payload.expires_at, { timeoutMs }));
  return new Promise((resolve) => {
    let silent = handles.length;
    for (const handle of handles) {
      asking.add(handle);
      void handle.ack.catch(() => undefined).finally(() => asking.delete(handle));
      handle.ack.then(
        (envelope) => {
          const ack = envelope.payload as AckPayload;
          for (const other of handles) if (other !== handle) other.cancel("answered elsewhere");
          resolve(ack.accepted
            ? { approved: true, approvedBy: handle.deviceId }
            : { approved: false, reason: ack.reason ?? "It was rejected.", by: handle.deviceId });
        },
        () => {
          if (--silent === 0) resolve({ approved: false, unanswered: true, reason: "Nobody answered on the phone in time." });
        },
      );
    }
  });
}

function ticket(approvalId: string, approvedBy: string, toolName: string, args: unknown): ApprovalTicket {
  return {
    approval_id: approvalId,
    approved_by: approvedBy,
    tool: toolName,
    args_sha256: argsDigest(args),
    expires_at: Date.now() + TICKET_TTL_MS,
  };
}

/** "open_app_or_url" + {name: "Spotify"} → "open app or url Spotify", for the robot to say. */
function spoken(toolName: string, args: Record<string, unknown>): string {
  const values = Object.values(args).filter((value) => typeof value === "string" || typeof value === "number");
  return [toolName.replace(/[._]/g, " "), ...values].join(" ");
}

/**
 * Read tools run; Action tools wait for a tap. On approval the call carries a ticket in `_meta`, and
 * Ganglion checks it against the exact arguments. An unanswered request goes to the inbox, never
 * silently away.
 */
export function createApprovalPermissionProvider(options: {
  announce?: (text: string) => Promise<void>;
  /** Reach a phone whose app is closed (BRAIN_DECISIONS 28). Fire-and-forget. */
  notify?: () => Promise<void>;
  ask?: typeof askApps;
  /** Writes the audit row before the call runs (G3.1). If it throws, the call is refused. */
  record?: typeof recordToolCall;
} = {}): MCPToolPermissionProvider {
  const ask = options.ask ?? askApps;
  const record = options.record ?? recordToolCall;
  announceLater = options.announce;

  // Exactly one row per executed call, written first: nothing runs unrecorded.
  const allow = async (toolName: string, args: Record<string, unknown>, ticket?: ApprovalTicket) => {
    try {
      await record(toolName, args, ticket?.approved_by);
    } catch (error) {
      console.warn(`[AUDIT] refused ${toolName}: ${error instanceof Error ? error.message : String(error)}`);
      return { allowed: false as const, code: "audit_unavailable" as const, message: "The audit log can't be written right now, so the laptop wasn't used." };
    }
    return ticket ? { allowed: true as const, meta: { [APPROVAL_META_KEY]: ticket } } : { allowed: true as const };
  };
  // Nothing ran, so a failed write is only logged.
  const refuse = (event: "approval_rejected" | "approval_unanswered", toolName: string, args: Record<string, unknown>, by?: string) =>
    record(toolName, args, by, event).catch((error: Error) => console.warn(`[AUDIT] ${event} not recorded: ${error.message}`));

  return {
    authorize: async ({ tool, arguments: args }) => {
      if (killSwitchActive()) return { allowed: false as const, code: "killswitch" as const, message: "Laptop access is switched off in the app." };
      const toolName = tool.originalName ?? tool.name;
      if (tool.permission === "read") return allow(toolName, args);

      const waiting = preApproved.get(callKey(toolName, args));
      if (waiting) {
        preApproved.delete(callKey(toolName, args));
        return allow(toolName, args, waiting);
      }

      const approvalId = randomUUID();
      void options.announce?.(`I need your OK on your phone to ${spoken(toolName, args)}.`).catch(() => undefined);
      void options.notify?.().catch(() => undefined);
      // Only the laptop this call runs on may answer for it, never another one (BRAIN_DECISIONS 30).
      const outcome = await ask(approvalId, toolName, args, approvers(tool.serverId));
      if (outcome.approved) {
        console.log(`[APPROVAL] approved id=${approvalId} tool=${toolName} by=${outcome.approvedBy}`);
        return allow(toolName, args, ticket(approvalId, outcome.approvedBy, toolName, args));
      }
      if (outcome.unanswered) {
        void refuse("approval_unanswered", toolName, args);
        addToInbox({ approvalId, toolName, qualifiedName: tool.qualifiedName, args });
        return { allowed: false, code: "approval_required", message: `${outcome.reason} It is waiting in the app's inbox.` };
      }
      console.log(`[APPROVAL] rejected id=${approvalId} tool=${toolName}`);
      void refuse("approval_rejected", toolName, args, outcome.by);
      return { allowed: false, code: "approval_rejected", message: outcome.reason };
    },
  };
}

// The inbox survives a Brain restart: a file, or `brain_state` in Postgres (BRAIN_DECISIONS 30).
function persistInbox(): void {
  saveState("approval_inbox", [...inbox.values()]);
}

/** Refills the inbox from storage. Call once at start, after `initState`. */
export function restoreInbox(): void {
  inbox.clear();
  const saved = loadState<InboxItem[]>("approval_inbox");
  for (const item of Array.isArray(saved) ? saved : []) inbox.set(item.approvalId, item);
  if (inbox.size) console.log(`[APPROVAL] ${inbox.size} waiting in the inbox from before the restart`);
}

function addToInbox(item: InboxItem): void {
  inbox.set(item.approvalId, item);
  while (inbox.size > INBOX_LIMIT) inbox.delete(inbox.keys().next().value!);
  persistInbox();
  console.log(`[APPROVAL] unanswered, kept in inbox id=${item.approvalId} tool=${item.toolName}`);
}

/** How the inbox re-runs an approved call. Set once by whoever owns the laptop executor. */
export function setInboxRunner(run: (qualifiedName: string, args: Record<string, unknown>) => Promise<string>): void {
  runLater = run;
}

export function inboxSize(): number {
  return inbox.size;
}

/** The kill switch went on: nothing waiting may run later (B5.6). */
export function clearInbox(): void {
  inbox.clear();
  preApproved.clear();
  persistInbox();
}

/**
 * An app has just connected: ask it again about everything nobody answered (G2.5). Approving runs
 * the exact stored call; rejecting drops it; silence leaves it in the inbox.
 */
export async function deliverInbox(appId: string, ask: typeof askApps = askApps): Promise<void> {
  for (const item of [...inbox.values()]) {
    const outcome = await ask(item.approvalId, item.toolName, item.args, [appId]);
    if (!outcome.approved && outcome.unanswered) continue;
    inbox.delete(item.approvalId);
    persistInbox();
    if (!outcome.approved) {
      void recordRefusal("approval_rejected", item.toolName, item.args, outcome.by);
      continue;
    }
    if (!runLater) continue;
    const key = callKey(item.toolName, item.args);
    preApproved.set(key, ticket(item.approvalId, outcome.approvedBy, item.toolName, item.args));
    const result = await runLater(item.qualifiedName, item.args).catch((error: unknown) => (error instanceof Error ? error.message : String(error)));
    preApproved.delete(key);
    await announceLater?.(result).catch(() => undefined);
  }
}
