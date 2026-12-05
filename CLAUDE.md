# Brain — decides and remembers

**Brain is the part that decides things and remembers things.** It never moves a wheel, and it is
never allowed to be the reason something physical stops working.

Brain decides *what* and *why*. Heart decides *how* and *whether* — and **Heart can refuse**, so
every path that sends a command must handle refusal gracefully and explain it to the user.

---

## Non-negotiable rules

**Node and TypeScript only. No Python anywhere in this component** — stricter than the Heart
ruling, and deliberately so.

**No vendor SDK import may appear outside `src/ai/providers/kinds/`** (BRAIN_DECISIONS 14, which
replaced the older "`llm.ts` is the only file" rule). Each kind exports one `build*Model()` behind
a shared `LanguageModel` type, so swapping a vendor touches one directory with one signature. Import
one anywhere else and that property is already gone, and nobody notices until the swap is
attempted.

**Memory grounding is enforced in code, not in the prompt.** If retrieval returns zero rows, the
language model is **never called** — return "I have no record of that". A robot inventing where
someone's medication is, is a harm rather than an error, so it cannot rest on a prompt instruction
that a clever phrasing might slip past.

**Facts are superseded, never overwritten.** Closing a validity window and inserting a new row.
Overwrite instead and nothing looks broken until retrieval surfaces a *stale* location because it
happened to be phrased more like the question.

**Recognition is personalisation, never authorization.** Knowing who is speaking loads their
preferences. It must never be the sole gate on a security-sensitive action.

**Allow-list, never deny-list.** A language model routes around a deny-list without intending to,
just by finding a phrasing nobody anticipated. A tool that was never registered cannot be reached
by any phrasing at all.

**Validate every inbound message at the boundary.** TypeScript's types vanish at runtime and the
sender is a different language on a different machine.

**Brain publishes only the cloud-tier half of the capability manifest.** Heart publishes what Heart
can verify. Brain must not report on navigation or battery; Heart must not report on smart home or
Ganglion.

**The main agent reaches Ganglion through one tool, `ask_laptop`, and nothing else**
(BRAIN_DECISIONS 26). It delegates to the separate MCP agent in `src/agents/mcp-agent/`. Ganglion's
own tools never enter the main tool list. With no daemon connected, `ask_laptop` returns "I can't
reach your laptop right now" instead of throwing, so the rest of the request carries on.

**A laptop is admitted by its own paired token, never by the shared dev token** (GANGLION_DECISIONS
29). Pairing is `sys.pair` + `sys.pair_confirm` in `src/brain/pairing.ts`; Brain stores only token
hashes. Do not reintroduce a device allowlist or a dev-token path for role `ganglion`.

**A laptop action runs only on a tap in the app** (BRAIN_DECISIONS 27). `src/brain/approvals.ts`
sends `sys.approval` with the exact arguments and attaches an approval ticket to the MCP call. **No
tool may ever approve anything, and voice only announces.** An unanswered request waits in the
inbox and is asked again when an app connects.

**Approval pushes are online-only and carry no arguments** (BRAIN_DECISIONS 28). `src/brain/push.ts`
only says "an approval is waiting"; never put a tool name, an argument or a file name in a push.

**Nothing on the laptop runs unrecorded** (BRAIN_DECISIONS 29). Every laptop call writes one
hash-chained row to Postgres (`src/brain/audit.ts`) *before* it goes out, naming the approver; if
the row can't be written, or `DATABASE_URL` is unset, the call is refused. **The kill switch's
state is the newest kill switch row.** Switching it on always takes effect, even without the
database. Tests must pass an explicit store to `initAudit`, never let it reach the real database.

**Small state lives in `brain_state`** (BRAIN_DECISIONS 30): paired laptops, push tokens and the
approval inbox, through `src/brain/state.ts` only — a file without `DATABASE_URL`. Refused
approvals are audit rows too. Tests keep state in a temp folder (`tests/setup.ts`), never in `data/`.

**A laptop answers approvals only if a human switched it on from the app** (BRAIN_DECISIONS 31).
It is asked alongside the phone only when its hello offers `desktop-approval` **and** its
`desktop_approval` flag is on (set by `sys.desktop_approval`, from role `synapse` only), and only
about calls that run on itself. The laptop's own claim never enables it. The flag lives on the
pairing, off by default; switching it off withdraws that laptop's pending requests at once. The
switch is ACKed only after it is saved; if the save fails, on is refused and stays off, and off is
refused with that reason but stays off in memory (fail-safe) until a restart.

**Every event a dialer keeps in its outbox gets an `ACK sys.receipt`, and a re-sent copy is acted on
once** (ENVELOPE §8). `queuesInOutbox` decides which; `src/brain/receipts.ts` remembers `msg_id`s.
The receipt goes out only after the event has been handled — it is what lets the robot delete it.
Any new handler for an event must therefore be safe to skip on a duplicate.

