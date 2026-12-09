import { z } from "zod";
import type { Automation } from "./automations.js";
import { POLL_EVENTS } from "./githubpoll.js";

const POLL_EVENT_NAMES = Object.keys(POLL_EVENTS) as [string, ...string[]];

/**
 * Automation templates: a named, parameterised automation that only fills the desk's create form. A template has no
 * conversation, agent, secret, token or id, so a shared file carries nothing private, and nothing is created from it
 * except through the ordinary create route and its validation.
 */

export const TEMPLATE_VERSION = 1;
const KEY_RE = /^[a-z][a-z0-9_]{0,31}$/;
/** A `{{key}}` marker. The daemon refuses a prompt that still holds one, so the create route can't be used to skip filling. */
export const PLACEHOLDER_RE = /\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g;
export const hasPlaceholder = (text: string): boolean => new RegExp(PLACEHOLDER_RE.source).test(text);
const markers = (text: string): string[] => [...text.matchAll(PLACEHOLDER_RE)].map((m) => m[1]!);

const placeholderSchema = z.object({
  key: z.string().regex(KEY_RE, "placeholder key must be lower case letters, digits or _ (max 32)"),
  label: z.string().trim().min(1, "placeholder label is required").max(80),
  kind: z.enum(["text", "repository"]),
  required: z.boolean().default(true),
}).strict();

const triggerSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("cron"), scheduleCron: z.string().trim().min(1).max(200), outputMode: z.enum(["room", "wake"]).default("room") }).strict(),
  z.object({
    kind: z.literal("github_poll"),
    pollEveryMinutes: z.number().int().min(5).max(1440),
    events: z.array(z.enum(POLL_EVENT_NAMES)).min(1).max(POLL_EVENT_NAMES.length),
    /** The placeholder (kind repository) whose value becomes the polled repository. */
    repository: z.string().regex(KEY_RE),
  }).strict(),
], { error: "must be cron or github_poll" });

export const templateSchema = z.object({
  templateVersion: z.literal(TEMPLATE_VERSION, { error: `must be ${TEMPLATE_VERSION}` }),
  name: z.string().trim().min(1, "name is required").max(80),
  description: z.string().trim().max(500).default(""),
  trigger: triggerSchema,
  prompt: z.string().trim().min(1, "prompt is required").max(4000),
  placeholders: z.array(placeholderSchema).max(10).default([]),
  /** Defaults the owner sees and can change. Only cron automations can ask for approvals. */
  suggested: z.object({ allowApprovals: z.boolean().default(false) }).strict().default({ allowApprovals: false }),
}).strict().superRefine((t, ctx) => {
  const keys = t.placeholders.map((p) => p.key);
  const dup = keys.find((k, i) => keys.indexOf(k) !== i);
  if (dup) ctx.addIssue({ code: "custom", path: ["placeholders"], message: `placeholder ${dup} is declared twice` });
  const used = markers(t.prompt);
  for (const k of used) if (!keys.includes(k)) ctx.addIssue({ code: "custom", path: ["prompt"], message: `uses {{${k}}}, which is not declared` });
  const repo = t.trigger.kind === "github_poll" ? t.trigger.repository : null;
  for (const p of t.placeholders) {
    if (p.key !== repo && !used.includes(p.key)) ctx.addIssue({ code: "custom", path: ["placeholders"], message: `placeholder ${p.key} is never used` });
  }
  if (repo !== null) {
    const p = t.placeholders.find((x) => x.key === repo);
    if (!p || p.kind !== "repository" || !p.required) ctx.addIssue({ code: "custom", path: ["trigger", "repository"], message: "must name a required repository placeholder" });
  }
  if (t.trigger.kind === "github_poll" && t.suggested.allowApprovals) ctx.addIssue({ code: "custom", path: ["suggested", "allowApprovals"], message: "polling automations cannot ask for approvals" });
});
export type AutomationTemplate = z.infer<typeof templateSchema>;

/** Parses a template file's text. Returns the template or one specific error, never a partial result. */
export function parseTemplate(text: string): { ok: true; template: AutomationTemplate } | { ok: false; error: string } {
  let raw: unknown;
  try { raw = JSON.parse(text.replace(/^\uFEFF/, "")); } catch { return { ok: false, error: "The file is not valid JSON." }; }
  const parsed = templateSchema.safeParse(raw);
  if (parsed.success) return { ok: true, template: parsed.data };
  const issue = parsed.error.issues[0]!;
  return { ok: false, error: issue.path.length ? `${issue.path.join(".")}: ${issue.message}` : issue.message };
}

