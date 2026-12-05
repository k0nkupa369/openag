import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { openDb, type Db } from "./db/index.js";
import { createIngress } from "./ingress.js";
import { createLedger, type Ledger } from "./ledger.js";
import { addMember, createBot, createRoom } from "./rooms.js";
import { createRedactor } from "./redact.js";
import { setSetting } from "./settings.js";
import { createTelegramChannel, splitForTelegram, TEXT_ONLY_NOTE, TURN_FAILED_NOTE, WAITING_FOR_DECISION, type TelegramChannel } from "./telegram.js";

const TOKEN = "123456789:AAExampleTokenForTestsOnly_abcdefghij12";
const ALICE = 111222333;
const EVE = 999000111;
const BOT_ID = 42;

let dir: string;
let db: Db;
let ledger: Ledger;
let dispatched: Array<{ botIds: string[]; text: string }>;
const channels: TelegramChannel[] = [];

interface Call {
  method: string;
  url: string;
  body: Record<string, unknown>;
  redirect: RequestRedirect | undefined;
}
interface Harness {
  tg: TelegramChannel;
  calls: Call[];
  sends: Call[];
  /** Deliver updates to the (hanging) long poll. */
  push(...updates: unknown[]): void;
  sleeps: number[];
  polls(): number;
}

interface Opts {
  env?: NodeJS.ProcessEnv;
  botId?: number;
  sendResponse?: (n: number) => Response;
  failFetch?: boolean;
  backoff?: { minMs: number; maxMs: number };
}

const ok = (result: unknown) => new Response(JSON.stringify({ ok: true, result }), { status: 200 });

function harness(opts: Opts = {}): Harness {
  const calls: Call[] = [];
  const sleeps: number[] = [];
  let queued: unknown[][] = [];
  let waiting: Array<(updates: unknown[]) => void> = [];
  let sendN = 0;
  let pollCount = 0;
  const doFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = url.split("/").pop()!;
    const call: Call = { method, url, body: JSON.parse(String(init?.body ?? "{}")), redirect: init?.redirect };
    calls.push(call);
    if (opts.failFetch) throw new TypeError(`fetch failed for ${url}`);
    if (method === "getMe") return ok({ id: opts.botId ?? BOT_ID, is_bot: true, username: "openag_test_bot" });
    if (method === "sendMessage") return opts.sendResponse ? opts.sendResponse(sendN++) : ok({ message_id: 1 });
    if (method === "getUpdates") {
      pollCount++;
      if (queued.length > 0) return ok(queued.shift());
      return new Promise<Response>((resolve, reject) => {
        const signal = init?.signal;
        const onAbort = () => reject(new DOMException("aborted", "AbortError"));
        if (signal?.aborted) return onAbort();
        signal?.addEventListener("abort", onAbort, { once: true });
        waiting.push((updates) => {
          signal?.removeEventListener("abort", onAbort);
          resolve(ok(updates));
        });
      });
    }
    return new Response("{}", { status: 404 });
  });
  const ingress = createIngress({
    ledger,
    dispatch: ({ botIds, message }) => void dispatched.push({ botIds, text: String((message.payload as { text: string }).text) }),
  });
  const tg = createTelegramChannel({
    db,
    ledger,
    ingress,
    env: opts.env ?? { TELEGRAM_BOT_TOKEN: TOKEN },
    fetch: doFetch as unknown as typeof fetch,
    redactor: createRedactor({ env: {} }),
    backoff: opts.backoff ?? { minMs: 5, maxMs: 20 },
    pausedRecheckMs: 20,
    sendGapMs: 0,
    sleep: async (ms) => void sleeps.push(ms),
  });
  channels.push(tg);
  return {
    tg,
    calls,
    get sends() {
      return calls.filter((c) => c.method === "sendMessage");
    },
    sleeps,
    polls: () => pollCount,
    push(...updates: unknown[]) {
      const w = waiting.shift();
      if (w) w(updates);
      else queued.push(updates);
    },
  } as Harness;
}

const configure = (over: Record<string, unknown> = {}) =>
  setSetting(db, "telegram", { enabled: true, allowedUserIds: [String(ALICE)], conversationId: "main", ...over });
