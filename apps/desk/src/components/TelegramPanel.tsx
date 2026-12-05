import { useEffect, useState, type FormEvent } from "react";
import { Alert, AlertDescription } from "./ui/alert";
import { useUnsavedChanges } from "../unsaved-changes";
import { Field, FieldContent, FieldDescription, FieldError, FieldGroup, FieldLabel } from "./ui/field";
import { Badge } from "./ui/badge";
import { Disclosure } from "./Disclosure";
import { Separator } from "./ui/separator";
import { Switch } from "./ui/switch";
import { Textarea } from "./ui/textarea";
import { Button } from "./ui/button";
import { SelectField, SelectItem } from "./ui/select";
import { ApiError, messageOf, type Api } from "../api";
import type { Room, TelegramSettings, TelegramStatus } from "../types";

const OWNER_ONLY = "Only a Full access device can change Telegram settings";
const EMPTY: TelegramSettings = { enabled: false, allowedUserIds: [], conversationId: "" };
const NUMERIC_ID = /^\d{1,20}$/;

/** Splits on commas, whitespace and newlines, drops blanks, and keeps the first occurrence of each id. */
export function parseTelegramIds(text: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of text.split(/[\s,]+/)) {
    if (raw && !seen.has(raw)) {
      seen.add(raw);
      out.push(raw);
    }
  }
  return out;
}

/** The ids that are not plain numeric Telegram user ids (a negative id is a group, a name is not an id). */
export function invalidTelegramIds(ids: string[]): string[] {
  return ids.filter(id => !NUMERIC_ID.test(id));
}

/** Maps every reachable status to one shared Badge label and variant. */
export function telegramConnection(status: TelegramStatus) {
  if (!status.configured) return { label: "Needs setup", variant: "attention" as const };
  if (status.lastError) return { label: "Error", variant: "destructive" as const };
  if (!status.enabled) return { label: "Off", variant: "secondary" as const };
  if (status.connected) return { label: "Connected", variant: "success" as const };
  return { label: "Connecting", variant: "attention" as const };
}

