import http from "node:http";
import { WebSocket, WebSocketServer, type RawData } from "ws";
import {
    createAck,
    createWelcomeAck,
    encode,
    Kind,
    Language,
    parse,
    Topics,
    validateHello,
    SequenceCounter,
    ProtocolDefaults,
    DeviceRole,
    HeartCapabilities,
    isNavGotoPayload,
    isPairConfirmPayload,
    isPushTokenPayload,
    isKillSwitchPayload,
    isAuditRequestPayload,
    isPairPayload,
    newEnvelope,
    queuesInOutbox,
    CaptureUpload,
    type AckPayload,
    type HelloPayload,
    type CapabilityManifestPayload,
    type DevicesPayload,
} from "@miobots/protocol";
import { config } from "./config.ts";
import { createHeartbeat, handleAck, handleHeartBeat, sendCommand } from "./hub.ts";
import { deviceCommands } from "./command-store.ts";
import { resetSequence, checkSequence } from "./sequence-tracker.ts";
import { firstDelivery } from "./receipts.ts";
import { handleReminderCommand, isReminderCommand, localTimeLine, onReminderSnapshot, pushWindow, recordFired, reminderView } from "./reminders.ts";
import { runAgentLoop, speakUnspokenReply } from "./agent.ts";
import { approvalDesktops, DESKTOP_APPROVAL, devices, deviceRoles, deviceSeq, resolveHeartDeviceId } from "./devices.ts";
import { deviceGenerations } from "./devices.ts";
import { mcpConnectionManager } from "../agents/mcp-agent/manager.ts";
import type { MCPAuthenticatedPeer } from "../agents/mcp-agent/types.ts";
import { brainManifest } from "./capabilities.ts";
import { cancelPairing, confirmPairing, isPairedToken, listPaired, requestPairing } from "./pairing.ts";
import { clearInbox, deliverInbox, handleDesktopApproval } from "./approvals.ts";
import { auditView, killSwitchActive, setKillSwitch } from "./audit.ts";
import { setPushToken } from "./push.ts";
import { describeSituation, recordBattery, robotSituations } from "./context.ts";
import { deliverAlerts } from "./alerts.ts";
import { appCommand, handleRobotEvent } from "./robot-runs.ts";
import {
    handleNavigationFeedback,
    handleNavigationResult,
} from "./navigation.ts";
import { MCPToolRegistry } from "../agents/mcp-agent/tool-registry.ts";
import { MCPToolExecutor } from "../agents/mcp-agent/tool-executor.ts";
import { createMCPDevPermissionProvider } from "../agents/mcp-agent/dev-permission-provider.ts";
import { MCPAgentRunner } from "../agents/mcp-agent/agent.ts";
import { discoverMCPTools } from "../agents/mcp-agent/tools.ts";
import type { MCPCallOptions, MCPModelRole } from "../agents/mcp-agent/types.ts";
import { speakTool } from "./tools.ts";
import { handleCaptureUpload, memoryReply, recordCapture, recordSighting } from "./memory.ts";
import { requestView } from "./view.ts";

export { devices, deviceSeq };

const mcpDevRegistry = new MCPToolRegistry(mcpConnectionManager);

class LoggingReadOnlyMCPToolExecutor extends MCPToolExecutor {
    override async execute(
        qualifiedName: string,
        argumentsValue: Record<string, unknown>,
        options?: MCPCallOptions & { operation?: string; target?: string },
    ) {
        const startedAt = Date.now();
        console.info(`[MCP DEV] tool started name=${qualifiedName}`);
        try {
            const result = await super.execute(qualifiedName, argumentsValue, options);
            console.info(
                `[MCP DEV] tool finished name=${qualifiedName} ok=${result.ok} ` +
                `code=${result.error?.code ?? "none"} outputBlocks=${result.output.length} ` +
                `durationMs=${Date.now() - startedAt}`,
            );
            return result;
        } catch (error) {
            console.error(
                `[MCP DEV] tool threw name=${qualifiedName} durationMs=${Date.now() - startedAt} ` +
                `error=${error instanceof Error ? error.message : String(error)}`,
            );
            throw error;
        }
    }
}

const mcpDevExecutor = new LoggingReadOnlyMCPToolExecutor(
    mcpDevRegistry,
    mcpConnectionManager,
    {
        permissionProvider: createMCPDevPermissionProvider(process.env.MCP_DEV_ALLOW_FILESYSTEM_ACTIONS === "true"),
        announceScreenCapture: async () => { await speakTool.execute!({ text: "Taking a look at your screen" }); },
    },
);
const mcpDevAgent = new MCPAgentRunner({
    registry: mcpDevRegistry,
    executor: mcpDevExecutor,
    manager: mcpConnectionManager,
});

/**
 * Which registry slot each connection occupies.
 *
 * ENVELOPE.md §8: "`role` is one of heart · synapse · ganglion. It tells the hub which registry
 * slot a connection occupies without inferring it from the device id." The hub read `role` off
 * sys.hello and threw it away, so it had no way to tell a robot from an app.
 */
export { deviceRoles } from "./devices.ts";

/**
 * Last capability manifest seen from each device.
 *
 * The manifest was logged and dropped, so Synapse — which renders its entire UI from it — had no
 * way to receive it at all (TASK_LEDGER.md:500 flags this as blocking I2). Caching also means a
 * freshly-connected app is not blank until the next publish tick.
 */
export const latestManifests = new Map<string, CapabilityManifestPayload>();

