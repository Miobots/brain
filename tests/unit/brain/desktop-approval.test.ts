import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { APPROVAL_META_KEY, createAck, decode, DeviceRole, encode, Kind, newEnvelope, SequenceCounter, Topics } from "@miobots/protocol";

process.env.PORT ??= "45906";
process.env.DEV_TOKEN = "test-dev-token";
process.env.PAIRED_GANGLIONS_FILE = join(mkdtempSync(join(tmpdir(), "brain-desk-")), "paired.json");

const clients: WebSocket[] = [];
afterEach(() => {
  while (clients.length) clients.pop()?.close();
});

describe("a laptop that offers a desktop approval surface (G2.3, BRAIN_DECISIONS 30)", () => {
  it("is asked only for calls that run on it; another laptop is never asked and its answer is ignored", async () => {
    const server = await import("../../../src/brain/server.ts");
    const { config } = await import("../../../src/brain/config.ts");
    const { pairDevice } = await import("../../../src/brain/pairing.ts");
    const { approvers, createApprovalPermissionProvider } = await import("../../../src/brain/approvals.ts");
    const address = server.wss.address();
    const url = `ws://127.0.0.1:${address && typeof address !== "string" ? address.port : config.port}/ws`;

    const join_ = (deviceId: string, role: DeviceRole, token: string, capabilities?: string[]) =>
      new Promise<{ client: WebSocket; seq: SequenceCounter; inbox: ReturnType<typeof decode>[] }>((resolve, reject) => {
        const client = new WebSocket(url);
        clients.push(client);
        const seq = new SequenceCounter();
        const inbox: ReturnType<typeof decode>[] = [];
        client.on("message", (raw) => {
          const message = decode(raw.toString());
          if (message.topic === Topics.SYS_WELCOME) resolve({ client, seq, inbox });
          else inbox.push(message);
        });
        client.once("open", () => client.send(encode(newEnvelope({
          kind: Kind.CMD, topic: Topics.SYS_HELLO, seq,
          payload: { device_id: deviceId, token, protocol_version: 1, role, ...(capabilities ? { capabilities } : {}) },
        }))));
        client.once("error", reject);
      });
    const settle = () => new Promise((r) => setTimeout(r, 50));

    const laptopA = await join_("laptop-a", DeviceRole.GANGLION, pairDevice("laptop-a", "a"), ["desktop-approval"]);
    const laptopB = await join_("laptop-b", DeviceRole.GANGLION, pairDevice("laptop-b", "b"), ["desktop-approval"]);
    const plain = await join_("plain-laptop", DeviceRole.GANGLION, pairDevice("plain-laptop", "plain"));
    expect(approvers("plain-laptop")).not.toContain("plain-laptop");
    expect(approvers()).not.toContain("laptop-a");

    const provider = createApprovalPermissionProvider({ record: async () => {} });
    const tool = { name: "open_app_or_url", originalName: "open_app_or_url", qualifiedName: "mcp__laptop-b__open_app_or_url", serverId: "laptop-b", permission: "action" } as never;
    let decided = false;
    const decision = provider.authorize({ tool, arguments: { name: "calculator" } }).finally(() => { decided = true; });

    let request: ReturnType<typeof decode> | undefined;
    for (let i = 0; i < 100 && !request; i++) {
      request = laptopB.inbox.find((m) => m.topic === Topics.SYS_APPROVAL && m.kind === Kind.CMD);
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(request?.payload).toMatchObject({ args: { name: "calculator" } });
    expect(laptopA.inbox.some((m) => m.topic === Topics.SYS_APPROVAL)).toBe(false);
    expect(plain.inbox.some((m) => m.topic === Topics.SYS_APPROVAL)).toBe(false);

    // Laptop A forges laptop B's answer: it is not the connection the request went to, so it counts for nothing.
    laptopA.client.send(encode(createAck(request!, { accepted: true }, laptopA.seq)));
    await settle();
    expect(decided).toBe(false);

    laptopB.client.send(encode(createAck(request!, { accepted: true }, laptopB.seq)));
    const result = await decision;
    expect(result).toMatchObject({ allowed: true, meta: { [APPROVAL_META_KEY]: { approved_by: "laptop-b" } } });
  });
});
