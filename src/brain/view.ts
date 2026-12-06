/**
 * The live camera view (SIM.H7, UC-5): the app asks, the Brain decides, the robot serves.
 *
 * An app's `view.request` mints a ticket, hands it to the robot in `view.grant`, and answers the
 * app with where to look (`view`). The pictures never pass through here: the app pulls MJPEG from
 * the robot on the LAN, and the ticket is what the robot checks — the token, not the network path,
 * is the security boundary. Online-only by nature: with no Brain there is nobody to mint a ticket,
 * and the robot serves nothing.
 *
 * The ticket is never logged in full; the hub logs topic and keys, never payloads.
 */

import { randomBytes } from "node:crypto";
import {
    DeviceRole,
    HeartCapabilities,
    isStreamUrl,
    isViewRequestPayload,
    LiveViewDefaults,
    Topics,
    type AckPayload,
    type CapabilityManifestPayload,
    type ViewGrantPayload,
} from "@miobots/protocol";
import { sendCommand } from "./hub.ts";
import { deviceRoles, devices } from "./devices.ts";

/** 24 random bytes: 32 base64url characters, the protocol's minimum — 192 bits. */
export function mintTicket(): string {
    return randomBytes(24).toString("base64url");
}

/** For logs: enough to tell two tickets apart, never enough to use one. */
export function ticketHint(ticket: string): string {
    return `${ticket.slice(0, 4)}…`;
}

/**
 * One ticket per app: asking again while it is unexpired re-grants the same ticket with a later
 * expiry (the robot extends it), so an app spamming `view.request` cannot fill the robot's ticket
 * table and evict everyone else's.
 */
const appTickets = new Map<string, { ticket: string; expires_at: number }>();

/**
 * Answers an app's `view.request`. Every refusal is a sentence the app can show as it is.
 * `appId` is the requesting connection's own device id, from its authenticated hello.
 */
export async function requestView(
    appId: string,
    role: DeviceRole | undefined,
    payload: unknown,
    manifests: ReadonlyMap<string, CapabilityManifestPayload>,
    now: () => number = Date.now,
): Promise<AckPayload> {
    // Only the app may ask: a robot or a laptop holding a ticket to a camera is nobody's intent.
    if (role !== DeviceRole.SYNAPSE) return { accepted: false, reason: "Only the app may ask for the live view." };
    if (!isViewRequestPayload(payload)) return { accepted: false, reason: "Invalid view request." };

    // Only a Heart is ever sent a grant, and only one that is connected now.
    const hearts = [...deviceRoles].filter(([id, r]) => r === DeviceRole.HEART && devices.has(id));
    if (hearts.length === 0) return { accepted: false, reason: "The robot is offline, so there is no camera to show." };
    if (hearts.length > 1) return { accepted: false, reason: "More than one robot is connected; live view needs exactly one." };
    const heartId = hearts[0]![0];

    const camera = manifests.get(heartId)?.capabilities[HeartCapabilities.CAMERA_VIEW];
    if (camera?.state !== "available" && camera?.state !== "degraded") {
        return { accepted: false, reason: camera?.reason ? `The robot's camera is unavailable: ${camera.reason}.` : "The robot has no live camera right now." };
    }

    const held = appTickets.get(appId);
    const grant: ViewGrantPayload = {
        ticket: held && held.expires_at > now() ? held.ticket : mintTicket(),
        app_id: appId,
        expires_at: now() + LiveViewDefaults.TICKET_TTL_MS,
    };
    appTickets.set(appId, { ticket: grant.ticket, expires_at: grant.expires_at });
    let ack: AckPayload;
    try {
        ack = (await sendCommand(heartId, Topics.VIEW_GRANT, grant)).payload as AckPayload;
    } catch {
        return { accepted: false, reason: "The robot did not answer in time." };
    }
    if (ack?.accepted !== true) {
        return { accepted: false, reason: `The robot refused the live view${ack?.reason ? `: ${ack.reason}` : ""}.` };
    }
    if (!isStreamUrl(ack.stream_url)) {
        console.log(`[VIEW] ${heartId} accepted a grant but sent no usable stream_url`);
        return { accepted: false, reason: "The robot did not say where its camera is." };
    }
    console.log(`[VIEW] ${appId} may watch ${heartId} until ${new Date(grant.expires_at).toISOString()} (ticket ${ticketHint(grant.ticket)})`);
    return { accepted: true, view: { url: ack.stream_url, ticket: grant.ticket, expires_at: grant.expires_at } };
}
