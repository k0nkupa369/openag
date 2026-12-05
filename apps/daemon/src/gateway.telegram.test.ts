import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createApprovals } from "./approvals.js";
import { createAuth } from "./auth.js";
import { openDb, type Db } from "./db/index.js";
import { createGateway } from "./gateway.js";
import { createLedger } from "./ledger.js";
import { addMember, createBot, createRoom } from "./rooms.js";
import { withoutOwnerSecrets } from "./runtimes/acp.js";

const OWNER = "owner-telegram-token";
const TOKEN = "123456789:AAExampleTokenForTestsOnly_abcdefghij12";
let dir: string;
let db: Db;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "openag-gw-telegram-"));
  db = openDb(dir);
  createBot(db, { id: "boss", runtime: "api" });
  createRoom(db, { id: "main", leadBotId: "boss" });
  addMember(db, "main", "boss");
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

const status = { configured: true, enabled: true, connected: true, botUsername: "openag_bot", lastReceivedAt: 1_700_000_000_000, lastError: null, destination: "main", allowedUserIds: ["111222333"] };

function setup() {
  const ledger = createLedger(db);
  const auth = createAuth({ db, ownerToken: OWNER });
  const telegram = { reload: vi.fn(), status: vi.fn(() => ({ ...status })) };
  const app = createGateway({ db, ledger, approvals: createApprovals(db, ledger), auth, dispatch: () => {}, deskDir: join(dir, "none"), telegram });
  const limited = auth.createDevice("phone").token;
  const full = auth.createDevice("laptop", "owner", "full").token;
  const h = (t: string) => ({ authorization: `Bearer ${t}`, "content-type": "application/json" });
  return { app, ledger, telegram, owner: h(OWNER), limited: h(limited), full: h(full) };
}
const value = { enabled: true, allowedUserIds: ["111222333"], conversationId: "" };
const put = (app: ReturnType<typeof setup>["app"], headers: Record<string, string>, body: unknown) => app.request("/settings/telegram", { method: "PUT", headers, body: JSON.stringify(body) });

describe("telegram routes", () => {
  test("only the owner or a Full device can change the setting; the change reloads the channel", async () => {
    const { app, telegram, owner, limited, full } = setup();
    expect((await put(app, limited, value)).status).toBe(403);
    expect(telegram.reload).not.toHaveBeenCalled();
    expect((await put(app, owner, value)).status).toBe(200);
    expect((await put(app, full, { ...value, allowedUserIds: ["5"] })).status).toBe(200);
    expect(telegram.reload).toHaveBeenCalledTimes(2);
    expect((await app.request("/settings/telegram", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(value) })).status).toBe(401);
  });

  test("invalid values are rejected: non-numeric ids, bad conversation ids, unknown or hidden conversations", async () => {
    const { app, telegram, owner } = setup();
    expect((await put(app, owner, { ...value, allowedUserIds: ["alice"] })).status).toBe(400);
    expect((await put(app, owner, { ...value, conversationId: "../x" })).status).toBe(400);
    expect((await put(app, owner, { ...value, conversationId: "nope" })).status).toBe(400);
    expect((await put(app, owner, { ...value, conversationId: "_system" })).status).toBe(400);
    expect((await put(app, owner, { ...value, conversationId: "main" })).status).toBe(200);
    expect(telegram.reload).toHaveBeenCalledTimes(1);
  });

  test("the allow-list is masked for a Limited device in GET /settings and shown to the owner and a Full device", async () => {
    const { app, owner, limited, full } = setup();
    await put(app, owner, value);
    const read = async (headers: Record<string, string>) => ((await (await app.request("/settings", { headers })).json()) as { settings: { telegram: { allowedUserIds: string[]; enabled: boolean } } }).settings.telegram;
    expect(await read(owner)).toMatchObject({ enabled: true, allowedUserIds: ["111222333"] });
    expect(await read(full)).toMatchObject({ allowedUserIds: ["111222333"] });
    expect(await read(limited)).toMatchObject({ enabled: true, allowedUserIds: [] });
  });

  test("the audit event records how many ids, not which", async () => {
    const { app, ledger, owner } = setup();
    await put(app, owner, value);
    const ev = ledger.list("_system").filter((e) => e.type === "config" && (e.payload as { key?: string }).key === "telegram");
    expect(JSON.stringify(ev)).not.toContain("111222333");
    expect(ev.at(-1)!.payload).toMatchObject({ to: { enabled: true, allowedUserIds: 1 } });
  });

  test("GET /telegram/status needs auth, returns the exact shape and hides user ids from Limited devices; never the token", async () => {
    const { app, owner, limited, full } = setup();
    expect((await app.request("/telegram/status")).status).toBe(401);
    const lim = await app.request("/telegram/status", { headers: limited });
    expect(lim.status).toBe(200);
    const limBody = await lim.json();
    expect(Object.keys(limBody).sort()).toEqual(["botUsername", "configured", "connected", "destination", "enabled", "lastError", "lastReceivedAt"]);
    expect(limBody).toEqual({ configured: true, enabled: true, connected: true, botUsername: "openag_bot", lastReceivedAt: 1_700_000_000_000, lastError: null, destination: "main" });
    for (const headers of [owner, full]) {
      const body = await (await app.request("/telegram/status", { headers })).json();
      expect(body).toEqual({ ...limBody, allowedUserIds: ["111222333"] });
    }
    expect(JSON.stringify([limBody])).not.toContain(TOKEN);
  });

  test("without a channel the status says not configured", async () => {
    const ledger = createLedger(db);
    const auth = createAuth({ db, ownerToken: OWNER });
    const app = createGateway({ db, ledger, approvals: createApprovals(db, ledger), auth, dispatch: () => {}, deskDir: join(dir, "none") });
    const res = await app.request("/telegram/status", { headers: { authorization: `Bearer ${OWNER}` } });
    expect(await res.json()).toEqual({ configured: false, enabled: false, connected: false, botUsername: null, lastReceivedAt: null, lastError: null, destination: null, allowedUserIds: [] });
  });

  test("/telegram is an API segment: a desk file can never shadow it", async () => {
    const { app } = setup();
    expect((await app.request("/telegram/status")).status).toBe(401);
  });
});

describe("agent processes never get the Telegram token", () => {
  test("withoutOwnerSecrets strips TELEGRAM_BOT_TOKEN (and any TELEGRAM_ variable)", () => {
    const env = withoutOwnerSecrets({ PATH: "/usr/bin", TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_OTHER: "x", HOME: "/h" });
    expect(Object.keys(env).sort()).toEqual(["HOME", "PATH"]);
    expect(JSON.stringify(env)).not.toContain(TOKEN);
  });
});