---

## The rule that governs every new feature

Before adding anything, ask: **"does losing Brain break this?"** If yes, it either moves to Heart
or it is openly labelled online-only. Never quietly assumed always-available.

This is not a preference. The business model is a one-time hardware purchase with no mandatory
subscription — a robot that bricks on a Wi-Fi drop is a subscription product wearing a
one-time-purchase price tag.

---

## Commits

**One-line commit messages only** — no body. **Never add a `Co-Authored-By: Claude` trailer** or a
"Generated with Claude Code" line, in any commit or PR.

## Run (with Bun)

```bash
bun install      # ALSO re-run this after any change to miobots-protocol — see below
cp .env.example .env   # /dev/utterance needs AI_PROVIDER_GROQ_API_KEY (the `fast` capability)
bun start        # Bun runs TypeScript directly — no build step
bun run chat     # type to the agent; each line goes to /dev/utterance
bun test
bun run typecheck
```

**Bun, one lockfile, one pinned TypeScript** — BRAIN_DECISIONS 21. There is no `npm` step in this
repo; `package-lock.json` is gone and `bun.lock` is the only lockfile.

### Re-run `bun install` after every protocol change

`@miobots/protocol` is a `file:` dependency, and Bun links it as a tree of **per-file symlinks
created at install time**. Files that existed then stay live; files added to the protocol
afterwards are simply absent from `node_modules`.

That is not hypothetical: this repo spent two weeks with a `node_modules` tree missing
`src/topics/capability.ts`, so `topics/index.ts` re-exported a file that was not there. It only
kept working because Bun resolves through the symlink to the real path — a bundler, Metro, or a
`tsc` run with `preserveSymlinks` would have failed outright.

## Build order — this matters more than it looks

**Prove the transport before adding the LLM.** Add both at once and, when nothing arrives, you
cannot tell which half is broken. Debugging a tool-call loop and a WebSocket acknowledgement
protocol simultaneously is how a weekend disappears.

1. `hub.ts` — WebSocket server, dev-token check, `sendCommand` that resolves on ACK and **rejects
   on timeout**. A command that vanishes must error, never hang.
2. Prove it with a hardcoded send, no LLM.
3. `src/ai/`, `src/brain/tools.ts` (one tool: `speak`), `src/brain/agent.ts` with a capped
   iteration count.
4. Done means: `curl -X POST localhost:8080/dev/utterance -d '{"text":"say salam in urdu"}'` makes
   the fake robot speak.

**Memory starts as one table with the dumbest search that works** — Postgres trigram matching, not
vectors. Vectors need embeddings, which needs an open decision nobody has information to make yet.
The lexical version failing on a real query set is also the *baseline* that makes the eventual
upgrade a measured before-and-after rather than one unanchored number.

**Every picture the robot keeps is labelled by a Brain worker, and raw pictures live seven days**
(BRAIN_DECISIONS 25). The worker is a loop over unprocessed capture rows — **no job queue** —
running off the request path through the `vision` capability. It stores vectors, but **nothing
searches them until `B7.4`**; search stays trigram. After seven days the picture and its scene
vector are deleted. An object row is never deleted by age.

## Current state

See the vault's `STATUS.md` for the project's state; this covers only what is true inside this repo.

Landed: the hub with token handshake, heartbeats and a dead-link watchdog (`server.ts`);
`sendCommand()` with correlation, timeout, idempotency and expiry (`hub.ts`, `command-store.ts`);
sequence-gap detection; the AI layer (`src/ai/`); the tool registry with `speak` (`tools.ts`); the
ReAct loop capped at five iterations (`agent.ts`); and the capability manifest — the Heart's half
relayed to apps, and the Brain's own half published every 10 s (`capabilities.ts`); and the
situation block — room, battery and capabilities appended to the system prompt on every
`/dev/utterance` (`context.ts`). The room is the last region a drive reached; no topic carries it yet.

**Postgres is not wired up**, and should not be until there is something to store. The Brain's half
of the manifest says so honestly: memory and smart home publish `unavailable`.

**The mocked tests cannot see provider behaviour.** The agent tests mock `chat()`, so two bugs only
appeared on the first real call (B1.4): AI SDK v7 rejecting a system message inside `messages`,
and Groq retiring the configured model. `tests/unit/ai/instructions.test.ts` now runs the prompt
through the SDK's own validation with its mock model.

## Where the design lives

- `../../03 Engineering/Components/Brain/BRAIN_SPEC.md` — what and why
- `../../03 Engineering/Components/Brain/BRAIN_DECISIONS.md` — **wins over the spec on conflict**
- `../../03 Engineering/Components/Brain/BRAIN_TASKS.md` — nine phases with exit checks
- `../../03 Engineering/Protocol/ENVELOPE.md` — the wire protocol
