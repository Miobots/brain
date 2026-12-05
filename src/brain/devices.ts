import type { WebSocket } from "ws";
import { DeviceRole, encode, Kind, newEnvelope, type SequenceCounter } from "@miobots/protocol";

// Connected Hearts by device_id. Kept out of server.ts so hub/tools/agent can import it
// without evaluating the server (and its listen() side effect).
export const devices = new Map<string, WebSocket>();

/** Roles recorded from the authenticated sys.hello handshake. */
export const deviceRoles = new Map<string, DeviceRole>();
export const deviceGenerations = new Map<string, number>();

/**
 * Laptops whose daemon offered a desktop approval surface (`desktop-approval` in its hello's
 * capabilities; G2.3, BRAIN_DECISIONS 30). They are asked alongside the phone; the first answer wins.
 */
export const DESKTOP_APPROVAL = "desktop-approval";
export const approvalDesktops = new Set<string>();

/**
 * Resolves a connected physical robot using trusted handshake state.
 * Map insertion order is the deterministic tie-breaker when several Hearts are connected.
 */
export function resolveHeartDeviceId(requested?: string): string {
	if (requested !== undefined) {
		const deviceId = requested.trim();
		if (!deviceId || !devices.has(deviceId) || deviceRoles.get(deviceId) !== "heart") {
			throw new Error("Requested Heart device is not connected or authorized");
		}
		return deviceId;
	}

	for (const [deviceId, role] of deviceRoles) {
		if (role === "heart" && devices.has(deviceId)) return deviceId;
	}

	throw new Error("Heart device is not connected or authorized");
}

/**
 * One outbound sequence counter per connected device.
 *
 * ENVELOPE.md §6: "A process holding several connections keeps one counter per connection — a
 * single shared counter makes gap detection meaningless the moment Heart, Synapse and Ganglion
 * are attached at once." Kept alongside `devices` rather than inside it so the change does not
 * ripple through hub.ts, tools.ts and six test files for no behavioural gain.
 */
export const deviceSeq = new Map<string, SequenceCounter>();

/** Sends to every connected app, or only to `onlyTo`, each on its own outbound counter. */
export function sendToApps(topic: string, payload: unknown, onlyTo?: string, kind: Kind = Kind.EVT): void {
	for (const [id, role] of deviceRoles) {
		if (role !== DeviceRole.SYNAPSE || (onlyTo !== undefined && id !== onlyTo)) continue;
		const socket = devices.get(id);
		const seq = deviceSeq.get(id);
		if (!socket || !seq || socket.readyState !== socket.OPEN) continue;
		socket.send(encode(newEnvelope({ kind, topic, payload: payload as never, seq })));
	}
}