export function TelegramPanel({ api, canManage = false }: { api: Api; canManage?: boolean }) {
  const [status, setStatus] = useState<TelegramStatus | null>(null);
  const [rooms, setRooms] = useState<Room[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [enabled, setEnabled] = useState(EMPTY.enabled);
  const [conversationId, setConversationId] = useState("");
  const [users, setUsers] = useState("");
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  const [savedForm, setSavedForm] = useState<string | null>(null);
  useUnsavedChanges(canManage && savedForm !== null && savedForm !== JSON.stringify([enabled, conversationId, users]), saving);

  useEffect(() => {
    let cancelled = false;
    Promise.all([api.getTelegramStatus(), api.getSettings(), api.listRooms().catch(() => ({ rooms: [] as Room[] }))]).then(
      ([st, settings, list]) => {
        if (cancelled) return;
        const current = settings.settings.telegram ?? EMPTY;
        const ids = canManage ? (Array.isArray(current.allowedUserIds) ? current.allowedUserIds : []) : [];
        setStatus(st);
        setRooms(list.rooms.filter(room => !room.id.startsWith("_")));
        setEnabled(current.enabled);
        setConversationId(current.conversationId ?? "");
        setUsers(ids.join("\n"));
        setSavedForm(JSON.stringify([current.enabled, current.conversationId ?? "", ids.join("\n")]));
      },
      (err: unknown) => {
        if (!cancelled) setLoadError(messageOf(err));
      },
    );
    return () => {
      cancelled = true;
    };
  }, [api, canManage]);

  const ids = parseTelegramIds(users);
  const bad = invalidTelegramIds(ids);
  const missing = conversationId !== "" && !rooms.some(room => room.id === conversationId);

  async function save(e: FormEvent) {
    e.preventDefault();
    if (bad.length > 0 || !canManage) return;
    setSaving(true);
    setSaved(false);
    setSaveError(null);
    try {
      await api.putTelegram({ enabled, allowedUserIds: ids, conversationId });
      setSavedForm(JSON.stringify([enabled, conversationId, users]));
      setSaved(true);
      try {
        setStatus(await api.getTelegramStatus());
      } catch {
        /* keep the previous status; the save itself succeeded */
      }
    } catch (err) {
      setSaveError(err instanceof ApiError && err.status === 403 ? OWNER_ONLY : messageOf(err));
    } finally {
      setSaving(false);
    }
  }

  if (loadError) {
    return (
      <Alert variant="destructive" className="mt-1.5 min-h-0 text-destructive"><AlertDescription>
        Could not load Telegram: {loadError}
      </AlertDescription></Alert>
    );
  }
  if (status === null) return <p className="text-muted-foreground">Checking...</p>;

  const connection = telegramConnection(status);
  const summary = !status.configured ? "TELEGRAM_BOT_TOKEN is not set in the daemon environment."
    : status.botUsername ? `@${status.botUsername}` : "Messages and replies stay in your Telegram chat with the bot.";

  return <div className="@container/telegram flex min-w-0 flex-col gap-6">
    <div className="flex flex-wrap items-start justify-between gap-3">
      <div className="flex min-w-0 flex-col gap-1">
        <span className="text-sm font-medium">Connection</span>
        <p className="m-0 break-words text-sm text-muted-foreground">{summary}</p>
      </div>
      <Badge variant={connection.variant}>{connection.label}</Badge>
    </div>
    {status.lastError && <Alert variant="destructive"><AlertDescription>{status.lastError}</AlertDescription></Alert>}
    <dl className="m-0 grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 text-sm">
      <dt className="text-muted-foreground">Last received</dt>
      <dd className="m-0 break-words">{status.lastReceivedAt === null ? "None yet" : new Date(status.lastReceivedAt).toLocaleString()}</dd>
    </dl>
    <form onSubmit={save} className="flex flex-col gap-6">
      <FieldGroup>
        <Field orientation="horizontal">
          <FieldContent><FieldLabel htmlFor="telegram-enabled">Enable Telegram</FieldLabel><FieldDescription>Let the people you allow message your agents.</FieldDescription></FieldContent>
          <Switch id="telegram-enabled" checked={enabled} onCheckedChange={setEnabled} disabled={!canManage || saving} />
        </Field>
        <Separator />
        <Field data-invalid={missing} data-disabled={!canManage || saving}>
          <FieldLabel htmlFor="telegram-destination">Destination</FieldLabel>
          <SelectField id="telegram-destination" value={conversationId} onValueChange={value => { setConversationId(value); setSaved(false); }} disabled={!canManage || saving} aria-invalid={missing}>
            <SelectItem value="">Same as pings and brief</SelectItem>
            {missing && <SelectItem value={conversationId} disabled>Unavailable ({conversationId})</SelectItem>}
            {rooms.map(room => <SelectItem key={room.id} value={room.id}>{room.kind === "direct" ? "Chat" : "Room"}: {room.name || room.id}</SelectItem>)}
          </SelectField>
          <FieldDescription>The conversation that receives Telegram messages.</FieldDescription>
          {missing && <FieldError>The saved conversation is unavailable. Choose another destination.</FieldError>}
        </Field>
        {canManage && <Field data-invalid={bad.length > 0}>
          <FieldLabel htmlFor="telegram-users">Allowed Telegram user ids</FieldLabel>
          <Textarea id="telegram-users" rows={3} placeholder="123456789" inputMode="numeric" aria-invalid={bad.length > 0} value={users} onChange={e => { setUsers(e.target.value); setSaved(false); }} />
          <FieldDescription>Numeric ids, one per line or separated by commas. An empty list allows nobody.</FieldDescription>
          {bad.length > 0 && <FieldError>Not a numeric user id: {bad.join(", ")}</FieldError>}
        </Field>}
      </FieldGroup>
      {canManage ? <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border pt-4">
        <p className="m-0 text-sm text-muted-foreground">Approvals always stay in OpenAg.</p>
        <Button type="submit" disabled={saving || bad.length > 0 || missing}>{saving ? "Saving…" : "Save Telegram settings"}</Button>
      </div> : <p className="m-0 border-t border-border pt-4 text-sm text-muted-foreground">Full access is required to change Telegram settings.</p>}
      {saved && <p className="m-0 text-sm text-muted-foreground" role="status">Saved.</p>}
      {saveError && <Alert variant="destructive"><AlertDescription>{saveError}</AlertDescription></Alert>}
    </form>
    <Separator />
    <Disclosure title="Setup guide">
      <ol className="m-0 flex list-decimal flex-col gap-1.5 pl-5 text-sm text-muted-foreground">
        <li>In Telegram, message @BotFather, send /newbot and follow the prompts.</li>
        <li>Set TELEGRAM_BOT_TOKEN to the token in the daemon environment, then restart the daemon.</li>
        <li>Message @userinfobot to get your numeric user id, then add it to the allowed ids above.</li>
        <li>Turn on Enable Telegram and save, then send your bot a message.</li>
      </ol>
    </Disclosure>
  </div>;
}