/** Exports a stored automation. Only the fields a template can hold are copied; ids, conversation, agent, secrets and history are not. */
export function templateFromAutomation(a: Automation): AutomationTemplate | null {
  const trigger =
    a.triggerKind === "cron" && a.scheduleCron ? { kind: "cron" as const, scheduleCron: a.scheduleCron, outputMode: a.outputMode }
      : a.triggerKind === "github_poll" && a.pollEveryMinutes ? { kind: "github_poll" as const, pollEveryMinutes: a.pollEveryMinutes, events: a.hookEvents, repository: "repository" }
        : null;
  if (!trigger) return null;
  const parsed = templateSchema.safeParse({
    templateVersion: TEMPLATE_VERSION,
    name: a.name,
    description: "",
    trigger,
    prompt: a.prompt,
    placeholders: trigger.kind === "github_poll" ? [{ key: "repository", label: "Repository (owner/name)", kind: "repository", required: true }] : [],
    suggested: { allowApprovals: trigger.kind === "cron" && a.allowApprovals },
  });
  // A prompt holding literal {{text}} would not be a valid template: it can't be exported as one.
  return parsed.success ? parsed.data : null;
}

/** Built-in gallery. Prompts are written for unattended turns: read and summarise, never act. */
export const BUILT_IN_TEMPLATES: readonly { id: string; template: AutomationTemplate }[] = [
  {
    id: "daily-inbox-summary",
    template: templateSchema.parse({
      templateVersion: 1, name: "Daily inbox summary",
      description: "Every weekday morning, summarises new mail that needs a reply.",
      trigger: { kind: "cron", scheduleCron: "0 8 * * 1-5" },
      prompt: "Read my mail from the last 24 hours. List the messages that need a reply from me, most urgent first, with one line each saying who sent it and what they need. Skip newsletters and notifications. Do not reply to or change anything.",
    }),
  },
  {
    id: "weekly-topic-digest",
    template: templateSchema.parse({
      templateVersion: 1, name: "Weekly topic digest",
      description: "Every Monday, searches the web for news on a topic you choose and summarises it.",
      trigger: { kind: "cron", scheduleCron: "0 9 * * 1" },
      prompt: "Search for the most important news from the past week about {{topic}}. Give me at most five items, each with one sentence and its source link. Say plainly if nothing notable happened.",
      placeholders: [{ key: "topic", label: "Topic", kind: "text" }],
    }),
  },
  {
    id: "evening-reminder-check",
    template: templateSchema.parse({
      templateVersion: 1, name: "Evening reminder check",
      description: "Every evening, lists reminders and calendar events due tomorrow.",
      trigger: { kind: "cron", scheduleCron: "0 19 * * *" },
      prompt: "Check my reminders and calendar for tomorrow. List what is due or scheduled, in time order, and point out anything that clashes. Do not create, change or complete anything.",
    }),
  },
  {
    id: "weekly-work-review",
    template: templateSchema.parse({
      templateVersion: 1, name: "Weekly review of open work",
      description: "Every Friday afternoon, reviews open work and suggests what to finish or drop.",
      trigger: { kind: "cron", scheduleCron: "0 16 * * 5" },
      prompt: "Review the open work and conversations from this week. List what is still unfinished, what is waiting on me, and one suggestion for what to finish or drop next week. Keep it under 200 words.",
    }),
  },
  {
    id: "repository-activity",
    template: templateSchema.parse({
      templateVersion: 1, name: "Repository activity",
      description: "Polls a GitHub repository and tells you when new issues or pull requests need attention.",
      trigger: { kind: "github_poll", pollEveryMinutes: 60, events: ["issues", "pull_request"], repository: "repository" },
      prompt: "Summarise the new issues and pull requests. Say which ones look like they need my attention and why, in one line each.",
      placeholders: [{ key: "repository", label: "Repository (owner/name)", kind: "repository" }],
    }),
  },
];

export const builtInTemplate = (id: string) => BUILT_IN_TEMPLATES.find((t) => t.id === id);

/**
 * Fills `{{key}}` markers in one pass, so a value can't introduce a marker that is filled again. An empty optional placeholder
 * becomes empty text; an empty required one keeps its marker, so creating is refused.
 */
export function fillTemplatePrompt(prompt: string, values: Record<string, string>, optional: readonly string[] = []): string {
  return prompt.replace(PLACEHOLDER_RE, (whole, key: string) => {
    const value = Object.prototype.hasOwnProperty.call(values, key) ? values[key]!.trim() : "";
    return value || (optional.includes(key) ? "" : whole);
  });
}
