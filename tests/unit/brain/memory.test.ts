import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import http from "node:http";
import { join } from "node:path";
import * as aiClient from "../../../src/ai/client.ts";
import { runAgentLoop } from "../../../src/brain/agent.ts";
import { config } from "../../../src/brain/config.ts";
import {
  NO_RECORD, NO_RECORD_UR, answerFromMemory, capturesDir, handleCaptureUpload, initMemory, labelMatches, labelNext,
  memoryMemoryStore, memoryReply, parseLabels, parseMemoryQuestion, queryMemoryTool, recordCapture, recordSighting,
  searchTerms, trimOldPictures, type ObjectRow,
} from "../../../src/brain/memory.ts";

const MIN = 60_000;
const NOW = Date.UTC(2026, 11, 5, 12, 0);
const picture = Buffer.from("not really a jpeg, but bytes are bytes");
const sha = createHash("sha256").update(picture).digest("hex");
const announce = (id: string, region = "living_room") => ({
  capture_id: id, pose: [1.5, -1.0, 1.57], region_id: region,
  image: { bytes: picture.length, mime: "image/jpeg", sha256: sha, width: 640, height: 480 },
});
const row = (over: Partial<ObjectRow>): ObjectRow => ({
  id: crypto.randomUUID(), label: "glasses", aliases: [], pose: [0, 0, 0], source: "vision", t_event: NOW, t_learned: NOW, ...over,
});

let store: ReturnType<typeof memoryMemoryStore>;
beforeEach(async () => {
  store = memoryMemoryStore();
  await initMemory(store);
});
afterEach(() => vi.restoreAllMocks());

describe("hearing the question", () => {
  it.each([
    ["where are my glasses?", "glasses", "en"],
    ["Where is my passport?", "passport", "en"],
    ["Mio, where did I leave the keys", "keys", "en"],
    ["ammi ka chashma kahan hai?", "chashma", "ur"],
    ["meri chabiyan kidhar hain", "chabiyan", "ur"],
    ["mera phone kahan hai", "phone", "ur"],
  ])("%s → %s", (text, item, lang) => {
    expect(parseMemoryQuestion(text)).toMatchObject({ item, lang });
  });

  it.each(["where are you?", "go to the kitchen", "say salam in urdu", "kahan ho tum"])("%s is not a memory question", (text) => {
    expect(parseMemoryQuestion(text)).toBeUndefined();
  });
});

describe("searching in two languages (B3.3)", () => {
  it("chashma finds a row labelled glasses, and the newest sighting wins", async () => {
    await store.addObjects([row({ t_event: NOW - 60 * MIN, region_id: "bedroom" })]);
    await store.addObjects([row({ t_event: NOW - 5 * MIN, region_id: "living_room", place: "on the coffee table" })]);
    const answer = await answerFromMemory(parseMemoryQuestion("ammi ka chashma kahan hai?")!, NOW);
    expect(answer.found?.region_id).toBe("living_room");
    expect(answer.text).toBe("Ammi ka chashma main ne aakhri baar living room mein dekha tha, taqreeban 5 minute pehle.");
    const english = await answerFromMemory(parseMemoryQuestion("where are my glasses?")!, NOW);
    expect(english.text).toBe("I last saw the glasses on the coffee table in the living room, about 5 minutes ago.");
  });

  it("matches like pg_trgm's strict word similarity: glass finds glasses, cup does not find cupboard", () => {
    expect(searchTerms("chabi")).toContain("keys");
    expect(labelMatches("glass", { label: "reading glasses", aliases: [] })).toBe(true);
    expect(labelMatches("cup", { label: "cupboard", aliases: [] })).toBe(false);
    expect(labelMatches("ainak", { label: "spectacles", aliases: ["ainak"] })).toBe(true);
  });
});

describe("refusing to guess (B3.4)", () => {
  it("nothing seen: 'I have no record of that' and zero model calls", async () => {
    const chat = vi.spyOn(aiClient, "chat");
    await store.addObjects([row({})]);
    expect((await memoryReply("where is my passport?"))!.text).toBe(NO_RECORD);
    expect((await memoryReply("passport kahan hai?"))!.text).toBe(NO_RECORD_UR);
    expect(chat).toHaveBeenCalledTimes(0);
  });

  it("through the agent's query_memory tool, a miss ends the turn without another model call", async () => {
    const chat = vi.spyOn(aiClient, "chat").mockResolvedValue({
      ok: true, correlationId: "c", files: [], finishReason: "tool_calls", provider: "p", model: "m", capability: "fast",
      usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 }, latencyMs: 1,
      toolCalls: [{ id: "t1", name: "query_memory", arguments: { item: "passport" } }],
    });
    const response = await runAgentLoop({ text: "have you seen my passport anywhere", tools: [queryMemoryTool] });
    expect(response.text).toBe(NO_RECORD);
    expect(chat).toHaveBeenCalledTimes(1); // the routing turn only; the miss itself called nothing
  });
});