const flush = (ms = 25) => new Promise((r) => setTimeout(r, ms));
const until = async (done: () => boolean, ms = 3000) => {
  const end = Date.now() + ms;
  while (!done() && Date.now() < end) await new Promise((r) => setTimeout(r, 5));
};

let nextUpdate = 1;
let nextMessage = 100;
const msg = (over: Record<string, unknown> = {}, from: number = ALICE) => ({
  message_id: nextMessage++,
  from: { id: from, is_bot: false, first_name: "A" },
  chat: { id: from, type: "private" },
  date: 1_700_000_000,
  text: "hello bot",
  ...over,
});
const upd = (over: Record<string, unknown> = {}, from: number = ALICE, id: number = nextUpdate++) => ({ update_id: id, message: msg(over, from) });
const messages = () => ledger.list("main").filter((e) => e.type === "message");

async function started(h: Harness): Promise<void> {
  h.tg.reload();
  await until(() => h.polls() >= 1 || h.calls.some((c) => c.method === "getUpdates"));
}

/** Registers the first Telegram message as a turn: returns its ledger id. */
async function inbound(h: Harness, over: Record<string, unknown> = {}): Promise<number> {
  const before = messages().length;
  h.push(upd(over));
  await until(() => messages().length > before);
  return messages().at(-1)!.id;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "openag-telegram-"));
  db = openDb(dir);
  ledger = createLedger(db);
  createBot(db, { id: "boss", runtime: "api" });
  createRoom(db, { id: "main", leadBotId: "boss" });
  addMember(db, "main", "boss");
  dispatched = [];
  nextUpdate = 1;
});
afterEach(() => {
  for (const c of channels.splice(0)) c.stop();
  vi.restoreAllMocks();
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("telegram channel: setup and transport", () => {
  test("is inert when disabled or without a usable token, and reports configured only for a well formed token", async () => {
    const off = harness();
    expect(off.tg.status()).toMatchObject({ configured: true, enabled: false, connected: false, botUsername: null, lastError: null });
    off.tg.reload();
    await flush();
    expect(off.calls).toEqual([]);
    configure();
    for (const env of [{}, { TELEGRAM_BOT_TOKEN: "not-a-token" }, { TELEGRAM_BOT_TOKEN: "123:abc/../x" }]) {
      const h = harness({ env });
      h.tg.reload();
      await flush();
      expect(h.calls).toEqual([]);
      expect(h.tg.status().configured).toBe(false);
    }
  });

  test("getMe on start, then long polling with allowed_updates [message] and the fixed host; redirects are refused", async () => {
    configure();
    const h = harness();
    await started(h);
    expect(h.calls[0]!.method).toBe("getMe");
    const poll = h.calls.find((c) => c.method === "getUpdates")!;
    expect(poll.body).toMatchObject({ allowed_updates: ["message"], timeout: 25 });
    expect(poll.body).not.toHaveProperty("offset");
    expect(h.tg.status()).toMatchObject({ configured: true, enabled: true, connected: true, botUsername: "openag_test_bot", destination: "main" });
    for (const c of h.calls) {
      expect(c.url.startsWith(`https://api.telegram.org/bot${TOKEN}/`)).toBe(true);
      expect(c.redirect).toBe("error");
    }
  });

  test("a rejected token is reported with a fixed string and retried with back-off; the token never leaks", async () => {
    configure();
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const h = harness({ failFetch: true });
    h.tg.reload();
    await until(() => h.calls.length >= 3);
    expect(h.calls.length).toBeGreaterThanOrEqual(3);
    expect(h.tg.status()).toMatchObject({ connected: false, lastError: "could not reach Telegram" });
    expect(JSON.stringify(h.tg.status())).not.toContain(TOKEN);
    expect(JSON.stringify(log.mock.calls)).not.toContain(TOKEN);
  });
});

describe("telegram channel: inbound filter", () => {
  test("an allowed user's private text becomes an owner message tagged [Telegram] with an origin marker", async () => {
    configure();
    const h = harness();
    await started(h);
    const update = upd({ text: "hello bot", message_id: 555 });
    h.push(update);
    await until(() => dispatched.length > 0);
    expect(dispatched).toEqual([{ botIds: ["boss"], text: "[Telegram] hello bot" }]);
    expect(messages()[0]).toMatchObject({
      actor: "telegram",
      payload: { source: "telegram", telegramUser: String(ALICE), telegram: { chatId: ALICE, messageId: 555 } },
    });
    expect(h.tg.status().lastReceivedAt).toEqual(expect.any(Number));
    expect(h.sends).toEqual([]);
  });

  test("a non-allow-listed sender is ignored and nothing is sent back (also for media)", async () => {
    configure();
    const h = harness();
    await started(h);
    h.push(upd({}, EVE), upd({ text: undefined, photo: [{ file_id: "x" }] }, EVE));
    await flush();
    expect(dispatched).toEqual([]);
    expect(h.sends).toEqual([]);
  });

  test("an empty allow-list admits nobody", async () => {
    configure({ allowedUserIds: [] });
    const h = harness();
    await started(h);
    h.push(upd(), upd({ text: undefined, sticker: {} }));
    await flush();
    expect(dispatched).toEqual([]);
    expect(h.sends).toEqual([]);
  });

  test("groups, channels, bots, edits, other update types and empty text never start a turn", async () => {
    configure();
    const h = harness();
    await started(h);
    h.push(
      upd({ chat: { id: -100123, type: "group" } }),
      upd({ chat: { id: -100124, type: "supergroup" } }),
      upd({ chat: { id: -100125, type: "channel" } }),
      { update_id: nextUpdate++, message: { ...msg(), from: { id: ALICE, is_bot: true } } },
      upd({ edit_date: 1_700_000_100 }),
      { update_id: nextUpdate++, edited_message: msg() },
      { update_id: nextUpdate++, channel_post: msg() },
      { update_id: nextUpdate++, callback_query: { id: "1" } },
      upd({ text: "   " }),
    );
    await flush();
    expect(dispatched).toEqual([]);
    expect(h.sends).toEqual([]);
  });

  test("photos, voice notes, files and stickers from an allowed user get one fixed note each and no turn", async () => {
    configure();
    const h = harness();
    await started(h);
    h.push(upd({ text: undefined, photo: [{}], message_id: 700 }), upd({ text: undefined, voice: {}, message_id: 701 }));
    await until(() => h.sends.length >= 2);
    expect(dispatched).toEqual([]);
    expect(h.sends.map((s) => s.body.text)).toEqual([TEXT_ONLY_NOTE, TEXT_ONLY_NOTE]);
    expect(h.sends.map((s) => (s.body.reply_parameters as { message_id: number }).message_id)).toEqual([700, 701]);
  });

  test("a duplicate update id or Telegram message id is dropped; a user is rate limited", async () => {
    configure();
    const h = harness();
    await started(h);
    const first = upd({ message_id: 800 }, ALICE, 50);
    h.push(first);
    await until(() => dispatched.length === 1);
    h.push(first, upd({ message_id: 800 }, ALICE, 51));
    await flush();
    expect(dispatched).toHaveLength(1);
    h.push(...Array.from({ length: 20 }, (_, i) => upd({ message_id: 900 + i }, ALICE, 200 + i)));
    await flush(100);
    expect(dispatched.length).toBeLessThanOrEqual(10);
    expect(dispatched.length).toBeGreaterThan(1);
  });

  test("an inbound secret is redacted in the ledger", async () => {
    configure();
    const h = harness();
    await started(h);
    h.push(upd({ text: `key sk-abcdefghijklmnopqrstuvwxyz0123456789 and ${TOKEN}` }));
    await until(() => messages().length === 1);
    const stored = JSON.stringify(messages()[0]!.payload);
    expect(stored).not.toContain("sk-abcdefghijklmnopqrstuvwxyz0123456789");
    expect(stored).not.toContain(TOKEN);
  });
});

describe("telegram channel: cursor", () => {
  test("a restart resumes after the stored update id: no replay, nothing dropped", async () => {
    configure();
    const a = harness();
    await started(a);
    a.push(upd({ message_id: 1000 }, ALICE, 70), upd({ text: undefined, photo: [] }, EVE, 71));
    await until(() => messages().length === 1);
    await flush();
    a.tg.stop();

    const b = harness();
    await started(b);
    const poll = b.calls.find((c) => c.method === "getUpdates")!;
    expect(poll.body.offset).toBe(72);
    // Telegram redelivering update 70 (e.g. the response was lost) is not a second turn.
    b.push(upd({ message_id: 1000 }, ALICE, 70), upd({ message_id: 1001 }, ALICE, 72));
    await until(() => messages().length === 2);
    await flush();
    expect(messages()).toHaveLength(2);
    expect(dispatched.map((d) => d.text)).toEqual(["[Telegram] hello bot", "[Telegram] hello bot"]);
  });

  test("the cursor moves in the same transaction as the ledger message", async () => {
    configure();
    const h = harness();
    await started(h);
    h.push(upd({}, ALICE, 90));
    await until(() => messages().length === 1);
    const row = db.prepare("SELECT bot_id, update_id FROM telegram_cursor WHERE id = 1").get();
    expect(row).toEqual({ bot_id: String(BOT_ID), update_id: 90 });
  });

  test("a different bot (token change) starts a fresh sequence", async () => {
    configure();
    const a = harness();
    await started(a);
    a.push(upd({}, ALICE, 500));
    await until(() => messages().length === 1);
    a.tg.stop();
    const b = harness({ botId: 77 });
    await started(b);
    expect(b.calls.find((c) => c.method === "getUpdates")!.body).not.toHaveProperty("offset");
  });
});

describe("telegram channel: replies", () => {
  test("a reply to a Telegram turn goes back as plain text with a reply parameter and no link previews; desk turns stay in the desk", async () => {
    configure();
    const h = harness();
    await started(h);
    const id = await inbound(h, { message_id: 2000 });
    ledger.append("main", "boss", "turn_started", { turnId: "t1", messageId: id });
    ledger.append("main", "boss", "bot_output", { turnId: "t1", text: "hi <b>there</b> https://example.com *x*" });
    ledger.append("main", "boss", "bot_output", { turnId: "other-turn", text: "not for telegram" });
    const desk = ledger.append("main", "user", "message", { text: "desk message" });
    ledger.append("main", "boss", "turn_started", { turnId: "t-desk", messageId: desk.id });
    ledger.append("main", "boss", "bot_output", { turnId: "t-desk", text: "reply to the desk" });
    await until(() => h.sends.length >= 1);
    await flush();
    expect(h.sends).toHaveLength(1);
    expect(h.sends[0]!.body).toEqual({
      chat_id: ALICE,
      text: "hi <b>there</b> https://example.com *x*",
      link_preview_options: { is_disabled: true },
      reply_parameters: { message_id: 2000, allow_sending_without_reply: true },
    });
    expect(h.sends[0]!.body).not.toHaveProperty("parse_mode");
  });

  test("a long reply is split below 4096 characters, in order, and nothing is lost", async () => {
    configure();
    const h = harness();
    await started(h);
    const id = await inbound(h);
    ledger.append("main", "boss", "turn_started", { turnId: "t2", messageId: id });
    const text = Array.from({ length: 12 }, (_, i) => `para${i} ${String(i).repeat(1000)}`).join("\n\n");
    ledger.append("main", "boss", "bot_output", { turnId: "t2", text });
    await until(() => h.sends.length >= 3);
    await flush();
    const parts = h.sends.map((s) => String(s.body.text));
    expect(parts.length).toBeGreaterThan(2);
    for (const p of parts) expect(p.length).toBeLessThan(4096);
    expect(parts.join("\n\n").replace(/\s+/g, "")).toBe(text.replace(/\s+/g, ""));
    expect(parts[0]!.startsWith("para0")).toBe(true);
    expect(h.sends[0]!.body.reply_parameters).toBeDefined();
    expect(h.sends[1]!.body).not.toHaveProperty("reply_parameters");
  });

  test("an approval sends only the fixed waiting text, and an approval-looking message is just a message", async () => {
    configure();
    const h = harness();
    await started(h);
    const id = await inbound(h);
    ledger.append("main", "boss", "turn_started", { turnId: "t3", messageId: id });
    ledger.append("main", "boss", "approval_requested", { approvalId: "a1", turnId: "t3", toolName: "write_file", payload: { path: "/secret/path" } });
    await until(() => h.sends.length >= 1);
    await flush();
    expect(h.sends).toHaveLength(1);
    expect(h.sends[0]!.body.text).toBe(WAITING_FOR_DECISION);
    expect(WAITING_FOR_DECISION).toBe("Waiting for your decision in the OpenAg desk.");
    expect(JSON.stringify(h.sends[0]!.body)).not.toMatch(/secret|write_file|a1/);
    h.push(upd({ text: "approve a1" }));
    await until(() => dispatched.length === 2);
    expect(dispatched.at(-1)!.text).toBe("[Telegram] approve a1");
  });

  test("an open question from a Telegram turn is sent as text; another turn's question is not", async () => {
    configure();
    const h = harness();
    await started(h);
    const id = await inbound(h);
    ledger.append("main", "boss", "turn_started", { turnId: "t4", messageId: id });
    const ins = (qid: string, turn: string) =>
      db.prepare("INSERT INTO work_questions(id,work_id,room_id,bot_id,source_turn_id,prompt,context,source,status,created_at) VALUES(?,NULL,'main','boss',?,'q','ctx','question','open',?)").run(qid, turn, Date.now());
    ins("q1", "t4");
    ledger.append("main", "boss", "message", { text: "Which file do you mean?", questionId: "q1" });
    ins("q2", "desk-turn");
    ledger.append("main", "boss", "message", { text: "desk question", questionId: "q2" });
    await until(() => h.sends.length >= 1);
    await flush();
    expect(h.sends.map((s) => s.body.text)).toEqual(["Which file do you mean?"]);
  });

  test("delegation in the real event order: the specialist stays silent, the lead's final answer comes back", async () => {
    configure();
    const h = harness();
    await started(h);
    const id = await inbound(h, { message_id: 3000 });
    ledger.append("main", "boss", "turn_started", { turnId: "t1", messageId: id });
    ledger.append("main", "boss", "bot_output", { turnId: "t1", text: "@coder please look" });
    ledger.append("main", "boss", "turn_finished", { turnId: "t1", status: "finished" });
    const task = ledger.append("main", "boss", "message", { text: "please look", delegatedBy: "boss" });
    ledger.append("main", "boss", "route", { targets: ["coder"], delegatedBy: "boss", messageId: task.id, turnId: "t1" });
    ledger.append("main", "coder", "turn_started", { turnId: "t2", messageId: task.id });
    ledger.append("main", "coder", "bot_output", { turnId: "t2", text: "specialist detail" });
    ledger.append("main", "coder", "approval_requested", { approvalId: "a9", turnId: "t2", toolName: "write_file" });
    ledger.append("main", "coder", "turn_finished", { turnId: "t2", status: "finished" });
    const result = ledger.append("main", "coder", "message", { text: "Result from @coder: done", replyTo: "boss" });
    ledger.append("main", "coder", "route", { targets: ["boss"], messageId: result.id, turnId: "t2" });
    ledger.append("main", "boss", "turn_started", { turnId: "t3", messageId: result.id });
    ledger.append("main", "boss", "bot_output", { turnId: "t3", text: "final answer" });
    ledger.append("main", "boss", "turn_finished", { turnId: "t3", status: "failed" });
    await until(() => h.sends.length >= 3);
    await flush();
    expect(h.sends.map((s) => s.body.text)).toEqual(["@coder please look", "final answer", TURN_FAILED_NOTE]);
  });

  test("routing survives a restart: the origin is read back from the stored message", async () => {
    configure();
    const a = harness();
    await started(a);
    const id = await inbound(a, { message_id: 4000 });
    a.tg.stop();
    const b = harness();
    await started(b);
    ledger.append("main", "boss", "turn_started", { turnId: "t9", messageId: id });
    ledger.append("main", "boss", "bot_output", { turnId: "t9", text: "after restart" });
    await until(() => b.sends.length >= 1);
    expect(b.sends[0]!.body).toMatchObject({ text: "after restart", reply_parameters: { message_id: 4000 } });
  });

  test("replies stop when the user leaves the allow-list or the channel is disabled", async () => {
    configure();
    const h = harness();
    await started(h);
    const id = await inbound(h);
    ledger.append("main", "boss", "turn_started", { turnId: "t5", messageId: id });
    configure({ allowedUserIds: ["5"] });
    ledger.append("main", "boss", "bot_output", { turnId: "t5", text: "too late" });
    await flush();
    expect(h.sends).toEqual([]);
  });

  test("a 429 honors retry_after once (capped), then gives up with a fixed error", async () => {
    configure();
    const h = harness({
      sendResponse: () => new Response(JSON.stringify({ ok: false, error_code: 429, description: "Too Many Requests: retry after 999 SECRET-BODY", parameters: { retry_after: 999 } }), { status: 429 }),
    });
    await started(h);
    const id = await inbound(h);
    ledger.append("main", "boss", "turn_started", { turnId: "t6", messageId: id });
    ledger.append("main", "boss", "bot_output", { turnId: "t6", text: "x" });
    await until(() => h.sends.length >= 2);
    await flush();
    expect(h.sends).toHaveLength(2);
    expect(h.sleeps).toEqual([30_000]);
    const status = h.tg.status();
    expect(status.lastError).toBe("Telegram rejected the reply: Telegram is rate limiting this bot");
    expect(JSON.stringify(status)).not.toContain("SECRET-BODY");
  });

  test("a 429 followed by success delivers the reply after the advertised wait", async () => {
    configure();
    const h = harness({ sendResponse: (n) => (n === 0 ? new Response(JSON.stringify({ ok: false, error_code: 429, parameters: { retry_after: 3 } }), { status: 429 }) : ok({ message_id: 1 })) });
    await started(h);
    const id = await inbound(h);
    ledger.append("main", "boss", "turn_started", { turnId: "t7", messageId: id });
    ledger.append("main", "boss", "bot_output", { turnId: "t7", text: "x" });
    await until(() => h.sends.length >= 2);
    expect(h.sleeps).toEqual([3000]);
    expect(h.tg.status().lastError).toBeNull();
  });

  test("a failed reply shows an error only until the next reply is delivered", async () => {
    configure();
    const h = harness({ sendResponse: (n) => (n === 0 ? new Response(JSON.stringify({ ok: false, error_code: 400 }), { status: 400 }) : ok({ message_id: 1 })) });
    await started(h);
    const first = await inbound(h);
    ledger.append("main", "boss", "turn_started", { turnId: "t8", messageId: first });
    ledger.append("main", "boss", "bot_output", { turnId: "t8", text: "x" });
    await until(() => h.sends.length >= 1);
    await flush();
    expect(h.tg.status().lastError).toMatch(/^Telegram rejected the reply/);
    const second = await inbound(h);
    ledger.append("main", "boss", "turn_started", { turnId: "t9", messageId: second });
    ledger.append("main", "boss", "bot_output", { turnId: "t9", text: "y" });
    await until(() => h.sends.length >= 2);
    await flush();
    expect(h.tg.status().lastError).toBeNull();
  });
});

describe("telegram channel: lifecycle and secrecy", () => {
  test("disabling stops polling immediately: the in-flight long poll is aborted and nothing more is requested", async () => {
    configure();
    const h = harness();
    await started(h);
    const before = h.calls.length;
    setSetting(db, "telegram", { enabled: false });
    h.tg.reload();
    await flush(60);
    expect(h.calls.length).toBe(before);
    expect(h.tg.status()).toMatchObject({ enabled: false, connected: false });
    // A late delivery to the aborted poll is not processed.
    h.push(upd());
    await flush();
    expect(dispatched).toEqual([]);
  });

  test("a destination that is set but gone pauses inbound with a status error and never falls back", async () => {
    configure({ conversationId: "gone-room" });
    const h = harness();
    h.tg.reload();
    await until(() => h.tg.status().lastError !== null);
    expect(h.tg.status()).toMatchObject({ lastError: "the destination conversation no longer exists", destination: null });
    h.push(upd());
    await flush(60);
    expect(h.calls.some((c) => c.method === "getUpdates")).toBe(false);
    expect(messages()).toEqual([]);
    expect(dispatched).toEqual([]);
    // Fixing the destination resumes: the message that waited is delivered.
    createRoom(db, { id: "gone-room", leadBotId: "boss" });
    addMember(db, "gone-room", "boss");
    await until(() => h.calls.some((c) => c.method === "getUpdates"));
    await until(() => dispatched.length === 1);
    expect(dispatched).toHaveLength(1);
    expect(h.tg.status().lastError).toBeNull();
  });

  test("the destination can be a room that is deleted while polling: the update is not consumed", async () => {
    configure();
    const h = harness();
    await started(h);
    db.prepare("DELETE FROM room_members WHERE room_id = 'main'").run();
    db.prepare("DELETE FROM events WHERE room_id = 'main'").run();
    db.prepare("DELETE FROM rooms WHERE id = 'main'").run();
    h.push(upd({}, ALICE, 300));
    await until(() => h.tg.status().lastError !== null);
    expect(dispatched).toEqual([]);
    expect(db.prepare("SELECT update_id FROM telegram_cursor WHERE id = 1").get()).toBeUndefined();
  });

  test("the token never appears in status, ledger, errors or logs", async () => {
    configure();
    const spies = (["log", "error", "warn", "info", "debug"] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => undefined));
    const h = harness({ sendResponse: () => new Response(`{"ok":false,"description":"bad ${TOKEN}"}`, { status: 400 }) });
    await started(h);
    const id = await inbound(h);
    ledger.append("main", "boss", "turn_started", { turnId: "t8", messageId: id });
    ledger.append("main", "boss", "bot_output", { turnId: "t8", text: `leak? ${TOKEN}` });
    await until(() => h.tg.status().lastError !== null);
    expect(h.tg.status().lastError).toBe("Telegram rejected the reply: Telegram returned HTTP 400");
    expect(JSON.stringify(h.tg.status())).not.toContain(TOKEN);
    expect(JSON.stringify(ledger.list("main"))).not.toContain(TOKEN);
    expect(JSON.stringify(spies.map((s) => s.mock.calls))).not.toContain(TOKEN);
  });
});

describe("telegram helpers and settings", () => {
  test("splitForTelegram cuts at boundaries, keeps order and never splits a surrogate pair", () => {
    expect(splitForTelegram("short")).toEqual(["short"]);
    expect(splitForTelegram("a".repeat(9000)).map((p) => p.length)).toEqual([4000, 4000, 1000]);
    const emoji = "😀".repeat(2500);
    const parts = splitForTelegram(emoji);
    expect(parts.join("")).toBe(emoji);
    for (const p of parts) expect(p.length).toBeLessThanOrEqual(4000);
    expect(splitForTelegram("x".repeat(3000) + "\n\n" + "y".repeat(3000))).toEqual(["x".repeat(3000), "y".repeat(3000)]);
  });

  test("the settings schema accepts numeric ids only and defaults to off", () => {
    expect(() => setSetting(db, "telegram", { enabled: true, allowedUserIds: ["alice"], conversationId: "" })).toThrow();
    expect(() => setSetting(db, "telegram", { enabled: true, allowedUserIds: ["0"], conversationId: "" })).toThrow();
    expect(() => setSetting(db, "telegram", { enabled: true, allowedUserIds: ["1", "1"], conversationId: "" })).toThrow();
    expect(() => setSetting(db, "telegram", { enabled: true, allowedUserIds: ["1"], conversationId: "../x" })).toThrow();
    expect(setSetting(db, "telegram", { enabled: true, allowedUserIds: ["123456789"], conversationId: "" })).toEqual({ enabled: true, allowedUserIds: ["123456789"], conversationId: "" });
    expect(createTelegramChannel({ db, ledger, ingress: createIngress({ ledger, dispatch: () => {} }), env: {} }).status()).toMatchObject({ enabled: true, configured: false });
  });
});
