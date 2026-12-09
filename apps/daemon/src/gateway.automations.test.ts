import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createApprovals } from "./approvals.js";
import { createAuth } from "./auth.js";
import { createAutomationManager, type AutomationManager } from "./automations.js";
import { type Db, openDb } from "./db/index.js";
import { createGateway } from "./gateway.js";
import { createLedger, type Ledger } from "./ledger.js";
import { addMember, createBot, createRoom } from "./rooms.js";
import { createScheduler } from "./scheduler.js";
import { createRunner } from "./runtimes/runner.js";
import { defaultTools } from "./runtimes/tools.js";
import { createWakeFilter } from "./wake.js";

const TOKEN = "test-token";
const auth = { authorization: `Bearer ${TOKEN}` };
const json = { ...auth, "content-type": "application/json" };
const SECRET = "SECRET-PROMPT-TEXT";

let dir: string;
let db: Db;
let ledger: Ledger;
let manager: AutomationManager;
let app: ReturnType<typeof createGateway>;
let turns = 0;
let authz: ReturnType<typeof createAuth>;

const valid = {
  name: "Digest",
  scheduleCron: "0 10 * * *",
  botId: "boss",
  roomId: "main",
  prompt: SECRET,
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "openag-gw-auto-"));
  db = openDb(dir);
  createBot(db, { id: "boss", runtime: "api" });
  createRoom(db, { id: "main", leadBotId: "boss" });
  addMember(db, "main", "boss");
  ledger = createLedger(db);
  const approvals = createApprovals(db, ledger);
  turns = 0;
  const runner = createRunner({
    db,
    ledger,
    approvals,
    dataDir: dir,
    runtimes: {
      api: {
        async runTurn() {
          turns++;
        },
      },
      acp: { async runTurn() {} },
    },
    tools: defaultTools,
  });
  manager = createAutomationManager({ db, ledger, runner, scheduler: createScheduler(), wake: createWakeFilter({ db, ledger, tz: "UTC" }), tz: "UTC" });
  app = createGateway({
    db,
    ledger,
    approvals,
    auth: (authz = createAuth({ db, ownerToken: TOKEN })),
    dispatch: () => undefined,
    deskDir: join(dir, "no-desk"),
    tz: "UTC",
    automations: manager,
  });
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

const post = (path: string, body: unknown) => app.request(path, { method: "POST", headers: json, body: JSON.stringify(body) });
const put = (path: string, body: unknown) => app.request(path, { method: "PUT", headers: json, body: JSON.stringify(body) });

describe("/automations auth", () => {
  test("every route requires the bearer token", async () => {
    expect((await app.request("/automations")).status).toBe(401);
    expect((await app.request("/automations", { method: "POST", body: JSON.stringify(valid) })).status).toBe(401);
    expect((await app.request("/automations/auto_x", { method: "DELETE" })).status).toBe(401);
    expect((await app.request("/automations/auto_x/run", { method: "POST" })).status).toBe(401);
  });
});