/** Sends one envelope to a device on that device's own outbound counter. */
function sendTo<TTopic extends string, TPayload>(
    targetId: string,
    topic: TTopic,
    payload: TPayload,
    kind: Kind = Kind.EVT,
): void {
    const target = devices.get(targetId);
    const targetSeq = deviceSeq.get(targetId);
    if (!target || !targetSeq || target.readyState !== target.OPEN) return;

    target.send(
        encode(
            newEnvelope({
                kind,
                topic,
                payload: payload as never,
                seq: targetSeq,
            }),
        ),
    );
}

const latestRobotTelemetry = new Map<string, { sourceId: string; payload: unknown; atMs: number }>();

function relayRobotTelemetry(sourceId: string, topic: string, payload: unknown): void {
    latestRobotTelemetry.set(topic, { sourceId, payload, atMs: Date.now() });
    for (const [id, role] of deviceRoles) {
        if (role === DeviceRole.SYNAPSE) sendTo(id, topic, payload, Kind.TELEM);
    }
}

/** The paired laptops and whether each is connected (`sys.devices`). One app, or every app. */
export function relayDevicesToApps(onlyTo?: string): void {
    const payload: DevicesPayload = {
        devices: listPaired().map((device) => ({
            ...device,
            online: devices.has(device.device_id) && deviceRoles.get(device.device_id) === DeviceRole.GANGLION,
        })),
        killswitch_active: killSwitchActive(),
    };
    for (const [id, role] of deviceRoles) {
        if (role === DeviceRole.SYNAPSE && (!onlyTo || id === onlyTo)) sendTo(id, Topics.SYS_DEVICES, payload);
    }
}

// Every reminder change and firing goes to every connected app as one snapshot (S3.1).
onReminderSnapshot((view) => {
    for (const [id, role] of deviceRoles) if (role === DeviceRole.SYNAPSE) sendTo(id, Topics.REMINDER_SNAPSHOT, view);
});

/** Forwards a manifest to every connected app. Heart publishes it; Synapse renders it. */
export function relayManifestToApps(payload: CapabilityManifestPayload): void {
    for (const [id, role] of deviceRoles) {
        if (role === DeviceRole.SYNAPSE) {
            sendTo(id, Topics.CAP_MANIFEST, payload);
        }
    }
}

/**
 * The Brain publishes its own half on the same 10 s tick as the Heart's (BRAIN_DECISIONS 23). The
 * app treats a half as fresh only while it keeps arriving, so this timer is what "the Brain is up"
 * means to it.
 */
export const brainManifestTimer = setInterval(
    () => relayManifestToApps(brainManifest(deviceRoles.values())),
    ProtocolDefaults.CAP_MANIFEST_INTERVAL_MS,
);
brainManifestTimer.unref?.();

