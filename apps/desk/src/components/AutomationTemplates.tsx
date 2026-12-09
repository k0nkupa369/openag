import { useEffect, useRef, useState } from "react";
import { Upload } from "lucide-react";
import { messageOf, type Api } from "../api";
import type { AutomationTemplate } from "../types";
import { Alert, AlertDescription } from "./ui/alert";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "./ui/dialog";
import { Item, ItemActions, ItemContent, ItemDescription, ItemGroup, ItemTitle } from "./ui/item";
import { Skeleton } from "./ui/skeleton";

const PLACEHOLDER = /\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g;
const MAX_FILE = 64 * 1024;

/** Fills `{{key}}` markers with trimmed values. An empty required value keeps its marker, so saving is refused; an empty optional one becomes empty text. */
export function fillPrompt(prompt: string, values: Record<string, string> | undefined, optional: readonly string[] = []): string {
  return prompt.replace(PLACEHOLDER, (whole, key: string) => {
    const value = values && Object.hasOwn(values, key) ? values[key]!.trim() : "";
    return value || (optional.includes(key) ? "" : whole);
  });
}
export const unfilledKeys = (prompt: string): string[] => [...prompt.matchAll(PLACEHOLDER)].map(m => m[1]!);

const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
/** A short label for the template's schedule. Unusual cron shapes fall back to the expression itself. */
export function triggerLabel(t: AutomationTemplate): string {
  if (t.trigger.kind === "github_poll") {
    const m = t.trigger.pollEveryMinutes;
    return m % 60 === 0 ? `Checks GitHub every ${m === 60 ? "hour" : `${m / 60} hours`}` : `Checks GitHub every ${m} minutes`;
  }
  const [min, hour, dom, mon, dow] = t.trigger.scheduleCron.split(/\s+/);
  if (!min || !hour || dom !== "*" || mon !== "*" || !/^\d+$/.test(min) || !/^\d+$/.test(hour)) return `Schedule ${t.trigger.scheduleCron}`;
  const time = `${hour.padStart(2, "0")}:${min.padStart(2, "0")}`;
  if (dow === "*") return `Every day at ${time}`;
  if (dow === "1-5") return `Weekdays at ${time}`;
  if (dow && /^[0-6]$/.test(dow)) return `${DAYS[Number(dow)]}s at ${time}`;
  return `Schedule ${t.trigger.scheduleCron}`;
}

/**
 * The template gallery. Choosing a template or importing a file only hands it to the create form; nothing is created here.
 * A Limited device can browse but gets no Use or Import controls (the daemon refuses validation and creation too).
 */
export function AutomationTemplates({ api, open, onOpenChange, canManage, onUse }: {
  api: Api; open: boolean; onOpenChange: (open: boolean) => void; canManage: boolean; onUse: (template: AutomationTemplate) => void;
}) {
  const [templates, setTemplates] = useState<{ id: string; template: AutomationTemplate }[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [importError, setImportError] = useState<string | null>(null);
  const [importing, setImporting] = useState(false);
  const file = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open || templates) return;
    let live = true;
    api.listAutomationTemplates().then(r => { if (live) setTemplates(r.templates); }, err => { if (live) setLoadError(messageOf(err)); });
    return () => { live = false; };
  }, [open, templates, api]);
  useEffect(() => { if (!open) setImportError(null); }, [open]);

  async function importFile(chosen: File | undefined) {
    if (!chosen) return;
    setImportError(null);
    if (chosen.size > MAX_FILE) { setImportError("The file is larger than 64 KB."); return; }
    setImporting(true);
    try {
      const { template } = await api.validateAutomationTemplate(await chosen.text());
      onUse(template);
    } catch (err) {
      setImportError(messageOf(err));
    } finally {
      setImporting(false);
      if (file.current) file.current.value = "";
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[85dvh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Automation templates</DialogTitle>
          <DialogDescription>{canManage ? "Start from a template. You review every field before anything is created." : "Browse templates. A Full access device is needed to create automations."}</DialogDescription>
        </DialogHeader>
        {loadError ? <Alert variant="destructive"><AlertDescription>Could not load templates: {loadError}</AlertDescription></Alert>
          : !templates ? <Skeleton className="h-48 w-full" aria-label="Loading templates" />
            : <ItemGroup className="gap-2">
              {templates.map(({ id, template }) => (
                <Item key={id} variant="outline" size="sm">
                  <ItemContent>
                    <ItemTitle>{template.name}</ItemTitle>
                    <ItemDescription>{template.description}</ItemDescription>
                    <div className="flex flex-wrap gap-1.5 pt-1">
                      <Badge variant="outline">{triggerLabel(template)}</Badge>
                      {template.suggested.allowApprovals && <Badge variant="secondary">Can ask for approvals</Badge>}
                    </div>
                  </ItemContent>
                  {canManage && <ItemActions><Button size="sm" variant="outline" aria-label={`Use template: ${template.name}`} onClick={() => onUse(template)}>Use</Button></ItemActions>}
                </Item>
              ))}
            </ItemGroup>}
        {importError && <Alert variant="destructive"><AlertDescription>Could not import: {importError}</AlertDescription></Alert>}
        {canManage && <DialogFooter>
          <input ref={file} type="file" accept="application/json,.json" className="sr-only" tabIndex={-1} aria-hidden="true" onChange={e => void importFile(e.target.files?.[0])} />
          <Button variant="outline" disabled={importing} onClick={() => file.current?.click()}><Upload data-icon="inline-start" />{importing ? "Checking file…" : "Import file…"}</Button>
        </DialogFooter>}
      </DialogContent>
    </Dialog>
  );
}
