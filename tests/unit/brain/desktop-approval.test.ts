import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type pg from "pg";
import { APPROVAL_META_KEY, createAck, decode, DeviceRole, encode, Kind, newEnvelope, SequenceCounter, Topics } from "@miobots/protocol";

process.env.PORT ??= "45906";
process.env.DEV_TOKEN = "test-dev-token";
process.env.PAIRED_GANGLIONS_FILE = join(mkdtempSync(join(tmpdir(), "brain-desk-")), "paired.json");

const clients: WebSocket[] = [];
afterEach(() => {
  while (clients.length) clients.pop()?.close();
});

type Message = ReturnType<typeof decode>;
const settle = () => new Promise((r) => setTimeout(r, 50));
async function waitFor(inbox: Message[], match: (m: Message) => boolean): Promise<Message> {
  for (let i = 0; i < 100; i++) {
    const found = inbox.find(match);
    if (found) return found;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error("message never arrived");
}
const isApprovalRequest = (m: Message) => m.topic === Topics.SYS_APPROVAL && m.kind === Kind.CMD;

async function setup() {
  const server = await import("../../../src/brain/server.ts");
  const { config } = await import("../../../src/brain/config.ts");
  const pairing = await import("../../../src/brain/pairing.ts");
  const approvals = await import("../../../src/brain/approvals.ts");
  const address = server.wss.address();
  const url = `ws://127.0.0.1:${address && typeof address !== "string" ? address.port : config.port}/ws`;

  const join_ = (deviceId: string, role: DeviceRole, token: string, capabilities?: string[]) =>
    new Promise<{ client: WebSocket; seq: SequenceCounter; inbox: Message[] }>((resolve, reject) => {
      const client = new WebSocket(url);
      clients.push(client);
      const seq = new SequenceCounter();
      const inbox: Message[] = [];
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

  /** Sends `sys.desktop_approval` from a connection and returns its ACK. */
  const switchFrom = async (from: { client: WebSocket; seq: SequenceCounter; inbox: Message[] }, device_id: string, enabled: boolean) => {
    const command = newEnvelope({ kind: Kind.CMD, topic: Topics.SYS_DESKTOP_APPROVAL, seq: from.seq, payload: { device_id, enabled } });
    from.client.send(encode(command));
    return waitFor(from.inbox, (m) => m.kind === Kind.ACK && m.corr_id === command.corr_id);
  };

  const action = (serverId: string) =>
    ({ name: "open_app_or_url", originalName: "open_app_or_url", qualifiedName: `mcp__${serverId}__open_app_or_url`, serverId, permission: "action" }) as never;

  return { config, pairing, approvals, join_, switchFrom, action };
}

describe("desktop approval needs the human's switch (BRAIN_DECISIONS 30, 31)", () => {
  it("a laptop that only claims desktop-approval is never asked and its answers are ignored", async () => {
    const { config, pairing, approvals, join_, action } = await setup();
    const phone = await join_("desk-phone-1", DeviceRole.SYNAPSE, config.devToken);
    const laptop = await join_("claimer", DeviceRole.GANGLION, pairing.pairDevice("claimer", "c"), ["desktop-approval"]);
    expect(pairing.desktopApprovalEnabled("claimer")).toBe(false);
    expect(approvals.approvers("claimer")).not.toContain("claimer");

    const provider = approvals.createApprovalPermissionProvider({ record: async () => {} });
    let decided = false;
    const decision = provider.authorize({ tool: action("claimer"), arguments: { name: "calculator" } }).finally(() => { decided = true; });
    const request = await waitFor(phone.inbox, isApprovalRequest);
    expect(laptop.inbox.some(isApprovalRequest)).toBe(false);

    // The laptop answers the phone's request: not the connection it went to, so it counts for nothing.
    laptop.client.send(encode(createAck(request, { accepted: true }, laptop.seq)));
    await settle();
    expect(decided).toBe(false);

    phone.client.send(encode(createAck(request, { accepted: true }, phone.seq)));
    expect(await decision).toMatchObject({ allowed: true, meta: { [APPROVAL_META_KEY]: { approved_by: "desk-phone-1" } } });
  });

  it("only an app may flip the switch; the change reaches every app on sys.devices", async () => {
    const { config, pairing, join_, switchFrom } = await setup();
    const phone = await join_("desk-phone-2", DeviceRole.SYNAPSE, config.devToken);
    const laptop = await join_("self-enabler", DeviceRole.GANGLION, pairing.pairDevice("self-enabler", "s"), ["desktop-approval"]);

    expect((await switchFrom(laptop, "self-enabler", true)).payload).toMatchObject({ accepted: false });
    expect(pairing.desktopApprovalEnabled("self-enabler")).toBe(false);
    expect((await switchFrom(phone, "not-paired", true)).payload).toMatchObject({ accepted: false });

    phone.inbox.length = 0;
    expect((await switchFrom(phone, "self-enabler", true)).payload).toMatchObject({ accepted: true });
    const devices = await waitFor(phone.inbox, (m) => m.topic === Topics.SYS_DEVICES);
    expect((devices.payload as { devices: { device_id: string; desktop_approval: boolean }[] }).devices)
      .toContainEqual(expect.objectContaining({ device_id: "self-enabler", desktop_approval: true }));
    expect(JSON.parse(readFileSync(process.env.PAIRED_GANGLIONS_FILE!, "utf8")))
      .toContainEqual(expect.objectContaining({ device_id: "self-enabler", desktop_approval: expect.objectContaining({ by: "desk-phone-2" }) }));

    // Re-pairing is a new laptop as far as the switch is concerned: off again.
    pairing.pairDevice("self-enabler", "s");
    expect(pairing.desktopApprovalEnabled("self-enabler")).toBe(false);
  });

  it("once enabled, a laptop is asked only for its own calls, and switching it off withdraws a pending request", async () => {
    const { config, pairing, approvals, join_, switchFrom, action } = await setup();
    const phone = await join_("desk-phone-3", DeviceRole.SYNAPSE, config.devToken);
    const laptopA = await join_("laptop-a", DeviceRole.GANGLION, pairing.pairDevice("laptop-a", "a"), ["desktop-approval"]);
    const laptopB = await join_("laptop-b", DeviceRole.GANGLION, pairing.pairDevice("laptop-b", "b"), ["desktop-approval"]);
    await switchFrom(phone, "laptop-a", true);
    await switchFrom(phone, "laptop-b", true);
    const provider = approvals.createApprovalPermissionProvider({ record: async () => {} });

    // A call on laptop B: B is asked, A is not, and A cannot answer for B.
    const first = provider.authorize({ tool: action("laptop-b"), arguments: { name: "calculator" } });
    const request = await waitFor(laptopB.inbox, isApprovalRequest);
    expect(laptopA.inbox.some(isApprovalRequest)).toBe(false);
    laptopA.client.send(encode(createAck(request, { accepted: true }, laptopA.seq)));
    await settle();
    laptopB.client.send(encode(createAck(request, { accepted: true }, laptopB.seq)));
    expect(await first).toMatchObject({ allowed: true, meta: { [APPROVAL_META_KEY]: { approved_by: "laptop-b" } } });

    // Switched off while B's request waits: B's late click is ignored, the phone still decides.
    laptopB.inbox.length = 0;
    phone.inbox.length = 0;
    let decided = false;
    const second = provider.authorize({ tool: action("laptop-b"), arguments: { name: "terminal" } }).finally(() => { decided = true; });
    const pending = await waitFor(laptopB.inbox, isApprovalRequest);
    const onPhone = await waitFor(phone.inbox, isApprovalRequest);
    expect((await switchFrom(phone, "laptop-b", false)).payload).toMatchObject({ accepted: true });
    laptopB.client.send(encode(createAck(pending, { accepted: true }, laptopB.seq)));
    await settle();
    expect(decided).toBe(false);
    phone.client.send(encode(createAck(onPhone, { accepted: false, reason: "no" }, phone.seq)));
    expect(await second).toMatchObject({ allowed: false, code: "approval_rejected" });
    expect(approvals.approvers("laptop-b")).not.toContain("laptop-b");
  });

  it("the switch survives a restart with the database store", async () => {
    const { initState, flushState } = await import("../../../src/brain/state.ts");
    const { desktopApprovalEnabled, pairDevice, setDesktopApproval } = await import("../../../src/brain/pairing.ts");
    const rows = new Map<string, unknown>();
    const pool = {
      query: async (sql: string, params: unknown[] = []) => {
        if (sql.startsWith("SELECT")) return { rows: [...rows].map(([key, value]) => ({ key, value })) };
        if (sql.startsWith("INSERT")) rows.set(params[0] as string, JSON.parse(params[1] as string));
        return { rows: [] };
      },
    } as unknown as pg.Pool;
    await initState(pool);
    pairDevice("db-laptop", "d");
    expect(await setDesktopApproval("db-laptop", true, "some-phone")).toBe(true);
    await flushState();

    await initState(pool); // a restart reads brain_state again
    expect(desktopApprovalEnabled("db-laptop")).toBe(true);
    await initState(undefined);
  });

  it("the switch is accepted only once saved: a failed on stays off, a failed off stays off but says so", async () => {
    const { initState } = await import("../../../src/brain/state.ts");
    const { desktopApprovalEnabled, listPaired, pairDevice } = await import("../../../src/brain/pairing.ts");
    const { handleDesktopApproval } = await import("../../../src/brain/approvals.ts");
    const rows = new Map<string, unknown>();
    let down = false;
    const pool = {
      query: async (sql: string, params: unknown[] = []) => {
        if (sql.startsWith("SELECT")) return { rows: [...rows].map(([key, value]) => ({ key, value })) };
        if (sql.startsWith("INSERT")) {
          if (down) throw new Error("db down");
          rows.set(params[0] as string, JSON.parse(params[1] as string));
        }
        return { rows: [] };
      },
    } as unknown as pg.Pool;
    await initState(pool);
    pairDevice("flaky-laptop", "f");
    const flip = (enabled: boolean) => handleDesktopApproval("phone", DeviceRole.SYNAPSE, { device_id: "flaky-laptop", enabled });

    down = true;
    expect(await flip(true)).toEqual({ accepted: false, reason: "Could not save the change, so desktop approval stays off. Try again." });
    expect(desktopApprovalEnabled("flaky-laptop")).toBe(false);

    down = false;
    expect(await flip(true)).toEqual({ accepted: true });
    down = true;
    expect((await flip(false)).reason).toContain("could not be saved");
    expect(desktopApprovalEnabled("flaky-laptop")).toBe(false); // fail-safe: off in force now
    expect(listPaired().find((p) => p.device_id === "flaky-laptop")?.desktop_approval).toBe(false);

    down = false;
    expect(await flip(false)).toEqual({ accepted: true });
    await initState(pool); // a restart: the stored switch is off too
    expect(desktopApprovalEnabled("flaky-laptop")).toBe(false);
    await initState(undefined);
  });
});
