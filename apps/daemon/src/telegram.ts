import type { Db } from "./db/index.js";
import { deliveryStatus, resolveDeliveryRoom } from "./delivery.js";
import type { Ingress } from "./ingress.js";
import type { Ledger, LedgerEvent } from "./ledger.js";
import { getDefaultRedactor, type Redactor } from "./redact.js";
import { findDirectChat } from "./roomcreation.js";
import { getRoom } from "./rooms.js";
import { getSetting } from "./settings.js";

/**
 * Telegram channel: the same bots answer one allow-listed owner in a private Telegram chat. Outbound-only networking (no
 * tunnel, no webhook, no new ingress route): the daemon long-polls `getUpdates`. Rules that keep it safe:
 * - OFF by default; the bot token is read ONLY from env (`TELEGRAM_BOT_TOKEN`), registered with the redactor, never stored,
 *   returned, logged or passed to an agent process. The Bot API puts the token in the URL path, so a request URL is never
 *   logged or kept, errors are fixed short strings and a response body is never echoed;
 * - only private chats, only an explicitly allowed numeric user id (empty = nobody, and nothing is sent back to anyone
 *   else), never a bot, never an edit, never a group or channel;
 * - an accepted message is an ordinary message in the configured conversation (actor `telegram`, text prefixed
 *   `[Telegram]`, redacted by the ledger), rate limited and de-duplicated; it gets the same policy gate and approvals as a
 *   desk message and is never vector-indexed (source tag `telegram:<user id>`);
 * - APPROVALS ARE NEVER DECIDED FROM TELEGRAM: it only gets "Waiting for your decision in the OpenAg desk.";
 * - only replies to Telegram-originated messages go back (the reply, an open question, a failure line), as plain text with
 *   link previews off, split in order below the 4096 character limit;
 * - the poll cursor (last processed update id) is written in the same transaction as the ledger message, so a restart
 *   neither replays nor drops a message; a conversation that is set but gone pauses polling (messages wait on Telegram's
 *   side, within its 24 hour retention) and never falls back to another conversation.
 */

const API_HOST = "https://api.telegram.org";
const TOKEN_RE = /^[0-9]{5,20}:[A-Za-z0-9_-]{20,80}$/;
const POLL_TIMEOUT_S = 25;
const POLL_LIMIT = 20;
const REQUEST_TIMEOUT_MS = 10_000;
const MAX_BODY_CHARS = 2_000_000;
const MAX_INBOUND_CHARS = 4000;
const MAX_OUTBOUND_CHARS = 4000; // Telegram allows 4096; the margin keeps a surrogate split or a counting difference harmless
const PER_USER_PER_MIN = 10;
const SEEN_MAX = 500;
const ORIGINS_MAX = 300;
const BACKOFF_MIN_MS = 1_000;
const BACKOFF_MAX_MS = 60_000;
const PAUSED_RECHECK_MS = 5_000;
const RETRY_AFTER_CAP_S = 30;
const SEND_GAP_MS = 350;

export const WAITING_FOR_DECISION = "Waiting for your decision in the OpenAg desk.";
export const TEXT_ONLY_NOTE = "Only text messages are supported here.";
export const TURN_FAILED_NOTE = "That turn failed. See the desk for details.";

export interface TelegramStatus {
  /** `TELEGRAM_BOT_TOKEN` is present and well formed (the value is never reported). */
  configured: boolean;
  enabled: boolean;
  connected: boolean;
  botUsername: string | null;
  /** Epoch ms of the last accepted inbound message. */
  lastReceivedAt: number | null;
  lastError: string | null;
  /** Resolved conversation id, null when there is none (yet). */
  destination: string | null;
  allowedUserIds: string[];
}

export interface TelegramDeps {
  db: Db;
  ledger: Ledger;
  ingress: Ingress;
  env?: NodeJS.ProcessEnv;
  fetch?: typeof fetch;
  now?: () => number;
  redactor?: Redactor;
  /** Test hook: poll error back-off. */
  backoff?: { minMs: number; maxMs: number };
  /** Test hook: how long a paused (destination gone) channel waits before it checks again. */
  pausedRecheckMs?: number;
  /** Test hook: waits used by outbound sends (429 retry_after, the gap between split messages). */
  sleep?: (ms: number) => Promise<void>;
  sendGapMs?: number;
  /** Test hook: long-poll timeout in seconds. */
  pollTimeoutS?: number;
}