export const httpServer = http.createServer((req, res) => {
    res.setHeader("Content-Type", "application/json");

    if (req.method === "PUT" && req.url?.startsWith(CaptureUpload.PATH_PREFIX)) {
        return void handleCaptureUpload(req, res).catch((error: unknown) => console.log(`[MEMORY] upload handler: ${String(error)}`));
    }

    if (req.method === "POST" && req.url === "/dev/mcp-agent") {
        const token = process.env.MCP_DEV_HTTP_TOKEN;
        if (!token) {
            res.writeHead(503);
            res.end(JSON.stringify({ error: "MCP_DEV_HTTP_TOKEN is required" }));
            return;
        }
        if (req.headers.authorization !== `Bearer ${token}`) {
            res.writeHead(401);
            res.end(JSON.stringify({ error: "Unauthorized" }));
            return;
        }
        let body = "";
        let bodyLength = 0;
        let tooLarge = false;

        req.on("data", (chunk: Buffer) => {
            bodyLength += chunk.length;
            if (bodyLength > config.max_message_size) {
                tooLarge = true;
                res.writeHead(413);
                res.end(JSON.stringify({ error: "Payload too large" }));
                req.destroy();
                return;
            }
            body += chunk.toString("utf-8");
        });

        req.on("end", async () => {
            if (tooLarge) return;
            const badRequest = (error: string) => {
                res.writeHead(400);
                res.end(JSON.stringify({ error }));
            };

            let parsed: unknown;
            try {
                parsed = JSON.parse(body || "{}");
            } catch {
                return badRequest("Malformed JSON body");
            }
            if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
                return badRequest("Body must be a JSON object");
            }

            const input = parsed as Record<string, unknown>;
            const instruction = input.instruction;
            const serverId = input.server_id;
            const modelRole = input.model_role ?? "fast";
            const maxIterations = input.max_iterations;
            const modelRoles: MCPModelRole[] = ["orchestrator", "vision", "fast", "reasoning"];

            if (typeof instruction !== "string" || instruction.trim().length === 0) {
                return badRequest("Missing or invalid 'instruction' field");
            }
            if (serverId !== undefined && (typeof serverId !== "string" || serverId.trim().length === 0)) {
                return badRequest("'server_id' must be a non-empty string when provided");
            }
            if (typeof modelRole !== "string" || !modelRoles.includes(modelRole as MCPModelRole)) {
                return badRequest("'model_role' must be orchestrator, vision, fast, or reasoning");
            }
            if (maxIterations !== undefined &&
                (typeof maxIterations !== "number" || !Number.isInteger(maxIterations) || maxIterations < 1 || maxIterations > 5)) {
                return badRequest("'max_iterations' must be an integer from 1 to 5");
            }

            const serverIds = typeof serverId === "string" ? [serverId.trim()] : undefined;
            const connectedServers = mcpConnectionManager.getReadyServers();
            const availableTools = serverIds
                ? serverIds.flatMap((id) => mcpConnectionManager.getAvailableTools(id))
                : mcpConnectionManager.getAvailableTools();
            const selectedTools = availableTools.filter((tool) => !serverIds || serverIds.includes(tool.serverId));
            const taskId = crypto.randomUUID();
            const startedAt = Date.now();

            console.info(
                `[MCP DEV] request started task=${taskId} modelRole=${modelRole} ` +
                `servers=${connectedServers.map((server) => server.id).join(",") || "none"} ` +
                `selectedTools=${selectedTools.length}`,
            );
            for (const tool of selectedTools) {
                console.info(`[MCP DEV] tool available name=${tool.qualifiedName} permission=${tool.permission ?? "unknown"}`);
            }

            if (selectedTools.length === 0) {
                console.warn(`[MCP DEV] request unavailable task=${taskId} reason=no_available_mcp_tools`);
                res.writeHead(503);
                res.end(JSON.stringify({
                    error: serverIds
                        ? `No available MCP tools for server '${serverIds[0]}'.`
                        : "No MCP tools are currently available; connect a Ganglion server first.",
                    connectedServers: connectedServers.map((server) => ({ id: server.id, name: server.name })),
                }));
                return;
            }

            try {
                const result = await mcpDevAgent.execute({
                    instruction: instruction.trim(),
                    taskId,
                    serverIds,
                }, {
                    modelRole: modelRole as MCPModelRole,
                    ...(maxIterations ? { budget: { maxIterations } } : {}),
                });
                console.info(
                    `[MCP DEV] request finished task=${taskId} status=${result.status} ` +
                    `iterations=${result.iterations} modelCalls=${result.modelCalls} mcpCalls=${result.mcpCalls} ` +
                    `toolNames=${result.toolCalls.map((call) => call.toolName).join(",") || "none"} ` +
                    `errorCodes=${result.errors.map((error) => error.code).join(",") || "none"} ` +
                    `durationMs=${Date.now() - startedAt}`,
                );
                res.writeHead(result.status === "completed" ? 200 : 502);
                res.end(JSON.stringify(result));
            } catch (error) {
                const message = error instanceof Error ? error.message : String(error);
                console.error(`[MCP DEV] request threw task=${taskId} durationMs=${Date.now() - startedAt} error=${message}`);
                res.writeHead(500);
                res.end(JSON.stringify({ error: message, taskId }));
            }
        });
        return;
    }

    if (req.method === "POST" && req.url === "/dev/utterance") {
        let body = "";
        let bodyLength = 0;

        req.on("data", (chunk: Buffer) => {
            bodyLength += chunk.length;
            if (bodyLength > config.max_message_size) {
                res.writeHead(413);
                res.end(JSON.stringify({ error: "Payload too large", status: "error" }));
                req.destroy();
                return;
            }
            body += chunk.toString("utf-8");
        });

        req.on("end", async () => {
            const badRequest = (error: string) => {
                res.writeHead(400);
                res.end(JSON.stringify({ error, status: "error" }));
            };

            let parsed: unknown;
            try {
                parsed = JSON.parse(body || "{}");
            } catch {
                return badRequest("Malformed JSON body");
            }
            if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
                return badRequest("Body must be a JSON object");
            }
            const { text, device_id, session_id, user_id } = parsed as Record<string, unknown>;

            if (typeof text !== "string" || text.trim().length === 0) {
                return badRequest("Missing or invalid 'text' field");
            }
            for (const [field, value] of Object.entries({ device_id, session_id, user_id })) {
                if (value !== undefined && typeof value !== "string") {
                    return badRequest(`'${field}' must be a string`);
                }
            }

            const sessionId = session_id as string | undefined;
            const userId = user_id as string | undefined;

            try {
                const targetDeviceId = resolveHeartDeviceId(device_id as string | undefined);
                // "Where is X?" is answered from memory rows alone: zero rows, zero model calls (B3.4).
                const response = await memoryReply(text.trim()) ?? await runAgentLoop({
                    text: text.trim(),
                    deviceId: targetDeviceId,
                    situation: describeSituation(robotSituations.get(targetDeviceId), {
                        // A manifest kept from a robot that has since gone would claim it can still drive.
                        robot: devices.has(targetDeviceId) ? latestManifests.get(targetDeviceId) : undefined,
                        brain: brainManifest(deviceRoles.values()),
                    }) + "\n" + localTimeLine(),
                    sessionId,
                    userId,
                });
                await speakUnspokenReply(response, async (args) => { await speakTool.execute!({ ...args, device_id: targetDeviceId }); });

                const isTimeout = response.error?.includes("timed out") ?? false;
                res.writeHead(response.ok ? 200 : isTimeout ? 504 : 500);
                res.end(JSON.stringify(response));
            } catch (err: unknown) {
                const errorMessage = err instanceof Error ? err.message : String(err);
                const unavailable = errorMessage.includes("Heart device");
                res.writeHead(unavailable ? 503 : 500);
                res.end(
                    JSON.stringify({
                        status: "error",
                        error: errorMessage,
                    })
                );
            }
        });
        return;
    }

    if (req.method === "POST" && req.url === "/dev/speak") {
        let body = "";
        let bodyLength = 0;

        req.on("data", (chunk: Buffer) => {
            bodyLength += chunk.length;
            if (bodyLength > config.max_message_size) {
                res.writeHead(413);
                res.end(JSON.stringify({ error: "Payload too large", status: "error" }));
                req.destroy();
                return;
            }
            body += chunk.toString("utf-8");
        });

        req.on("end", async () => {
            try {
                const parsed = JSON.parse(body || "{}");
                if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
                    res.writeHead(400);
                    res.end(JSON.stringify({ error: "Body must be a JSON object", status: "error" }));
                    return;
                }
                const text = parsed.text;
                const lang = parsed.lang ?? Language.EN;
                const priority = parsed.priority ?? "normal";
                if (typeof text !== "string" || text.trim().length === 0) {
                    res.writeHead(400);
                    res.end(JSON.stringify({ error: "Missing or invalid 'text' field", status: "error" }));
                    return;
                }
                if (parsed.device_id !== undefined && typeof parsed.device_id !== "string") {
                    res.writeHead(400);
                    res.end(JSON.stringify({ error: "'device_id' must be a string", status: "error" }));
                    return;
                }
                const targetDeviceId = resolveHeartDeviceId(
                    typeof parsed.device_id === "string" ? parsed.device_id : undefined,
                );

                const ack = await sendCommand(targetDeviceId, Topics.VOICE_SPEAK, {
                    text,
                    lang,
                    priority,
                });

                res.writeHead(200);
                res.end(
                    JSON.stringify({
                        status: "acknowledged",
                        ack,
                    })
                );
            } catch (err: unknown) {
                const errorMessage = err instanceof Error ? err.message : String(err);
                const isTimeout = errorMessage.includes("timed out");
                res.writeHead(isTimeout ? 504 : errorMessage.includes("Heart device") ? 503 : 500);
                res.end(
                    JSON.stringify({
                        status: "error",
                        error: errorMessage,
                    })
                );
            }
        });
        return;
    }

    if (req.method === "GET" && req.url === "/health") {
        res.writeHead(200);
        res.end(
            JSON.stringify({
                status: "ok",
                connected_devices: Array.from(devices.keys()),
            })
        );
        return;
    }

    res.writeHead(404);
    res.end(JSON.stringify({ error: "Not found" }));
});