describe("/automations CRUD", () => {
  test("POST creates (201), GET lists and fetches, PUT patches (200), DELETE removes (204)", async () => {
    const created = await post("/automations", valid);
    expect(created.status).toBe(201);
    const { automation } = (await created.json()) as { automation: { id: string; prompt: string; enabled: boolean } };
    expect(automation).toMatchObject({ prompt: SECRET, enabled: true });

    const list = (await (await app.request("/automations", { headers: auth })).json()) as { automations: unknown[] };
    expect(list.automations).toHaveLength(1);

    const one = await app.request(`/automations/${automation.id}`, { headers: auth });
    expect(one.status).toBe(200);

    const patched = await put(`/automations/${automation.id}`, { enabled: false });
    expect(patched.status).toBe(200);
    expect(((await patched.json()) as { automation: { enabled: boolean } }).automation.enabled).toBe(false);

    const removed = await app.request(`/automations/${automation.id}`, { method: "DELETE", headers: auth });
    expect(removed.status).toBe(204);
    expect((await app.request(`/automations/${automation.id}`, { headers: auth })).status).toBe(404);
  });

  test("bad input returns 400 with the validation message", async () => {
    const res = await post("/automations", { ...valid, scheduleCron: "* * * * *" });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "schedule runs more often than every 5 minutes" });

    const notObject = await app.request("/automations", { method: "POST", headers: json, body: "[]" });
    expect(notObject.status).toBe(400);

    const badRoom = await post("/automations", { ...valid, roomId: "ghost" });
    expect(await badRoom.json()).toEqual({ error: "room not found" });
  });

  test("PUT with bad input returns 400; unknown ids return 404 on every id route", async () => {
    const { automation } = (await (await post("/automations", valid)).json()) as { automation: { id: string } };
    const bad = await put(`/automations/${automation.id}`, { prompt: "" });
    expect(bad.status).toBe(400);
    expect(await bad.json()).toEqual({ error: "prompt: prompt is required" });

    expect((await app.request("/automations/nope", { headers: auth })).status).toBe(404);
    expect((await put("/automations/nope", { enabled: false })).status).toBe(404);
    expect((await app.request("/automations/nope", { method: "DELETE", headers: auth })).status).toBe(404);
    expect((await app.request("/automations/nope/run", { method: "POST", headers: auth })).status).toBe(404);
  });

  test("the audit event carries no prompt text", async () => {
    await post("/automations", valid);
    const events = ledger.list("_system").filter((e) => e.type === "config");
    expect(events.map((e) => (e.payload as { action: string }).action)).toEqual(["automation_created"]);
    expect(JSON.stringify(events)).not.toContain(SECRET);
  });
});

describe("POST /automations/:id/run", () => {
  test("returns 202 and runs in the background", async () => {
    const { automation } = (await (await post("/automations", valid)).json()) as { automation: { id: string } };
    const res = await app.request(`/automations/${automation.id}/run`, { method: "POST", headers: auth });
    expect(res.status).toBe(202);
    expect(await res.json()).toMatchObject({started:true,runId:expect.any(String)});
    await vi.waitFor(() => expect(manager.get(automation.id)?.lastStatus).toBe("completed"), { timeout: 10_000, interval: 25 });
    expect(turns).toBe(1);
    const actions = ledger.list("_system").map((e) => (e.payload as { action?: string }).action);
    expect(actions).toContain("automation_run_now");
  });
});