export interface TelegramChannel {
  /** (Re)reads the setting and env, then starts, restarts or stops polling. Never throws. */
  reload(): void;
  stop(): void;
  status(): TelegramStatus;
}

interface Origin {
  chatId: number;
  messageId: number;
  userId: string;
  /** A delegated specialist's own turn: its output and notices stay in the desk; only the lead's answer is relayed. */
  silent?: boolean;
}

type CallResult = { ok: true; result: unknown } | { ok: false; status: number; retryAfter: number | null };
type Outcome = "ignored" | "posted" | "retry";

class TelegramError extends Error {
  constructor(message: string, readonly retryAfterMs: number | null = null) {
    super(message);
  }
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
const int = (v: unknown): number | null => (typeof v === "number" && Number.isSafeInteger(v) ? v : null);

/** Fixed vocabulary for a failed call: never the response body, never the URL. */
function describeFailure(r: { status: number }): string {
  if (r.status === 401) return "Telegram rejected the bot token";
  if (r.status === 409) return "another getUpdates consumer or a webhook is using this bot";
  if (r.status === 429) return "Telegram is rate limiting this bot";
  return `Telegram returned HTTP ${Math.trunc(r.status) || 0}`;
}

/** Splits at paragraph, line or word boundaries below the limit; falls back to a hard cut that never splits a surrogate pair. */
export function splitForTelegram(text: string, max = MAX_OUTBOUND_CHARS): string[] {
  const out: string[] = [];
  let rest = text;
  while (rest.length > max) {
    let cut = rest.lastIndexOf("\n\n", max);
    if (cut < max / 2) cut = rest.lastIndexOf("\n", max);
    if (cut < max / 2) cut = rest.lastIndexOf(" ", max);
    if (cut < max / 2) {
      cut = max;
      const prev = rest.charCodeAt(cut - 1);
      if (prev >= 0xd800 && prev <= 0xdbff) cut--;
    }
    const head = rest.slice(0, cut).trimEnd();
    if (head !== "") out.push(head);
    rest = rest.slice(cut).trimStart();
  }
  if (rest.trim() !== "") out.push(rest);
  return out;
}

export function createTelegramChannel(deps: TelegramDeps): TelegramChannel {
  const { db, ledger, ingress } = deps;
  const env = deps.env ?? process.env;
  const doFetch = deps.fetch ?? ((input, init) => fetch(input, init));
  const now = deps.now ?? (() => Date.now());
  const redactor = deps.redactor ?? getDefaultRedactor();
  const backoff = deps.backoff ?? { minMs: BACKOFF_MIN_MS, maxMs: BACKOFF_MAX_MS };
  const pausedRecheckMs = deps.pausedRecheckMs ?? PAUSED_RECHECK_MS;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const sendGapMs = deps.sendGapMs ?? SEND_GAP_MS;
  const pollTimeoutS = deps.pollTimeoutS ?? POLL_TIMEOUT_S;

  let generation = 0; // bumped by every reload/stop: a stale loop sees a different value and stands down
  let controller: AbortController | null = null;
  let connected = false;
  let me: { id: number; username: string | null } | null = null;
  let cursor: number | null = null;
  let lastReceivedAt: number | null = null;
  let pollError: string | null = null;
  let destinationError: string | null = null;
  let sendError: string | null = null;

  const seen = new Set<string>();
  const seenOrder: string[] = [];
  const userHits = new Map<string, number[]>();
  const originByMessage = new Map<number, Origin>();
  const originByTurn = new Map<string, Origin>();
  const questionsSent = new Set<string>();
  let outbox: Promise<void> = Promise.resolve();

  const remember = <K, V>(map: Map<K, V>, key: K, value: V) => {
    map.set(key, value);
    if (map.size > ORIGINS_MAX) map.delete(map.keys().next().value as K);
  };

  /** The token, or null when absent or malformed. Registered with the redactor every time it is read. */
  function token(): string | null {
    const value = env.TELEGRAM_BOT_TOKEN;
    if (!value || !TOKEN_RE.test(value)) return null;
    redactor.addSecret(value);
    return value;
  }

  // ---- destination -----------------------------------------------------------------------------------------------

  /** Read-only: never creates the default bot's chat. */
  function passiveDestination(): { ok: boolean; roomId: string | null; error: string | null } {
    const cfg = getSetting(db, "telegram");
    if (cfg.conversationId !== "") {
      const room = getRoom(db, cfg.conversationId);
      return room && !room.id.startsWith("_") ? { ok: true, roomId: room.id, error: null } : { ok: false, roomId: null, error: "the destination conversation no longer exists" };
    }
    const d = deliveryStatus(db);
    if (d.state === "missing") return { ok: false, roomId: null, error: "there is no conversation to deliver to" };
    if (d.via === "setting") return { ok: true, roomId: d.roomId, error: null };
    return { ok: true, roomId: deliveryBotChat(), error: null };
  }

  function deliveryBotChat(): string | null {
    const botId = getSetting(db, "defaultBot").botId;
    return botId === null ? null : findDirectChat(db, botId)?.id ?? null;
  }

  /** The conversation an accepted message lands in. The default chat is created on first use. */
  function resolveDestination(): string | null {
    const cfg = getSetting(db, "telegram");
    if (cfg.conversationId !== "") {
      const room = getRoom(db, cfg.conversationId);
      return room && !room.id.startsWith("_") ? room.id : null;
    }
    return resolveDeliveryRoom(db, ledger);
  }

  // ---- Telegram API ----------------------------------------------------------------------------------------------

  async function call(method: string, params: Record<string, unknown>, tk: string, signal: AbortSignal | undefined, timeoutMs: number): Promise<CallResult> {
    const timeout = AbortSignal.timeout(timeoutMs);
    const res = await doFetch(`${API_HOST}/bot${tk}/${method}`, {
      method: "POST",
      redirect: "error",
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      headers: { "content-type": "application/json" },
      body: JSON.stringify(params),
    });
    const text = await res.text();
    let json: unknown = null;
    if (text.length <= MAX_BODY_CHARS) {
      try {
        json = JSON.parse(text);
      } catch {
        json = null;
      }
    }
    if (res.ok && isRecord(json) && json.ok === true) return { ok: true, result: json.result };
    const parameters = isRecord(json) && isRecord(json.parameters) ? json.parameters : {};
    return { ok: false, status: res.status, retryAfter: int(parameters.retry_after) };
  }

  async function must(method: string, params: Record<string, unknown>, tk: string, signal: AbortSignal, timeoutMs: number): Promise<unknown> {
    const r = await call(method, params, tk, signal, timeoutMs);
    if (r.ok) return r.result;
    throw new TelegramError(describeFailure(r), r.status === 429 && r.retryAfter !== null ? Math.min(RETRY_AFTER_CAP_S * 2, Math.max(1, r.retryAfter)) * 1000 : null);
  }

  // ---- cursor ----------------------------------------------------------------------------------------------------

  function loadCursor(botId: number): void {
    const row = db.prepare("SELECT bot_id, update_id FROM telegram_cursor WHERE id = 1").get() as { bot_id: string; update_id: number } | undefined;
    if (row && row.bot_id === String(botId)) {
      cursor = row.update_id;
    } else {
      // A different bot (token change) has its own update id sequence.
      if (row) db.prepare("DELETE FROM telegram_cursor WHERE id = 1").run();
      cursor = null;
    }
  }

  function advance(updateId: number): void {
    if (!me) return;
    db.prepare(
      `INSERT INTO telegram_cursor (id, bot_id, update_id, updated_at) VALUES (1, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET bot_id = excluded.bot_id, update_id = excluded.update_id, updated_at = excluded.updated_at
       WHERE excluded.update_id > telegram_cursor.update_id OR telegram_cursor.bot_id != excluded.bot_id`,
    ).run(String(me.id), updateId, now());
    cursor = Math.max(cursor ?? 0, updateId);
  }

  // ---- inbound ---------------------------------------------------------------------------------------------------

  function rateLimited(user: string): boolean {
    const t = now();
    const hits = (userHits.get(user) ?? []).filter((x) => x > t - 60_000);
    if (hits.length >= PER_USER_PER_MIN) {
      userHits.set(user, hits);
      return true;
    }
    hits.push(t);
    userHits.set(user, hits);
    return false;
  }

  /** Gives back the slot of an update that will be retried, so a retry loop cannot rate-limit the message away. */
  function refund(user: string): void {
    userHits.get(user)?.pop();
  }

  /** Filter order: message update, private chat, allowed sender, not a bot, text (media gets a note), not an edit, rate limit. */
  async function processUpdate(update: Record<string, unknown>, updateId: number): Promise<Outcome> {
    const m = update.message;
    if (!isRecord(m)) return "ignored";
    const chat = m.chat;
    if (!isRecord(chat) || chat.type !== "private") return "ignored";
    const chatId = int(chat.id);
    const from = m.from;
    const fromId = isRecord(from) ? int(from.id) : null;
    const messageId = int(m.message_id);
    if (chatId === null || fromId === null || messageId === null || !isRecord(from)) return "ignored";
    const userId = String(fromId);
    if (!getSetting(db, "telegram").allowedUserIds.includes(userId)) return "ignored";
    if (from.is_bot === true) return "ignored";
    const text = str(m.text);
    if (text === null) {
      // Photos, voice notes, files and stickers: one fixed note per message, within the same per-user budget.
      if (!rateLimited(userId)) sendPlain({ chatId, messageId, userId }, TEXT_ONLY_NOTE);
      return "ignored";
    }
    if (m.edit_date !== undefined) return "ignored";
    if (text.trim() === "") return "ignored";
    const key = `${chatId}:${messageId}`;
    if (seen.has(key)) return "ignored";
    seen.add(key);
    seenOrder.push(key);
    if (seenOrder.length > SEEN_MAX) seen.delete(seenOrder.shift()!);
    if (rateLimited(userId)) return "ignored";
    const roomId = resolveDestination();
    const room = roomId ? getRoom(db, roomId) : undefined;
    if (!room) {
      // Nothing is consumed: the update stays on Telegram's side until the owner fixes the destination.
      seen.delete(key);
      refund(userId);
      destinationError = "the destination conversation no longer exists";
      return "retry";
    }
    destinationError = null;
    const origin: Origin = { chatId, messageId, userId };
    let stored = false;
    try {
      await ingress.post(room, `[Telegram] ${text.slice(0, MAX_INBOUND_CHARS)}`, {
        actor: "telegram",
        extra: { source: "telegram", telegramUser: userId, telegram: { chatId, messageId } },
        // Inside the ledger transaction and before dispatch: the cursor moves with the message, and the first turn event
        // already finds its origin.
        onMessage: (stored_) => {
          stored = true;
          remember(originByMessage, stored_.id, origin);
          advance(updateId);
        },
      });
    } catch {
      if (!stored) {
        seen.delete(key);
        refund(userId);
        sendError = "could not post the Telegram message to the conversation";
        return "retry";
      }
      sendError = "could not route the Telegram message";
    }
    lastReceivedAt = now();
    return "posted";
  }

  // ---- outbound --------------------------------------------------------------------------------------------------

  /** One sendMessage with a single bounded retry on 429. Returns whether it was delivered. */
  async function sendOne(tk: string, chatId: number, text: string, replyTo?: number): Promise<boolean> {
    const params: Record<string, unknown> = {
      chat_id: chatId,
      text,
      link_preview_options: { is_disabled: true },
      ...(replyTo !== undefined ? { reply_parameters: { message_id: replyTo, allow_sending_without_reply: true } } : {}),
    };
    for (let attempt = 0; attempt < 2; attempt++) {
      const r = await call("sendMessage", params, tk, undefined, REQUEST_TIMEOUT_MS);
      if (r.ok) {
        sendError = null;
        return true;
      }
      if (r.status === 429 && attempt === 0) {
        await sleep(Math.min(RETRY_AFTER_CAP_S, Math.max(1, r.retryAfter ?? 1)) * 1000);
        continue;
      }
      sendError = `Telegram rejected the reply: ${describeFailure(r)}`;
      return false;
    }
    return false;
  }

  function sendPlain(origin: Origin, text: string): void {
    if (origin.silent) return;
    const chunks = splitForTelegram(text);
    if (chunks.length === 0) return;
    outbox = outbox
      .then(async () => {
        const tk = token();
        if (!tk) return;
        for (const [i, chunk] of chunks.entries()) {
          if (!getSetting(db, "telegram").enabled) return;
          if (i > 0 && sendGapMs > 0) await sleep(sendGapMs);
          if (!(await sendOne(tk, origin.chatId, chunk, i === 0 ? origin.messageId : undefined))) return;
        }
      })
      .catch(() => {
        sendError = "could not reach Telegram";
      });
  }

  // ---- routing replies back --------------------------------------------------------------------------------------

  function originForMessage(messageId: number, roomId: string): Origin | undefined {
    const known = originByMessage.get(messageId);
    if (known) return known;
    // After a restart the in-memory map is empty: the message itself carries the origin.
    const event = ledger.get(messageId);
    if (!event || event.roomId !== roomId || event.actor !== "telegram" || !isRecord(event.payload) || event.payload.source !== "telegram") return undefined;
    const t = event.payload.telegram;
    const user = str(event.payload.telegramUser);
    const chatId = isRecord(t) ? int(t.chatId) : null;
    const origin = isRecord(t) && chatId !== null && int(t.messageId) !== null && user !== null ? { chatId, messageId: t.messageId as number, userId: user } : undefined;
    if (origin) remember(originByMessage, messageId, origin);
    return origin;
  }

  function originForTurn(turnId: string, roomId: string): Origin | undefined {
    const known = originByTurn.get(turnId);
    if (known) return known;
    const row = db.prepare("SELECT state_json FROM turns WHERE id = ? AND room_id = ?").get(turnId, roomId) as { state_json: string | null } | undefined;
    if (!row?.state_json) return undefined;
    let messageId: unknown;
    try {
      messageId = (JSON.parse(row.state_json) as { messageId?: unknown }).messageId;
    } catch {
      return undefined;
    }
    const origin = typeof messageId === "number" ? originForMessage(messageId, roomId) : undefined;
    if (origin) remember(originByTurn, turnId, origin);
    return origin;
  }

  function onLedger(e: LedgerEvent): void {
    try {
      handleLedger(e);
    } catch {
      sendError = "could not relay a conversation event to Telegram";
    }
  }

  function handleLedger(e: LedgerEvent): void {
    if (e.type !== "turn_started" && e.type !== "route" && e.type !== "bot_output" && e.type !== "approval_requested" && e.type !== "turn_finished" && e.type !== "message") return;
    if (e.roomId.startsWith("_")) return;
    const cfg = getSetting(db, "telegram");
    if (!cfg.enabled) return;
    const p = isRecord(e.payload) ? e.payload : {};
    if (e.type === "message") {
      // An open question from the agent of a Telegram turn: its text goes back so a short answer can be sent from Telegram.
      const questionId = str(p.questionId);
      if (!questionId || e.actor === "user" || e.actor === "telegram" || e.actor === "slack" || questionsSent.has(questionId)) return;
      const q = db.prepare("SELECT source_turn_id, status FROM work_questions WHERE id = ? AND room_id = ?").get(questionId, e.roomId) as { source_turn_id: string | null; status: string } | undefined;
      if (!q || q.status !== "open" || !q.source_turn_id) return;
      const origin = originForTurn(q.source_turn_id, e.roomId);
      if (!origin || !cfg.allowedUserIds.includes(origin.userId) || typeof p.text !== "string" || p.text.trim() === "") return;
      questionsSent.add(questionId);
      if (questionsSent.size > ORIGINS_MAX) questionsSent.delete(questionsSent.values().next().value as string);
      sendPlain(origin, p.text);
      return;
    }
    const turnId = str(p.turnId);
    const origin = turnId ? originForTurn(turnId, e.roomId) : undefined;
    switch (e.type) {
      case "turn_started": {
        const found = typeof p.messageId === "number" ? originForMessage(p.messageId, e.roomId) : undefined;
        if (found && turnId) remember(originByTurn, turnId, found);
        break;
      }
      case "route": {
        // These arrive AFTER the parent turn finished, so mappings are kept (bounded) rather than dropped on finish.
        if (!origin || typeof p.messageId !== "number") break;
        // Work handed to a specialist: its own turn is tracked but SILENT. Its result going back to the lead is relayed
        // again, so the lead's final answer lands in the same chat.
        remember(originByMessage, p.messageId, p.delegatedBy !== undefined ? { ...origin, silent: true } : { chatId: origin.chatId, messageId: origin.messageId, userId: origin.userId });
        break;
      }
      case "bot_output":
        if (origin && cfg.allowedUserIds.includes(origin.userId) && typeof p.text === "string" && p.text.trim() !== "") sendPlain(origin, p.text);
        break;
      case "approval_requested":
        // No tool, no payload, no approval id: approvals are decided in the desk only.
        if (origin && cfg.allowedUserIds.includes(origin.userId)) sendPlain(origin, WAITING_FOR_DECISION);
        break;
      case "turn_finished":
        if (origin && p.status === "failed" && cfg.allowedUserIds.includes(origin.userId)) sendPlain(origin, TURN_FAILED_NOTE);
        break;
      default:
        break;
    }
  }
  ledger.subscribe("*", onLedger);

  // ---- polling ---------------------------------------------------------------------------------------------------

  const wait = (ms: number, signal: AbortSignal) =>
    new Promise<void>((resolve) => {
      if (signal.aborted) return resolve();
      const done = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      timer.unref?.();
      signal.addEventListener("abort", done, { once: true });
    });

  async function run(gen: number, signal: AbortSignal): Promise<void> {
    let delay = backoff.minMs;
    const alive = () => gen === generation && !signal.aborted;
    while (alive()) {
      try {
        const tk = token();
        if (!tk || !getSetting(db, "telegram").enabled) return;
        if (!me) {
          const info = await must("getMe", {}, tk, signal, REQUEST_TIMEOUT_MS);
          const id = isRecord(info) && info.is_bot === true ? int(info.id) : null;
          if (id === null) throw new TelegramError("Telegram did not describe a bot for this token");
          if (!alive()) return;
          me = { id, username: isRecord(info) ? str(info.username) : null };
          loadCursor(id);
          resolveDestination(); // creates the default bot's chat on first use, so the destination is concrete
          connected = true;
          pollError = null;
        }
        const dest = passiveDestination();
        if (!dest.ok) {
          // Paused: nothing is consumed, nothing falls back to another conversation.
          destinationError = dest.error;
          await wait(pausedRecheckMs, signal);
          continue;
        }
        destinationError = null;
        const result = await must(
          "getUpdates",
          { ...(cursor !== null ? { offset: cursor + 1 } : {}), timeout: pollTimeoutS, limit: POLL_LIMIT, allowed_updates: ["message"] },
          tk,
          signal,
          (pollTimeoutS + 15) * 1000,
        );
        if (!alive()) return;
        connected = true;
        pollError = null;
        delay = backoff.minMs;
        if (!Array.isArray(result)) throw new TelegramError("Telegram sent an unexpected reply");
        let retry = false;
        for (const u of result) {
          if (!alive()) return;
          const updateId = isRecord(u) ? int(u.update_id) : null;
          if (!isRecord(u) || updateId === null) continue;
          if (cursor !== null && updateId <= cursor) continue;
          const outcome = await processUpdate(u, updateId);
          if (outcome === "retry") {
            retry = true;
            break;
          }
          advance(updateId);
        }
        if (retry) await wait(pausedRecheckMs, signal);
      } catch (err) {
        if (!alive()) return;
        connected = false;
        // Fixed strings only: an error object from fetch can carry the request URL, which contains the token.
        pollError = err instanceof TelegramError ? err.message : "could not reach Telegram";
        const wanted = err instanceof TelegramError && err.retryAfterMs !== null ? err.retryAfterMs : delay;
        delay = Math.min(backoff.maxMs, delay * 2);
        await wait(Math.max(wanted, backoff.minMs), signal);
      }
    }
  }

  function stop(): void {
    generation++;
    connected = false;
    controller?.abort();
    controller = null;
  }

  return {
    reload() {
      stop();
      me = null;
      pollError = null;
      destinationError = null;
      sendError = null;
      const tk = token(); // registers the secret even while the channel is off
      if (!tk || !getSetting(db, "telegram").enabled) return;
      controller = new AbortController();
      void run(generation, controller.signal).catch(() => {
        pollError = "could not reach Telegram";
      });
    },
    stop,
    status() {
      const cfg = getSetting(db, "telegram");
      const dest = passiveDestination();
      return {
        configured: token() !== null,
        enabled: cfg.enabled,
        connected: cfg.enabled && connected,
        botUsername: cfg.enabled ? me?.username ?? null : null,
        lastReceivedAt,
        lastError: cfg.enabled ? destinationError ?? pollError ?? sendError : null,
        destination: dest.roomId,
        allowedUserIds: cfg.allowedUserIds,
      };
    },
  };
}