let mcpSmokeTestStarted = false;


async function runMcpSmokeTest(deviceId: string): Promise<void> {
    if (process.env.MCP_SMOKE_TEST !== "1" || mcpSmokeTestStarted) {
        return;
    }

    mcpSmokeTestStarted = true;

    const discoveredTools = discoverMCPTools(mcpDevRegistry, mcpConnectionManager, [deviceId]);

    console.log("\n[MCP SMOKE TEST] Discovered tools:");
    for (const tool of discoveredTools) {
        console.log(`  - ${tool.name} (${tool.qualifiedName})`);
    }

    const statusTool = discoveredTools.find(
        (tool) => tool.name === "system.get_status",
    );

    const screenshotTool = discoveredTools.find(
        (tool) => tool.name === "screen.get_screenshot",
    );

    try {
        // Test 1: System status
        if (statusTool) {
            console.log(`\n[MCP SMOKE TEST] Calling ${statusTool.qualifiedName}...`);

            const result = await mcpDevExecutor.execute(statusTool.qualifiedName, {});

            console.log("\n[MCP SMOKE TEST] System status result:");
            console.dir(result, { depth: null });

            console.log(
                result.ok
                    ? "\n[MCP SMOKE TEST] SYSTEM STATUS SUCCESS"
                    : "\n[MCP SMOKE TEST] SYSTEM STATUS FAILED",
            );
        } else {
            console.error("[MCP SMOKE TEST] system.get_status was not discovered.");
        }

        // Test 2: Screenshot
        if (screenshotTool && [...deviceRoles.values()].includes(DeviceRole.HEART)) {
            console.log(`\n[MCP SMOKE TEST] Calling ${screenshotTool.qualifiedName}...`);

            const result = await mcpDevExecutor.execute(
                screenshotTool.qualifiedName,
                { interactive: true },
            );
            console.log("[MCP DEBUG] Result keys:", Object.keys(result));

            console.log("\n[MCP SMOKE TEST] Screenshot result:");

            if (result.ok) {
                console.log("  Screenshot tool executed successfully.");
                console.dir(result.output, { depth: 2 });
            } else {
                 console.error("[MCP SMOKE TEST] Screenshot execution failed:");
                 console.dir(result, { depth: null });
            }
        } else if (!screenshotTool) {
            console.error("[MCP SMOKE TEST] screen.get_screenshot was not discovered.");
        } else {
            console.log("[MCP SMOKE TEST] Screenshot skipped: Heart is needed to announce capture.");
        }
    } catch (error) {
        console.error("[MCP SMOKE TEST] Error:", error);
    }
}

export const wss = new WebSocketServer({
    server: httpServer,
    path: "/ws",
});