describe("device access", () => {
  test("limited devices can read and run automations but not create, change, delete or re-key them; a full device can", async () => {
    const limited = authz.createDevice("phone"), full = authz.createDevice("mac", "owner", "full");
    const as = (token: string, path: string, method = "GET", body?: unknown) =>
      app.request(path, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
    const id = ((await (await app.request("/automations", { method: "POST", headers: json, body: JSON.stringify(valid) })).json()) as { automation: { id: string } }).automation.id;
    expect((await as(limited.token, "/automations", "POST", valid)).status).toBe(403);
    expect((await as(limited.token, `/automations/${id}`, "PUT", { name: "x" })).status).toBe(403);
    expect((await as(limited.token, `/automations/${id}/secret`, "POST")).status).toBe(403);
    expect((await as(limited.token, `/automations/${id}`, "DELETE")).status).toBe(403);
    expect(await (await as(limited.token, `/automations/${id}`, "DELETE")).json()).toEqual({ error: "owner token required" });
    expect((await as(limited.token, "/automations")).status).toBe(200);
    expect((await as(limited.token, `/automations/${id}/run`, "POST")).status).toBe(202);
    await manager.idle();
    expect((await as(full.token, `/automations/${id}`, "PUT", { name: "Renamed" })).status).toBe(200);
    expect((await as(full.token, `/automations/${id}`, "DELETE")).status).toBe(204);
  });
});

describe("/automations templates", () => {
  const template = { templateVersion: 1, name: "Topic digest", trigger: { kind: "cron", scheduleCron: "0 9 * * 1" }, prompt: "News about {{topic}}.", placeholders: [{ key: "topic", label: "Topic", kind: "text" }] };
  const validate = (text: string, token = TOKEN) => app.request("/automations/templates/validate", { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ text }) });

  test("any device lists the built-in gallery; only owner or Full can validate or export", async () => {
    const limited = authz.createDevice("phone");
    const listed = await app.request("/automations/templates", { headers: { authorization: `Bearer ${limited.token}` } });
    expect(listed.status).toBe(200);
    const { templates } = (await listed.json()) as { templates: { id: string; template: { name: string } }[] };
    expect(templates.map((t) => t.id)).toContain("weekly-topic-digest");
    expect((await validate(JSON.stringify(template), limited.token)).status).toBe(403);
    const id = ((await (await post("/automations", valid)).json()) as { automation: { id: string } }).automation.id;
    expect((await app.request(`/automations/${id}/template`, { headers: { authorization: `Bearer ${limited.token}` } })).status).toBe(403);
  });

  test("a valid file parses; an invalid one returns one specific error and no template", async () => {
    const ok = await validate(JSON.stringify(template));
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as { template: { name: string } }).template.name).toBe("Topic digest");
    const cases: [string, string][] = [
      ["not json", "The file is not valid JSON."],
      [JSON.stringify({ ...template, templateVersion: 2 }), "templateVersion: must be 1"],
      [JSON.stringify({ ...template, prompt: "News about {{subject}}." }), "prompt: uses {{subject}}, which is not declared"],
      [JSON.stringify({ ...template, trigger: { kind: "webhook" } }), "trigger.kind: must be cron or github_poll"],
      [JSON.stringify({ ...template, roomId: "main" }), 'Unrecognized key: "roomId"'],
    ];
    for (const [text, error] of cases) {
      const res = await validate(text);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error });
    }
  });

  test("export keeps the schedule, prompt and approval flag, and never the conversation, agent, ids or poll token", async () => {
    const cron = ((await (await post("/automations", { ...valid, allowApprovals: true })).json()) as { automation: { id: string } }).automation.id;
    const exported = (await (await app.request(`/automations/${cron}/template`, { headers: auth })).json()) as { template: Record<string, unknown> };
    expect(exported.template).toEqual({ templateVersion: 1, name: "Digest", description: "", trigger: { kind: "cron", scheduleCron: "0 10 * * *", outputMode: "room" }, prompt: SECRET, placeholders: [], suggested: { allowApprovals: true } });
    const poll = ((await (await post("/automations", { name: "Repo", triggerKind: "github_poll", botId: "boss", prompt: "Summarise.", pollRepo: "acme/widgets", pollEveryMinutes: 60, hookEvents: ["issues"], pollToken: "ghp_POLLTOKEN1234567890" })).json()) as { automation: { id: string } }).automation.id;
    const text = await (await app.request(`/automations/${poll}/template`, { headers: auth })).text();
    for (const leaked of ["ghp_POLLTOKEN", "acme/widgets", poll, "boss", "main"]) expect(text).not.toContain(leaked);
    const round = await validate(JSON.stringify((JSON.parse(text) as { template: unknown }).template));
    expect(round.status).toBe(200);
  });

  test("an older automation whose stored prompt holds {{text}} can still be paused and edited, but not exported", async () => {
    const id = ((await (await post("/automations", valid)).json()) as { automation: { id: string } }).automation.id;
    db.prepare("UPDATE automations SET prompt = ? WHERE id = ?").run("Use the {{name}} merge field.", id);
    expect((await put(`/automations/${id}`, { enabled: false })).status).toBe(200);
    expect((await put(`/automations/${id}`, { name: "Renamed", scheduleCron: "0 11 * * *" })).status).toBe(200);
    expect((await put(`/automations/${id}`, { prompt: "Now {{other}}." })).status).toBe(400);
    const exported = await app.request(`/automations/${id}/template`, { headers: auth });
    expect(exported.status).toBe(400);
  });

  test("a file saved with a byte-order mark still parses", async () => {
    expect((await validate("\uFEFF" + JSON.stringify(template))).status).toBe(200);
  });

  test("the create route refuses a prompt that still holds a placeholder", async () => {
    const res = await post("/automations", { ...valid, prompt: "News about {{ topic }}." });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "prompt: prompt still contains a {{placeholder}}; fill it in first" });
  });
});
