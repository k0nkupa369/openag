import { act, fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { ApiError, type Api } from "../api";
import type { TelegramStatus } from "../types";
import { chooseOption, openSelect } from "../test/select";
import { TelegramPanel, invalidTelegramIds, parseTelegramIds, telegramConnection } from "./TelegramPanel";

const ready: TelegramStatus = {
  configured: true, enabled: true, connected: true, botUsername: "openag_bot",
  lastReceivedAt: null, lastError: null, destination: "bot-direct", allowedUserIds: ["111", "222"],
};

function makeApi(status: Partial<TelegramStatus> = {}, overrides: Partial<Record<string, unknown>> = {}) {
  return {
    getTelegramStatus: vi.fn(async () => ({ ...ready, ...status })),
    getSettings: vi.fn(async () => ({
      settings: { heartbeat: {}, telegram: { enabled: true, allowedUserIds: ["111", "222"], conversationId: "" } },
    })),
    listRooms: vi.fn(async () => ({
      rooms: [
        { id: "main", name: "Main", leadBotId: null, members: [], kind: "room" },
        { id: "_heartbeat", name: "Heartbeat", leadBotId: null, members: [] },
        { id: "bot-direct", name: "Bot", leadBotId: null, members: [], kind: "direct" },
      ],
    })),
    putTelegram: vi.fn(async (value: unknown) => ({ key: "telegram", value })),
    ...overrides,
  } as unknown as Api & {
    getTelegramStatus: ReturnType<typeof vi.fn>;
    putTelegram: ReturnType<typeof vi.fn>;
  };
}

const flush = () =>
  act(async () => {
    await Promise.resolve();
  });
const settle = async () => { await flush(); await flush(); await flush(); };

describe("telegram ids", () => {
  it("splits on commas, whitespace and newlines and drops blanks and duplicates", () => {
    expect(parseTelegramIds(" 1 , 2\n\n1,  ,3 4")).toEqual(["1", "2", "3", "4"]);
  });
  it("flags anything that is not a plain numeric id", () => {
    expect(invalidTelegramIds(["123", "-100123", "@name", "12a", "0987"])).toEqual(["-100123", "@name", "12a"]);
  });
});

describe("telegramConnection", () => {
  it.each([
    [{ configured: false, enabled: false, connected: false }, "Needs setup", "attention"],
    [{ configured: false, enabled: true, connected: false }, "Needs setup", "attention"],
    [{ configured: true, enabled: false, connected: false }, "Off", "secondary"],
    [{ configured: true, enabled: true, connected: false }, "Connecting", "attention"],
    [{ configured: true, enabled: true, connected: true }, "Connected", "success"],
    [{ configured: true, enabled: true, connected: false, lastError: "Telegram rejected the token" }, "Error", "destructive"],
    [{ configured: true, enabled: true, connected: true, lastError: "destination is unavailable" }, "Error", "destructive"],
  ] as const)("maps %o to %s", (partial, label, variant) => {
    expect(telegramConnection({ ...ready, ...partial })).toEqual({ label, variant });
  });
});

describe("TelegramPanel", () => {
  it("shows Connected, the bot username, last received time and the saved allow-list", async () => {
    render(<TelegramPanel api={makeApi({ lastReceivedAt: Date.UTC(2026, 10, 25, 9, 30) })} canManage />);
    await settle();
    expect(screen.getByText("Connected")).toBeTruthy();
    expect(screen.getByText("@openag_bot")).toBeTruthy();
    expect(screen.queryByText("None yet")).toBeNull();
    expect((screen.getByLabelText("Allowed Telegram user ids") as HTMLTextAreaElement).value).toBe("111\n222");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByText("Setup guide")).toBeTruthy();
  });

  it("shows needs setup when the token is not configured, with no last error", async () => {
    render(<TelegramPanel api={makeApi({ configured: false, enabled: false, connected: false, botUsername: null })} canManage />);
    await settle();
    expect(screen.getByText("Needs setup")).toBeTruthy();
    expect(screen.getByText("TELEGRAM_BOT_TOKEN is not set in the daemon environment.")).toBeTruthy();
    expect(screen.getByText("None yet")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("shows the last error as text with the destructive state", async () => {
    render(<TelegramPanel api={makeApi({ connected: false, lastError: "Telegram rejected the token" })} canManage />);
    await settle();
    expect(screen.getByText("Error")).toBeTruthy();
    expect(screen.getByText("Telegram rejected the token")).toBeTruthy();
  });

  it("is read-only for a Limited device and hides the allow-list", async () => {
    const api = makeApi({ allowedUserIds: undefined });
    render(<TelegramPanel api={api} />);
    await settle();
    expect(screen.getByText("Connected")).toBeTruthy();
    expect(screen.queryByLabelText("Allowed Telegram user ids")).toBeNull();
    expect(screen.queryByRole("button", { name: "Save Telegram settings" })).toBeNull();
    expect(screen.getByRole("switch", { name: "Enable Telegram" }).hasAttribute("data-disabled")).toBe(true);
    expect(screen.getByText("Full access is required to change Telegram settings.")).toBeTruthy();
    expect(api.putTelegram).not.toHaveBeenCalled();
  });

  it("rejects non-numeric ids inline and blocks the save", async () => {
    const api = makeApi();
    render(<TelegramPanel api={api} canManage />);
    await settle();
    fireEvent.change(screen.getByLabelText("Allowed Telegram user ids"), { target: { value: "111, @alice, -100200" } });
    expect(screen.getByText("Not a numeric user id: @alice, -100200")).toBeTruthy();
    const button = screen.getByRole("button", { name: "Save Telegram settings" }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    fireEvent.submit(button.closest("form")!);
    await settle();
    expect(api.putTelegram).not.toHaveBeenCalled();
  });

  it("saves parsed ids, the chosen destination and the switch", async () => {
    const api = makeApi();
    render(<TelegramPanel api={api} canManage />);
    await settle();
    fireEvent.change(screen.getByLabelText("Allowed Telegram user ids"), { target: { value: "5, 6\n6" } });
    await chooseOption(screen.getByRole("combobox", { name: "Destination" }), "Room: Main");
    fireEvent.click(screen.getByRole("switch", { name: "Enable Telegram" }));
    fireEvent.click(screen.getByRole("button", { name: "Save Telegram settings" }));
    await settle();
    expect(api.putTelegram).toHaveBeenCalledWith({ enabled: false, allowedUserIds: ["5", "6"], conversationId: "main" });
    expect(screen.getByRole("status").textContent).toBe("Saved.");
  });

  it("saves an empty allow-list and the default destination as empty values", async () => {
    const api = makeApi();
    render(<TelegramPanel api={api} canManage />);
    await settle();
    fireEvent.change(screen.getByLabelText("Allowed Telegram user ids"), { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "Save Telegram settings" }));
    await settle();
    expect(api.putTelegram).toHaveBeenCalledWith({ enabled: true, allowedUserIds: [], conversationId: "" });
  });

  it("lists the default destination and non-hidden conversations only", async () => {
    render(<TelegramPanel api={makeApi()} canManage />);
    await settle();
    expect(screen.getByRole("combobox", { name: "Destination" }).textContent).toContain("Same as pings and brief");
    openSelect(screen.getByRole("combobox", { name: "Destination" }));
    expect(await screen.findByRole("option", { name: "Room: Main" })).toBeTruthy();
    expect(screen.getByRole("option", { name: "Chat: Bot" })).toBeTruthy();
    expect(screen.queryByRole("option", { name: /Heartbeat/ })).toBeNull();
  });

  it("maps a 403 to the owner-only message", async () => {
    const api = makeApi({}, { putTelegram: vi.fn(async () => { throw new ApiError("owner only", 403); }) });
    render(<TelegramPanel api={api} canManage />);
    await settle();
    fireEvent.click(screen.getByRole("button", { name: "Save Telegram settings" }));
    await settle();
    expect(screen.getByRole("alert").textContent).toBe("Only a Full access device can change Telegram settings");
  });

  it("shows the daemon's 400 message", async () => {
    const api = makeApi({}, { putTelegram: vi.fn(async () => { throw new ApiError("allowedUserIds must be numeric", 400); }) });
    render(<TelegramPanel api={api} canManage />);
    await settle();
    fireEvent.click(screen.getByRole("button", { name: "Save Telegram settings" }));
    await settle();
    expect(screen.getByRole("alert").textContent).toBe("allowedUserIds must be numeric");
  });
});