wss.on("connection", (ws) => {
    let deviceId: string | undefined;
    let generation = 0;
    /** Set while this socket is an unpaired laptop waiting for its code to be typed. */
    let waitingPairCode: string | undefined;
    // Created per socket, before the handshake: even a rejection ACK counts on this connection.
    const outboundSeq = new SequenceCounter();

    // ENVELOPE.md §8: heartbeats flow both directions every 5 s, and three missed beats mean the
    // link is dead. The Brain previously did neither — it only echoed, so a device that stopped
    // talking while holding the socket open stayed registered and kept receiving commands that
    // could never be ACKed.
    let lastBeatFromDeviceMs = Date.now();
    let heartbeatTimer: ReturnType<typeof setInterval> | undefined;

    function stopHeartbeat(): void {
        if (heartbeatTimer) {
            clearInterval(heartbeatTimer);
            heartbeatTimer = undefined;
        }
    }

    function startHeartbeat(): void {
        stopHeartbeat();
        lastBeatFromDeviceMs = Date.now();

        heartbeatTimer = setInterval(() => {
            if (ws.readyState !== ws.OPEN) {
                stopHeartbeat();
                return;
            }

            ws.send(encode(createHeartbeat(outboundSeq)));

            const silentFor = Date.now() - lastBeatFromDeviceMs;
            if (silentFor >= ProtocolDefaults.HEARTBEAT_TIMEOUT_MS) {
                console.log(
                    `[SERVER] Dead link: no heartbeat from ${deviceId} for ` +
                    `${(silentFor / 1000).toFixed(1)}s ` +
                    `(>= ${ProtocolDefaults.HEARTBEAT_MISSED_THRESHOLD} missed beats). Closing.`
                );
                stopHeartbeat();
                ws.close();
            }
        }, ProtocolDefaults.HEARTBEAT_INTERVAL_MS);
        heartbeatTimer.unref?.();
    }

    ws.on("message", (rawdata: RawData) => {
        const byteLength = Buffer.isBuffer(rawdata)
            ? rawdata.byteLength
            : typeof rawdata === "string"
            ? Buffer.byteLength(rawdata)
            : Array.isArray(rawdata)
            ? rawdata.reduce((acc, chunk) => acc + chunk.byteLength, 0)
            : rawdata.byteLength;

        if (byteLength > config.max_message_size) {
            console.log(
                `[SERVER] Message exceeds maximum size ${config.max_message_size} bytes`
            );
            return;
        }

        const parseData = typeof rawdata === "string"
            ? rawdata
            : Buffer.isBuffer(rawdata)
            ? rawdata
            : Array.isArray(rawdata)
            ? Buffer.concat(rawdata)
            : Buffer.from(rawdata);
        const brainData = parse(parseData);
        if (!brainData.success) {
            console.log(`[SERVER] Error: ${brainData.error}`);
            return;
        }

        const envelope = brainData.data;

        if (deviceId && (devices.get(deviceId) !== ws || deviceGenerations.get(deviceId) !== generation)) {
            console.log(`[SERVER] Ignoring message from stale connection device=${deviceId}`);
            return;
        }

        // ENVELOPE.md §6: "Past it, the receiver rejects with reason `expired` and logs it."
        // Dropping it silently left the sender waiting for an ACK that was never coming, which
        // reads as a timeout rather than as the refusal it actually is.
        if (envelope.expires_at && Date.now() >= envelope.expires_at) {
            console.log(
                `[SERVER] Expired command received: topic=${envelope.topic} corr_id=${envelope.corr_id}`
            );
            ws.send(
                encode(
                    createAck(
                        envelope,
                        { accepted: false, reason: "expired" },
                        outboundSeq
                    )
                )
            );
            return;
        }

        if (envelope.kind === Kind.CMD && envelope.topic === Topics.SYS_PAIR) {
            // Only an unauthenticated socket may ask to be paired, and only once.
            if (deviceId || waitingPairCode) return;
            const request = envelope.payload;
            const answer = (ack: AckPayload) => {
                if (ws.readyState === WebSocket.OPEN) ws.send(encode(createAck(envelope, ack, outboundSeq)));
                ws.close();
            };
            if (!isPairPayload(request) || request.protocol_version !== ProtocolDefaults.PROTOCOL_VERSION) {
                answer({ accepted: false, reason: "Invalid pairing request." });
                return;
            }
            const refusal = requestPairing(request.code, {
                deviceId: request.device_id,
                name: request.name,
                complete: (ack) => {
                    waitingPairCode = undefined;
                    answer(ack);
                },
            });
            if (refusal) answer(refusal);
            else waitingPairCode = request.code;
            return;
        }

        if (envelope.topic === Topics.SYS_HELLO) {
            const validation = validateHello(envelope.payload);
            if (!validation.valid) {
                const badWelcome = createWelcomeAck(envelope, {
                    accepted: false,
                    reason: "invalid payload",
                    seq: outboundSeq,
                });
                ws.send(encode(badWelcome));
                console.log(
                    `[SERVER] Invalid hello: ${validation.error} closing client`
                );
                ws.close();
                return;
            }

            const hello = envelope.payload as HelloPayload;
            if (!Object.values(DeviceRole).includes(hello.role)) {
                ws.send(encode(createWelcomeAck(envelope, {
                    accepted: false,
                    reason: "invalid device role",
                    seq: outboundSeq,
                })));
                ws.close();
                return;
            }
            // A laptop is admitted by its own paired token, never by the shared dev token (G0.2).
            const tokenAccepted = hello.role === DeviceRole.GANGLION
                ? isPairedToken(hello.device_id, hello.token)
                : hello.token === config.devToken;
            if (!tokenAccepted) {
                const badWelcome = createWelcomeAck(envelope, {
                    accepted: false,
                    reason: "Unauthenticated token",
                    seq: outboundSeq,
                });
                ws.send(encode(badWelcome));
                console.log(`[SERVER] BAD DEV_TOKEN closing client`);
                ws.close();
                return;
            }
            // While the app's kill switch is on, no laptop gets in (B5.6). Its daemon keeps retrying.
            if (hello.role === DeviceRole.GANGLION && killSwitchActive()) {
                ws.send(encode(createWelcomeAck(envelope, { accepted: false, reason: "Laptop access is switched off in the app.", seq: outboundSeq })));
                console.log(`[SERVER] kill switch on: refused laptop ${hello.device_id}`);
                ws.close();
                return;
            }

            deviceId = hello.device_id;
            generation = (deviceGenerations.get(deviceId) ?? 0) + 1;
            const previousSocket = devices.get(deviceId);
            resetSequence(deviceId);
            if (previousSocket && previousSocket !== ws) {
                previousSocket.close();
            }
            devices.set(deviceId, ws);
            deviceSeq.set(deviceId, outboundSeq);
            deviceRoles.set(deviceId, hello.role);
            if (hello.role === DeviceRole.GANGLION && Array.isArray(hello.capabilities) && hello.capabilities.includes(DESKTOP_APPROVAL)) approvalDesktops.add(deviceId);
            else approvalDesktops.delete(deviceId);
            deviceGenerations.set(deviceId, generation);
            if (!deviceCommands.has(deviceId)) {
                deviceCommands.set(deviceId, new Map());
            }

            console.log(`[SERVER] Device authenticated: ${deviceId}`);
            const welcome = createWelcomeAck(envelope, { accepted: true, seq: outboundSeq });
            ws.send(encode(welcome));
            console.log(`[SERVER] welcome Ack Sent`);
            startHeartbeat();
if (hello.role === DeviceRole.GANGLION) {
    if (!deviceId) {
        console.error("[SERVER] Cannot attach MCP: missing device ID");
        return;
    }

    // Capture the validated ID for asynchronous callbacks.
    const authenticatedDeviceId: string = deviceId;

    const peer: MCPAuthenticatedPeer = {
        deviceId: authenticatedDeviceId,
        socket: ws,
        generation,
    };

    relayDevicesToApps();
    void mcpConnectionManager.attach(peer)
        .then(async () => {
            console.log(`[SERVER] MCP ready device=${authenticatedDeviceId}`);
            await runMcpSmokeTest(authenticatedDeviceId);
        })
        .catch((error: unknown) => {
            console.log(
                `[SERVER] MCP attach failed device=${authenticatedDeviceId} reason=${
                    error instanceof Error ? error.message : "unknown"
                }`,
            );
        });
}

// Keep the SYNAPSE manifest replay logic here, outside the GANGLION block.

            // An app that has just connected should not stare at a blank screen until the next
            // publish tick, so replay what we already know.
            // Only devices still connected: replaying a robot that has since gone would stamp it
            // fresh on the app, and the app would show it as available for three ticks.
            // A robot that has just connected gets the next 72 h of reminders (B4.2): the whole
            // window, which replaces whatever it held.
            if (hello.role === DeviceRole.HEART) void pushWindow(deviceId);

            if (hello.role === DeviceRole.SYNAPSE) {
                for (const [sourceId, cached] of latestManifests) {
                    if (devices.has(sourceId)) sendTo(deviceId, Topics.CAP_MANIFEST, cached);
                }
                sendTo(deviceId, Topics.CAP_MANIFEST, brainManifest(deviceRoles.values()));
                relayDevicesToApps(deviceId);
                const appId = deviceId;
                void reminderView().then((view) => sendTo(appId, Topics.REMINDER_SNAPSHOT, view), () => undefined);
                // Approvals nobody answered wait here, not silently cancelled (G2.5).
                void deliverInbox(deviceId);
                deliverAlerts(deviceId);
                for (const [topic, cached] of latestRobotTelemetry) {
                    if (devices.has(cached.sourceId) && Date.now() - cached.atMs < 30_000) {
                        sendTo(deviceId, topic, cached.payload, Kind.TELEM);
                    }
                }
            }
        }

        if (!deviceId) {
            console.log(`[SERVER] Message received before authentication`);
            return;
        }

        if (devices.get(deviceId) !== ws || deviceGenerations.get(deviceId) !== generation) {
            console.log(`[SERVER] Ignoring message from stale connection device=${deviceId}`);
            return;
        }

        if (!checkSequence(deviceId, envelope.seq, envelope.kind)) {
            return;
        }

        // The sender keeps this event until we confirm it (ENVELOPE §8). A copy we already hold
        // came again because its receipt was lost with the link: confirm it, but act on it once.
        // sched.fired is exempt: it is confirmed only once stored, and storing it twice is harmless.
        const confirm = queuesInOutbox(envelope.kind, envelope.topic);
        const isFiring = envelope.kind === Kind.EVT && envelope.topic === Topics.SCHED_FIRED;
        // Memory events too: stored idempotently, then confirmed, so a failed store is retried by the robot.
        const isMemory = envelope.kind === Kind.EVT && (envelope.topic === Topics.OBS_CAPTURE || envelope.topic === Topics.OBS_SIGHTING);
        if (confirm && !isFiring && !isMemory && !firstDelivery(envelope.msg_id)) {
            sendTo(deviceId, Topics.SYS_RECEIPT, { msg_ids: [envelope.msg_id] }, Kind.ACK);
            return;
        }

        if (envelope.kind === Kind.ACK) {
            handleAck(envelope, { deviceId, socket: ws });
        }
        if (envelope.kind === Kind.EVT &&
            (envelope.topic === Topics.MCP_RESPONSE || envelope.topic === Topics.MCP_NOTIFICATION)) {
            if (deviceRoles.get(deviceId) === DeviceRole.GANGLION) {
                mcpConnectionManager.handleEnvelope({ deviceId, socket: ws, generation }, envelope);
            }
        }
        if (envelope.kind === Kind.CMD && envelope.topic === Topics.MCP_REQUEST) {
            if (deviceRoles.get(deviceId) === DeviceRole.GANGLION) {
                mcpConnectionManager.rejectServerRequest({ deviceId, socket: ws, generation }, envelope, outboundSeq.next());
            }
        }
        if (envelope.kind === Kind.EVT && envelope.topic === Topics.SYS_HEARTBEAT) {
            // Liveness is recorded, not answered. The outbound beat is on its own timer.
            if (handleHeartBeat(envelope)) {
                lastBeatFromDeviceMs = Date.now();
            }
        }
        if (envelope.kind === Kind.EVT && envelope.topic === Topics.CAP_MANIFEST) {
            const manifest = envelope.payload as CapabilityManifestPayload;
            console.log(
                `[SERVER] Capability manifest received from ${deviceId}:`,
                JSON.stringify(manifest)
            );
            latestManifests.set(deviceId, manifest);
            relayManifestToApps(manifest);
        }
        if (deviceRoles.get(deviceId) === DeviceRole.SYNAPSE && envelope.kind === Kind.CMD && envelope.topic === Topics.SYS_PAIR_CONFIRM) {
            const response: AckPayload = isPairConfirmPayload(envelope.payload)
                ? confirmPairing(envelope.payload.code)
                : { accepted: false, reason: "A pairing code is six digits." };
            ws.send(encode(createAck(envelope, response, outboundSeq)));
            if (response.accepted) relayDevicesToApps();
        }
        if (deviceRoles.get(deviceId) === DeviceRole.SYNAPSE && envelope.kind === Kind.CMD && envelope.topic === Topics.SYS_PUSH_TOKEN) {
            const payload = envelope.payload;
            if (isPushTokenPayload(payload)) setPushToken(deviceId, payload);
            const response: AckPayload = isPushTokenPayload(payload) ? { accepted: true } : { accepted: false, reason: "Not an Expo push token." };
            ws.send(encode(createAck(envelope, response, outboundSeq)));
        }
        if (deviceRoles.get(deviceId) === DeviceRole.SYNAPSE && envelope.kind === Kind.CMD && envelope.topic === Topics.SYS_KILLSWITCH) {
            const from = deviceId;
            void (async () => {
                const payload = envelope.payload;
                const response: AckPayload = isKillSwitchPayload(payload)
                    ? await setKillSwitch(payload.active, from)
                    : { accepted: false, reason: "The kill switch is on or off." };
                if (isKillSwitchPayload(payload) && payload.active && response.accepted) {
                    clearInbox();
                    for (const [id, role] of deviceRoles) if (role === DeviceRole.GANGLION) devices.get(id)?.close();
                }
                ws.send(encode(createAck(envelope, response, outboundSeq)));
                relayDevicesToApps();
            })();
        }
        if (envelope.kind === Kind.CMD && envelope.topic === Topics.SYS_DESKTOP_APPROVAL) {
            const from = deviceId;
            void handleDesktopApproval(from, deviceRoles.get(from), envelope.payload).then((response) => {
                if (devices.get(from) === ws && deviceGenerations.get(from) === generation) ws.send(encode(createAck(envelope, response, outboundSeq)));
                relayDevicesToApps(); // also after an unsaved off: the app shows what is in force
            });
        }
        if (deviceRoles.get(deviceId) === DeviceRole.SYNAPSE && envelope.kind === Kind.CMD && envelope.topic === Topics.SYS_AUDIT) {
            void (async () => {
                let response: AckPayload;
                try {
                    if (!isAuditRequestPayload(envelope.payload)) throw new Error("Invalid audit request.");
                    response = { accepted: true, audit: await auditView(envelope.payload.limit) };
                } catch (error) {
                    response = { accepted: false, reason: error instanceof Error ? error.message : "The activity log is unavailable." };
                }
                ws.send(encode(createAck(envelope, response, outboundSeq)));
            })();
        }
        if (deviceRoles.get(deviceId) === DeviceRole.SYNAPSE && envelope.kind === Kind.CMD && envelope.topic === Topics.NAV_GOTO) {
            void (async () => {
                let response: AckPayload;
                try {
                    if (!isNavGotoPayload(envelope.payload)) {
                        response = { accepted: false, reason: "Invalid navigation goal." };
                    } else {
                        const connectedHearts = [...deviceRoles].filter(([id, role]) => role === DeviceRole.HEART && devices.has(id));
                        if (connectedHearts.length !== 1) throw new Error("Exactly one robot must be connected for map navigation.");
                        const heartId = resolveHeartDeviceId();
                        const driving = latestManifests.get(heartId)?.capabilities[HeartCapabilities.DRIVING];
                        if (driving?.state !== "available") {
                            response = { accepted: false, reason: "Robot driving is unavailable right now." };
                        } else {
                            const ack = await sendCommand(heartId, Topics.NAV_GOTO, envelope.payload, envelope.idem_key, envelope.expires_at);
                            response = ack.payload as AckPayload;
                        }
                    }
                } catch (error) {
                    response = { accepted: false, reason: error instanceof Error ? error.message : "Navigation failed." };
                }
                if (devices.get(deviceId) === ws && deviceGenerations.get(deviceId) === generation) {
                    ws.send(encode(createAck(envelope, response, outboundSeq)));
                }
            })();
        }
        // Live view (SIM.H7): only an app may ask, and only a Heart is ever sent the grant (view.ts).
        if (envelope.kind === Kind.CMD && envelope.topic === Topics.VIEW_REQUEST) {
            const from = deviceId;
            void requestView(from, deviceRoles.get(from), envelope.payload, latestManifests).then((response) => {
                if (devices.get(from) === ws && deviceGenerations.get(from) === generation) ws.send(encode(createAck(envelope, response, outboundSeq)));
            });
        }
        if (envelope.kind === Kind.CMD && isReminderCommand(envelope.topic)) {
            const from = deviceId;
            void handleReminderCommand(deviceRoles.get(from), envelope.topic, envelope.payload).then((response) => {
                if (devices.get(from) === ws && deviceGenerations.get(from) === generation) ws.send(encode(createAck(envelope, response, outboundSeq)));
            });
        }
        if (deviceRoles.get(deviceId) === DeviceRole.HEART && envelope.kind === Kind.TELEM &&
            (envelope.topic === Topics.MAP_SNAPSHOT || envelope.topic === Topics.STATE_POSE || envelope.topic === Topics.STATE_BATTERY)) {
            relayRobotTelemetry(deviceId, envelope.topic, envelope.payload);
        }
        if (envelope.kind === Kind.TELEM && envelope.topic === Topics.STATE_BATTERY) {
            if (!recordBattery(deviceId, envelope.payload)) console.log("[SERVER] Invalid state.battery payload");
        }
        // Docking, patrol and alerts (S4): from the robot, its events; from an app, its commands.
        if (deviceRoles.get(deviceId) === DeviceRole.HEART && envelope.kind === Kind.EVT) handleRobotEvent(deviceId, envelope);
        const runAnswer = deviceRoles.get(deviceId) === DeviceRole.SYNAPSE && envelope.kind === Kind.CMD ? appCommand(deviceId, envelope) : undefined;
        const appId = deviceId;
        if (runAnswer) void runAnswer.then((ack) => { if (devices.get(appId) === ws) ws.send(encode(createAck(envelope, ack, outboundSeq))); });
        if (envelope.kind === Kind.EVT && envelope.topic === Topics.NAV_FEEDBACK) {
            handleNavigationFeedback(deviceId, envelope);
        }
        if (envelope.kind === Kind.EVT && envelope.topic === Topics.NAV_RESULT) {
            handleNavigationResult(deviceId, envelope);
        }
        // A reminder the robot announced (B4.3). Every copy, re-sent ones included, is stored before
        // it is confirmed, because the receipt lets the robot delete its only copy; recordFiring is
        // idempotent, so a copy that arrives while the first is still being stored is safe.
        if (isFiring) {
            if (deviceRoles.get(deviceId) !== DeviceRole.HEART) {
                console.log(`[SERVER] Ignoring sched.fired from non-Heart device=${deviceId}`);
                return;
            }
            const msgId = envelope.msg_id;
            const from = deviceId;
            void recordFired(from, envelope.payload, envelope.t_wall_ms).then((stored) => {
                if (stored) sendTo(from, Topics.SYS_RECEIPT, { msg_ids: [msgId] }, Kind.ACK);
            });
            return;
        }
        if (isMemory) {
            if (deviceRoles.get(deviceId) !== DeviceRole.HEART) return;
            const [msgId, from] = [envelope.msg_id, deviceId];
            const stored = envelope.topic === Topics.OBS_CAPTURE
                ? recordCapture(from, envelope.payload, envelope.t_wall_ms)
                : recordSighting(from, msgId, envelope.payload, envelope.t_wall_ms);
            void stored.then((ok) => { if (ok) sendTo(from, Topics.SYS_RECEIPT, { msg_ids: [msgId] }, Kind.ACK); });
            return;
        }
        // Only after it has been handled: a receipt is what lets the sender delete it.
        if (confirm) sendTo(deviceId, Topics.SYS_RECEIPT, { msg_ids: [envelope.msg_id] }, Kind.ACK);
    });

    ws.on("close", () => {
        stopHeartbeat();
        if (waitingPairCode) cancelPairing(waitingPairCode);
        if (deviceId) {
            const isCurrent = devices.get(deviceId) === ws && deviceGenerations.get(deviceId) === generation;
            const wasLaptop = deviceRoles.get(deviceId) === DeviceRole.GANGLION;
            if (isCurrent) {
                resetSequence(deviceId);
                devices.delete(deviceId);
                deviceSeq.delete(deviceId);
                deviceRoles.delete(deviceId);
                approvalDesktops.delete(deviceId);
                deviceGenerations.delete(deviceId);
                void mcpConnectionManager.detach({ deviceId, socket: ws, generation });
                if (wasLaptop) relayDevicesToApps();
            }
            // The manifest is deliberately kept: an app must be able to show last-known state
            // with a staleness marker when the robot is off (TASKS.md S1.2, third row).
            console.log(`[SERVER] Device disconnected: ${deviceId}`);
        }
    });

    ws.on("error", (error) => {
        console.log(`[SERVER] WebSocket error: ${error}`);
    });
});

/** The dev token this server is actually running with — see getPort() in the test suites. */
export function configuredToken(): string {
    return config.devToken;
}

export function startServer(
    port: number = config.port,
    devToken: string = config.devToken,
    host: string = config.host,
) {
    if (devToken) {
        config.devToken = devToken;
    }
    if (!httpServer.listening) {
        httpServer.listen(port, host, () => {
            console.log(`listening at ws://${host}:${port}/ws (HTTP on ${host}:${port})...`);
        });
    }
}

startServer(config.port, config.devToken, config.host);