describe("facts are superseded, never overwritten", () => {
  it("a newer sighting closes the old window; a late arrival lands already closed", async () => {
    const old = row({ t_event: NOW - 60 * MIN });
    const fresh = row({ t_event: NOW });
    const late = row({ t_event: NOW - 30 * MIN, t_learned: NOW + MIN }); // patrolled at 22:00, learned at 07:00
    await store.addObjects([old]);
    await store.addObjects([fresh]);
    await store.addObjects([late]);
    const byId = new Map(store.objects.map((o) => [o.id, o]));
    expect(store.objects).toHaveLength(3);
    expect(byId.get(old.id)!.valid_to).toBe(late.t_event);
    expect(byId.get(late.id)!.valid_to).toBe(fresh.t_event);
    expect(byId.get(fresh.id)!.valid_to).toBeUndefined();
  });
});

describe("captures in, labels out (B3.2, B0.7, B3.7)", () => {
  let server: http.Server;
  let base: string;
  beforeAll(async () => {
    server = http.createServer((req, res) => void handleCaptureUpload(req, res));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1/captures/`;
  });
  afterAll(() => server.close());
  const put = (id: string, body: Buffer = picture, token = config.devToken) =>
    fetch(base + id, { method: "PUT", headers: { Authorization: `Bearer ${token}`, "Content-Type": "image/jpeg" }, body });

  it("takes only an announced picture, with the right token and the announced bytes", async () => {
    expect(await recordCapture("heart-01", announce("01JCAP1"), NOW)).toBe(true);
    expect(await recordCapture("heart-01", { capture_id: "../etc" }, NOW)).toBe(true); // malformed: confirmed, never stored
    expect(store.captures.size).toBe(1);

    expect((await put("01JCAP1", picture, "wrong")).status).toBe(401);
    expect((await put("01JNOPE")).status).toBe(404);
    expect((await put("01JCAP1", Buffer.from("other bytes"))).status).toBe(409);
    expect((await put("01JCAP1")).status).toBe(201);
    expect((await put("01JCAP1")).status).toBe(200); // a retry after a lost answer
    expect(existsSync(join(capturesDir(), "01JCAP1.jpg"))).toBe(true);
    expect(store.captures.get("01JCAP1")!.t_event).toBe(NOW);
  });

  it("the worker labels a picture into rows, supersedes the robot's own label, and loses nothing to a crash", async () => {
    await recordCapture("heart-01", announce("01JCAP2"), NOW);
    expect((await put("01JCAP2")).status).toBe(201);
    await recordSighting("heart-01", "msg-1", { label: "cup", aliases: [], confidence: 0.6, pose: [1, 1, 0], capture_id: "01JCAP2" }, NOW);

    const crash = await labelNext(async () => { throw new Error("killed halfway"); });
    expect(crash).toBe("failed");
    expect(store.captures.get("01JCAP2")!.attempts).toBe(1);
    await labelNext(async () => { throw new Error("rate_limited: try again in 6s"); });
    expect(store.captures.get("01JCAP2")!.attempts).toBe(1); // the provider was busy, not the picture bad
    expect(store.captures.get("01JCAP2")!.processed_at).toBeUndefined(); // still there for after the restart

    const done = await labelNext(async () => ({ objects: [{ label: "glasses", aliases: ["chashma"], place: "on the coffee table" }, { label: "mug", aliases: [] }] }));
    expect(done).toBe("labelled");
    expect(store.captures.get("01JCAP2")!.processed_at).toBeDefined();
    expect(store.objects.filter((o) => o.source === "vision").map((o) => [o.label, o.region_id, o.t_event])).toEqual([
      ["glasses", "living_room", NOW], ["mug", "living_room", NOW],
    ]);
    expect(store.objects.find((o) => o.source === "heart")!.valid_to).toBe(NOW);
    expect(await labelNext(async () => ({ objects: [] }))).toBe("idle");
  });

  it("after the retention window the picture goes and the object still answers (B3.8)", async () => {
    await recordCapture("heart-01", announce("01JCAP3"), NOW - 8 * 86_400_000);
    await put("01JCAP3");
    await labelNext(async () => ({ objects: [{ label: "keys", aliases: [] }] }));
    const file = join(capturesDir(), "01JCAP3.jpg");
    expect(existsSync(file)).toBe(true);
    expect(await trimOldPictures(NOW)).toBe(1);
    expect(existsSync(file)).toBe(false);
    expect(store.captures.get("01JCAP3")!.path).toBeUndefined();
    expect((await answerFromMemory(parseMemoryQuestion("meri chabi kahan hai")!, NOW)).found?.label).toBe("keys");
  });
});

describe("reading the vision model's reply", () => {
  it("strips thinking, drops junk and repeats, and refuses a reply with no list", () => {
    const text = '<think>hmm</think>Sure: {"objects":[{"label":"Glasses","aliases":["Chashma"],"where":"on the table"},{"label":"glasses"},{"nope":1},{"label":"mug","where":""}]}';
    expect(parseLabels(text)).toEqual([
      { label: "glasses", aliases: ["chashma"], place: "on the table" },
      { label: "mug", aliases: [] },
    ]);
    expect(() => parseLabels("I see a cat")).toThrow();
  });
});

