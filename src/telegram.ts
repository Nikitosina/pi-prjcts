import { Type } from "typebox";
import { Compile } from "typebox/compile";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { inbox } from "./inbox.ts";
import { errorText, home, listProjects, loadProject, projectDir, saveJson, Project, type Request } from "./state.ts";
import type { Notice, Notifier } from "./notify.ts";
import type { DurableChat } from "./durable-runtime.ts";
import {
  extractTelegramMedia,
  inspectTelegramMedia,
  loadTelegramMedia,
  AttachmentError,
  REFUSAL_TEXT,
  telegramMediaForm,
  telegramAlbumForm,
  TELEGRAM_FILE_LIMIT,
  type AttachmentRefusal,
  type TelegramPart,
} from "./telegram-media.ts";
import { describeAcceptance, type AcceptanceOutcome } from "./result-acceptance.ts";
import { escapeHtml, htmlToPlain, markdownToTelegramHtml, splitTelegramHtml, splitTelegramCaption } from "./telegram-html.ts";
import { blocksOf, richPlain, splitRich } from "./telegram-rich.ts";

type ModelRole = "coordinator" | keyof Project["models"];
type ModelSelection = { role: "coordinator"; choice: string } | { role: keyof Project["models"]; choice: string | null };
type Action =
  | { t: "project"; projectId: string }
  | { t: "chat"; projectId: string; chatId: string }
  | { t: "answer"; projectId: string; entryId: string; text: string }
  | { t: "approve-job"; projectId: string; jobId: string }
  | { t: "model-page"; projectId: string; role: ModelRole; revision: string; offset: number }
  | ({ t: "model-set"; projectId: string; revision: string } & ModelSelection);
type Target = { projectId: string; chatId: string; entryId?: string };
type TopicRef = { projectId: string; chatId: string };
type Topic = TopicRef & { thread: number };
type TopicName = () => string | Promise<string>;
type DeliveryError = { at: number; method: string; description: string } & (
  | { kind: "api"; httpStatus: number; code: number; descriptionProvided: boolean }
  | { kind: "network" | "not-sent" | "incomplete-response" }
  | { kind: "attachment"; reason: AttachmentRefusal; seq: number; part: number }
  /** Telegram refused a rich message (a 4xx format error or an unknown method); the same content went out as HTML. `seq` and `part` name a notice part. */
  | { kind: "rich-rejected"; code: number; seq?: number; part?: number }
);
export type HeldOutcome = "resend" | "delivered";
/** `thread`: the topic every part of the notice goes to; absent means the general thread. */
type SentPart = {
  seq: number;
  chatId?: number;
  parts: number;
  plan?: TelegramPart[];
  pendingMedia?: boolean;
  anchorMessageId?: number;
  thread?: number;
};
/** A notice whose attachment upload may or may not have reached Telegram. It no longer blocks later notices; the owner resolves it. */
type HeldNotice = { seq: number; at: number; ownerChatId: number; sentPart: SentPart; notice?: Notice };
type State = {
  version: 1;
  token: string | null;
  /** `topics`: the bot has Threaded Mode on (`has_topics_enabled`), so each coordinator chat gets a topic in the owner's private chat. */
  bot: { id: number; username: string; topics?: boolean } | null;
  owner: { chatId: number; name: string } | null;
  pairing: { code: string; expiresAt: number; wrong: number } | null;
  /** `sentPart`: parts of notice `seq` already sent, so a retry after a mid-way failure does not repeat them. */
  offset: number;
  sentSeq: number;
  sentPart?: SentPart;
  held?: HeldNotice[];
  route: { projectId: string; chatId: string } | null;
  /** Inline-button payloads by short key (callback_data is capped at 64 bytes) and sent messages by id, both bounded. */
  keys: Record<string, Action>;
  messages: Record<string, Target>;
  lastError: string | null;
  lastPollAt: number | null;
  deliveryErrors?: DeliveryError[];
  /** One progress message per Job, edited in place; `text` is what it shows now. */
  progress?: Record<string, { messageId: number; text: string; chatId?: number; thread?: number }>;
  topics?: Topic[];
};
/** A Job's plan as the progress message shows it. `etaMin` is the caller's estimate; without it the remaining estimates are summed. */
export type JobProgress = {
  projectId: string;
  chatId: string;
  jobId: string;
  title: string;
  steps: { title: string; status: "todo" | "doing" | "done"; estimateMin: number }[];
  etaMin?: number | null;
};
type Update = {
  update_id: number;
  message?: Message;
  callback_query?: { id: string; from: { id: number }; message?: Message; data?: string };
};
type Message = {
  message_id: number;
  chat: { id: number; type: string; first_name?: string; username?: string; title?: string };
  from?: { id: number; first_name?: string; username?: string };
  text?: string;
  reply_to_message?: { message_id: number };
  message_thread_id?: number;
};
type Button = { text: string; callback_data: string };
/** A trusted transport guard may throw this only before forwarding a request, never after a timeout. */
export class TelegramRequestNotSentError extends Error {}

class TelegramError extends Error {
  code: number;
  retryAfter?: number;
  /** The Bot API's own description, set only when the answer was a well-formed error (`ok: false` with `error_code` and `description`). */
  apiDescription?: string;
  constructor(message: string, code: number, retryAfter?: number, apiDescription?: string) {
    super(message);
    this.code = code;
    this.retryAfter = retryAfter;
    this.apiDescription = apiDescription;
  }
}

const telegramResponse = Compile(
  Type.Object(
    {
      ok: Type.Boolean(),
      result: Type.Optional(Type.Unknown()),
      description: Type.Optional(Type.String()),
      error_code: Type.Optional(Type.Integer()),
      parameters: Type.Optional(Type.Object({ retry_after: Type.Optional(Type.Number()) }, { additionalProperties: true })),
    },
    { additionalProperties: true },
  ),
);

const modelSettingsResponse = Compile(Type.Object({ revision: Type.String(), values: Type.Pick(Project, ["name", "model", "models"]) }));
const modelPickerResponse = Compile(
  Type.Object({
    items: Type.Array(Type.Object({ reference: Type.String(), name: Type.String(), configured: Type.Boolean() })),
    scoped: Type.Array(Type.String()),
    scopeSet: Type.Boolean(),
  }),
);
const limitsResponse = Compile(
  Type.Object({
    providers: Type.Array(
      Type.Object({
        label: Type.String(),
        provider: Type.String(),
        samples: Type.Array(
          Type.Object({
            window: Type.String(),
            usedPercent: Type.Number(),
            resetsAt: Type.Union([Type.Number(), Type.Null()]),
            observedAt: Type.Number(),
          }),
        ),
        status: Type.Union([Type.Literal("ok"), Type.Literal("no-data"), Type.Literal("unavailable")]),
        reason: Type.Union([Type.String(), Type.Null()]),
        nextAttemptAt: Type.Union([Type.Number(), Type.Null()]),
        usage: Type.Optional(
          Type.Union([Type.Object({ amountUsd: Type.Number(), periodEndAt: Type.Number(), observedAt: Type.Number() }), Type.Null()]),
        ),
      }),
    ),
    visibility: Type.Record(Type.String(), Type.Boolean()),
  }),
);
const modelRole = Compile(Type.Union([Type.Literal("coordinator"), Type.KeyOf(Project.properties.models)]));
const inheritedModelRoles: (keyof Project["models"])[] = ["worker", "scout", "reviewer"];
const modelUsage =
  "Usage: /model <coordinator|worker|scout|reviewer|verifier> [provider/model]\n/model worker opens scoped model buttons\n/model worker inherit\n/model verifier none\n/models <query> finds configured models.";

/** Keep the error wording, but never persist credentials or chat identifiers from an API echo. */
export function redactTelegramError(text: string, token: string | null, identifiers: readonly (string | number)[]): string {
  if (token) for (const value of [token, encodeURIComponent(token)]) text = text.split(value).join("[token]");
  text = text.replace(/https?:\/\/api\.telegram\.org\/bot[^/\s"']+/gi, "https://api.telegram.org/bot[token]");
  for (const id of [...new Set(identifiers.map(String))].filter(Boolean).sort((a, b) => b.length - a.length)) {
    const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    text = text.replace(new RegExp(`(?<![\\w-])${escaped}(?!\\w)`, "g"), "[chat]");
  }
  return text.replace(/(\bchat(?:[_ -]?id)?["']?\s*(?:[:=]\s*)?["']?)-?\d+/gi, "$1[chat]").replace(/-100\d{6,}\b/g, "[chat]");
}

/** The menu Telegram shows for "/": exactly the commands `command()` answers. */
const BOT_COMMANDS = [
  { command: "projects", description: "Pick a project" },
  { command: "project", description: "Pick a project by name" },
  { command: "chats", description: "Pick a chat in the project" },
  { command: "chat", description: "Pick a chat, or /chat new <title>" },
  { command: "status", description: "Where your text goes, and subscription limits" },
  { command: "models", description: "Project models, or find one" },
  { command: "model", description: "Show or set a role's model" },
];
const COMMANDS_RETRY_MS = [1000, 5000, 30_000, 120_000];
const TOPIC_NAME_MAX = 128;
const ARCHIVED_PREFIX = "📦 ";
const TOPIC_GONE = /message thread not found|TOPIC_ID_INVALID|TOPIC_DELETED|TOPIC_CLOSED|topic (?:is )?(?:closed|deleted)/i;
/** What Telegram says when it refuses rich content or does not know the rich method (an old Bot API server). */
const RICH_NOT_SUPPORTED = /unknown method|method not found|message text is empty/i;
/** Text entities and the rich format are the only things a rich send parses; other "can't parse" errors name another parameter. */
const RICH_FORMAT = /\brich\b|rich_message|markdown|can(?:'t|not) parse entities/i;
/** A 400 about the destination or the message being edited says nothing about the rich format, so the HTML copy would fail the same way. */
const DESTINATION_REFUSED =
  /not modified|to edit not found|chat not found|PEER_ID_INVALID|user is deactivated|bot was blocked|bot was kicked|not enough rights|reply message not found|message thread|BUTTON|reply markup/i;
/** A rejected tag or parameter is quoted in the description; its name says nothing about the destination. */
const unquoted = (description: string) => description.replace(/"[^"]*"/g, "");
const sameTopic = (a: TopicRef, b: TopicRef) => a.projectId === b.projectId && a.chatId === b.chatId;
const inThread = (thread?: number) => (thread === undefined ? {} : { message_thread_id: thread });
const topicLabel = (project: string, chat: string) => `${project} · ${chat}`.replace(/[\uE000\uE001]/g, "");

const UNCERTAIN_MEDIA =
  "Telegram attachment delivery is uncertain. It is held without automatic resend to avoid duplicates; later notices continue. Verify in Telegram, then resend or mark it delivered.";
const PAIR_MS = 10 * 60_000,
  PAIR_TRIES = 5,
  KEEP = 500,
  LIMIT = 4000;
const LABEL: Record<Notice["kind"], string> = {
  question: "Question",
  result: "Finished",
  error: "Error",
  pr: "Pull request",
};
const clip = (text: string, max = LIMIT) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
/** A reading older than this shows its age, so a cached value kept after a skipped or failed refresh is not taken as fresh. */
const LIMITS_FRESH_MS = 2 * 60_000;
const span = (ms: number) => {
  const minutes = Math.max(1, Math.round(ms / 60_000)),
    [d, h, m] = [Math.floor(minutes / 1440), Math.floor((minutes % 1440) / 60), minutes % 60];
  return d ? `${d}d${h ? ` ${h}h` : ""}` : h ? `${h}h${m ? ` ${m}m` : ""}` : `${m}m`;
};
/** Plain-text `/status` limits: only what was observed (no invented 0% or $0), with its age, failure reason and Retry-After wait. */
export function formatLimits(snapshot: unknown, now = Date.now()): string {
  if (!limitsResponse.Check(snapshot)) return "Limits unavailable: invalid limits response";
  const shown = snapshot.providers.filter((item) => snapshot.visibility[item.provider] !== false),
    hidden = snapshot.providers.length - shown.length;
  if (!shown.length) return "Subscription limits: all providers are hidden in Settings.";
  const lines = shown.map((item) => {
    const readings = [
        ...item.samples.map(
          (sample) =>
            `${sample.window} ${Math.round(sample.usedPercent)}%${sample.resetsAt && sample.resetsAt > now ? ` · resets in ${span(sample.resetsAt - now)}` : ""}`,
        ),
        ...(item.usage
          ? [
              `$${item.usage.amountUsd.toFixed(2)} this period${item.usage.periodEndAt > now ? ` · resets in ${span(item.usage.periodEndAt - now)}` : ""}`,
            ]
          : []),
      ],
      oldest = Math.min(...item.samples.map((sample) => sample.observedAt), item.usage?.observedAt ?? Infinity);
    return [
      `${item.label}: ${item.status === "ok" && readings.length ? readings.join("; ") : item.status === "unavailable" ? "unavailable" : "no data"}${now - oldest > LIMITS_FRESH_MS ? ` (${span(now - oldest)} old)` : ""}`,
      ...(item.reason ? [clip(item.reason, 200)] : []),
      ...(item.nextAttemptAt && item.nextAttemptAt > now ? [`retry in ${span(item.nextAttemptAt - now)}`] : []),
    ].join(" · ");
  });
  return `Subscription limits${hidden ? ` (${hidden} hidden in Settings)` : ""}:\n${lines.join("\n")}`;
}
const bounded = <T>(record: Record<string, T>) => {
  const keys = Object.keys(record);
  for (const key of keys.slice(0, Math.max(0, keys.length - KEEP))) delete record[key];
};
/** Same update, same admission request ID: a replayed update cannot admit a second turn. */
const updateRequestId = (bot: number, update: number) => {
  const h = createHash("sha256").update(`telegram:${bot}:${update}`).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
};

/**
 * One Telegram bot per host. The token lives only in `<home>/telegram.json` (0600) and is redacted from every error.
 * Long-polls getUpdates (no public URL); the offset is persisted after each update and every effect is idempotent, so a replay after a crash changes nothing twice.
 * Only the chat paired with a short-lived code is heard; everyone else is ignored without a reply.
 */
export function startTelegram(options: {
  dispatch: (input: Request) => Promise<unknown>;
  /** Artifact scopes the project owns besides its own id: its agents and Jobs and the workspace scope of each coordinator chat. */
  artifactScopes: (projectId: string) => Promise<ReadonlySet<string>>;
  chats: (projectId: string) => Promise<DurableChat[]>;
  notifier: Notifier;
  receiveUpdates?: boolean;
  /** Approve a mergeable Job (result acceptance). Absent: the Approve button answers that it is unavailable. */
  approve?: (projectId: string, jobId: string) => Promise<AcceptanceOutcome>;
  report: (detail: string) => void;
  /** The bot or pairing state changed without an RPC (a chat paired), so open pages reread the snapshot. */
  changed?: () => void;
}) {
  const base = (process.env.PI_PROJECTS_TELEGRAM_API ?? "https://api.telegram.org").replace(/\/+$/, "");
  const pollSeconds = Number(process.env.PI_PROJECTS_TELEGRAM_POLL_S ?? 25),
    backoffMs = Number(process.env.PI_PROJECTS_TELEGRAM_BACKOFF_MS ?? 1000);
  const path = join(home(), "telegram.json");
  const state: State = existsSync(path)
    ? JSON.parse(readFileSync(path, "utf8"))
    : {
        version: 1,
        token: null,
        bot: null,
        owner: null,
        pairing: null,
        offset: 0,
        sentSeq: 0,
        route: null,
        keys: {},
        messages: {},
        lastError: null,
        lastPollAt: null,
      };
  const persist = () => {
    bounded(state.keys);
    bounded(state.messages);
    if (state.progress) bounded(state.progress);
    saveJson(path, state);
  };
  const redact = (text: string, token = state.token, chatId?: unknown) =>
    redactTelegramError(
      text,
      token,
      [state.owner?.chatId, state.bot?.id, chatId].flatMap((id) => (typeof id === "string" || typeof id === "number" ? [id] : [])),
    );
  const recordError = (error: DeliveryError) => {
    state.deliveryErrors = [...(state.deliveryErrors ?? []), error].slice(-20);
    persist();
  };
  /** Only a well-formed Bot API error about the rich format or an unknown method proves no message was created; a bare 4xx, 5xx and network errors are uncertain and never fall back. */
  const richRejected = (error: unknown): error is TelegramError =>
    error instanceof TelegramError &&
    (error.code === 400 || error.code === 404) &&
    error.apiDescription !== undefined &&
    (RICH_NOT_SUPPORTED.test(error.apiDescription) || RICH_FORMAT.test(error.apiDescription)) &&
    !TOPIC_GONE.test(unquoted(error.message)) &&
    !DESTINATION_REFUSED.test(unquoted(error.message));
  const recordRichRejection = (error: TelegramError, method: string, where?: { seq: number; part: number }) =>
    recordError({ kind: "rich-rejected", at: Date.now(), method, description: error.message, code: error.code, ...where });
  const richOr = async <T>(method: string, rich: () => Promise<T>, html: () => Promise<T>): Promise<T> => {
    try {
      return await rich();
    } catch (error) {
      if (!richRejected(error)) throw error;
      recordRichRejection(error, method);
      return html();
    }
  };
  let closed = false,
    rejected = false,
    polling = false,
    poll: AbortController | null = null,
    wake: (() => void) | null = null,
    flushing: Promise<void> | null = null,
    flushAgain = false,
    sendFailures = 0,
    retry: NodeJS.Timeout | undefined;
  const sleep = (ms: number) =>
    new Promise<void>((resolve) => {
      const timer = setTimeout(done, ms);
      function done() {
        clearTimeout(timer);
        if (wake === done) wake = null;
        resolve();
      }
      wake = done;
    });

  async function call<T>(method: string, body: Record<string, unknown> | FormData, signal?: AbortSignal, token = state.token): Promise<T> {
    if (!token) throw new TelegramError("No Telegram bot is set", 0);
    const chatId = body instanceof FormData ? body.get("chat_id") : body.chat_id;
    let response: Response;
    try {
      // The recipient is checked at the request itself, so no await before it can leave a former owner as the target.
      if (chatId != null && String(chatId) !== String(state.owner?.chatId))
        throw new TelegramRequestNotSentError("Telegram recipient changed");
      response = await fetch(`${base}/bot${token}/${method}`, {
        method: "POST",
        ...(body instanceof FormData ? { body } : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
        signal: signal ?? AbortSignal.timeout(body instanceof FormData ? 120_000 : 30_000),
      });
    } catch (error) {
      const description = redact(errorText(error), token, chatId);
      recordError({ kind: error instanceof TelegramRequestNotSentError ? "not-sent" : "network", at: Date.now(), method, description });
      if (error instanceof TelegramRequestNotSentError) throw new TelegramRequestNotSentError(description);
      throw new TelegramError(`Telegram ${method} failed: ${description}`, 0);
    }
    const raw: unknown = await response.json().catch(() => null);
    const data = telegramResponse.Check(raw) ? raw : null;
    if (!data?.ok) {
      const wellFormed = data?.ok === false && data.error_code !== undefined && data.description !== undefined;
      const description = redact(data?.description ?? `HTTP ${response.status}`, token, chatId),
        code = data?.error_code ?? response.status;
      recordError({
        kind: "api",
        at: Date.now(),
        method,
        httpStatus: response.status,
        code,
        description,
        descriptionProvided: data?.description !== undefined,
      });
      throw new TelegramError(
        `Telegram ${method}: ${description}`,
        code,
        data?.parameters?.retry_after,
        wellFormed ? data.description : undefined,
      );
    }
    return data.result as T;
  }
  const key = (action: Action) => {
    const id = randomBytes(6).toString("hex");
    state.keys[id] = action;
    return `k:${id}`;
  };
  /** Where the update being handled came from, so replies and acknowledgements stay in its topic; a reply that outlives a re-pairing is not sent into the new owner's chat. */
  const inbound = new AsyncLocalStorage<{ owner: number; thread?: number }>();
  const inboundThread = () => {
    const origin = inbound.getStore();
    return origin && origin.owner === state.owner?.chatId && topicsOn() ? origin.thread : undefined;
  };
  const topicHere = () => {
    const thread = inboundThread();
    return thread === undefined ? undefined : state.topics?.find((topic) => topic.thread === thread);
  };
  /** Where text from here goes: the topic's chat inside a topic, else the picked route. */
  const routeHere = (): TopicRef | null => topicHere() ?? state.route;
  async function say(text: string, buttons: Button[][] = [], target?: Target) {
    if (!state.owner || (inbound.getStore() && inbound.getStore()!.owner !== state.owner.chatId)) return;
    const chat_id = state.owner.chatId,
      thread = inThread(inboundThread()),
      markup = buttons.length ? { reply_markup: { inline_keyboard: buttons } } : {};
    const sent = await richOr(
      "sendRichMessage",
      () =>
        call<{ message_id: number }>("sendRichMessage", {
          chat_id,
          ...thread,
          rich_message: { markdown: richPlain(clip(text)) },
          ...markup,
        }),
      () => call<{ message_id: number }>("sendMessage", { chat_id, ...thread, text: clip(text), ...markup }),
    );
    if (target) state.messages[String(sent.message_id)] = target;
    persist();
  }

  const topicsOn = () => state.owner !== null && state.bot?.topics === true;
  const topicOf = (ref: TopicRef) => state.topics?.find((topic) => sameTopic(topic, ref));
  const topicKey = (ref: TopicRef) => `${ref.projectId}\n${ref.chatId}`;
  const creating = new Map<string, Promise<number | undefined>>(),
    cooldown = new Map<string, number>(),
    edits = new Map<string, Promise<void>>(),
    named = new Map<number, string>();
  const creationId = (ref: TopicRef) => `${state.bot?.id}:${state.owner?.chatId}:${topicKey(ref)}`;
  /** The topic name for a chat's current title and archived state; the given title is used when the chat is not found. */
  const topicNameOf =
    (ref: TopicRef, fallbackProject: string, fallbackTitle: string, fallbackArchived = false): TopicName =>
    async () => {
      const chat = await options
        .chats(ref.projectId)
        .then((chats) => chats.find((item) => item.id === ref.chatId))
        .catch(() => undefined);
      let project = fallbackProject;
      try {
        project = loadProject(ref.projectId).name;
      } catch {}
      return `${(chat?.archived ?? fallbackArchived) ? ARCHIVED_PREFIX : ""}${topicLabel(project, chat?.title ?? fallbackTitle)}`;
    };
  async function createTopic(id: string, ref: TopicRef, name: TopicName): Promise<number | undefined> {
    const owner = state.owner!.chatId,
      bot = state.bot?.id;
    try {
      const label = clip((await name()).trim() || "Main", TOPIC_NAME_MAX);
      if (state.owner?.chatId !== owner || state.bot?.id !== bot) return undefined;
      const created = await call<{ message_thread_id?: number }>("createForumTopic", { chat_id: owner, name: label }),
        thread = created?.message_thread_id;
      if (typeof thread !== "number" || !Number.isSafeInteger(thread) || thread <= 0) throw new Error("invalid createForumTopic result");
      if (state.owner?.chatId !== owner || state.bot?.id !== bot) return undefined;
      state.topics = [...(state.topics ?? []).filter((topic) => !sameTopic(topic, ref)), { ...ref, thread }];
      named.set(thread, label);
      persist();
      return thread;
    } catch {
      cooldown.set(id, Date.now() + backoffMs * 5);
      return undefined;
    }
  }
  /** The topic of a coordinator chat, created on first use. Undefined sends to the general thread: topics off, a failed creation or its cool-down. */
  async function topicFor(ref: TopicRef, name: TopicName): Promise<number | undefined> {
    if (!topicsOn()) return undefined;
    const known = topicOf(ref);
    if (known) return known.thread;
    const id = creationId(ref);
    if ((cooldown.get(id) ?? 0) > Date.now()) return undefined;
    let pending = creating.get(id);
    if (!pending) {
      pending = createTopic(id, ref, name).finally(() => creating.delete(id));
      creating.set(id, pending);
    }
    return pending;
  }
  /** Runs a send in a topic; if Telegram says the topic is gone, the mapping is dropped, a new topic is created and the same send is repeated once. */
  async function inTopic<T>(
    recipient: number,
    ref: TopicRef,
    name: TopicName,
    thread: number | undefined,
    run: (thread?: number) => Promise<T>,
    remember: (thread?: number) => void,
  ): Promise<T> {
    const bot = state.bot?.id;
    try {
      return await run(thread);
    } catch (error) {
      if (thread === undefined || !(error instanceof TelegramError && error.code === 400 && TOPIC_GONE.test(error.message))) throw error;
      if (state.owner?.chatId !== recipient || state.bot?.id !== bot)
        throw new TelegramRequestNotSentError("Telegram recipient changed during delivery");
      state.topics = (state.topics ?? []).filter((topic) => !(sameTopic(topic, ref) && topic.thread === thread));
      persist();
      const fresh = await topicFor(ref, name);
      if (state.owner?.chatId !== recipient || state.bot?.id !== bot)
        throw new TelegramRequestNotSentError("Telegram recipient changed during delivery");
      remember(fresh);
      return run(fresh);
    }
  }
  const active = () => listProjects().filter((project) => !project.deleted && !project.archived);
  const pick = <T extends { title: string }>(items: T[], query: string): T | undefined => {
    const index = Number(query);
    if (Number.isSafeInteger(index) && index >= 1 && index <= items.length) return items[index - 1];
    const lower = query.toLowerCase();
    return (
      items.find((item) => item.title.toLowerCase() === lower) ??
      (items.filter((item) => item.title.toLowerCase().startsWith(lower)).length === 1
        ? items.find((item) => item.title.toLowerCase().startsWith(lower))
        : undefined)
    );
  };
  async function routeName(route = routeHere()): Promise<string | null> {
    if (!route) return null;
    try {
      const project = loadProject(route.projectId),
        chat = (await options.chats(route.projectId)).find((item) => item.id === route.chatId);
      return `${project.name} · ${chat?.title ?? "Main"}`;
    } catch {
      return null;
    }
  }
  async function select(projectId: string, chatId: string) {
    const project = loadProject(projectId);
    if (project.deleted || project.archived) throw new Error(`${project.name} is not active`);
    const chat = (await options.chats(projectId)).find((item) => item.id === chatId);
    if (!chat || chat.archived) throw new Error("That chat is archived or gone");
    state.route = { projectId, chatId };
    persist();
    const bound = topicHere();
    if (bound && !sameTopic(bound, { projectId, chatId })) {
      const here = (await routeName(bound)) ?? "its chat";
      return say(
        `Picked ${project.name} · ${chat.title} for the general thread. This topic stays bound to ${here}; write in the topic of ${chat.title} to reach it.`,
      );
    }
    await say(`Now talking to ${project.name} · ${chat.title}. Send text to it, or /chats to pick another chat.`);
  }
  const help =
    "pi Projects. /projects pick a project, /chats pick a chat in it, /chat new <title> start one, /status where your text goes and refreshed subscription limits. /models shows project models; /models <query> finds models; /model <role> opens scoped model buttons, or add <provider/model> to set one. Plain text goes to the picked chat; reply to a message to send to its chat or answer its question.";

  async function readModelSettings(id: string) {
    const project = loadProject(id);
    if (project.deleted || project.archived) throw new Error("That project is inactive. Pick another with /projects.");
    const snapshot = await options.dispatch({ action: "settings-snapshot", id });
    if (!modelSettingsResponse.Check(snapshot)) throw new Error("Invalid model settings response");
    return snapshot;
  }
  async function readModelCatalog(id: string) {
    const catalog = await options.dispatch({ action: "model-picker-snapshot", id });
    if (!modelPickerResponse.Check(catalog)) throw new Error("Invalid model catalog response");
    return catalog;
  }
  async function saveModel(id: string, selection: ModelSelection, snapshot: Awaited<ReturnType<typeof readModelSettings>>) {
    await options.dispatch({
      action: "settings-update",
      id,
      confirm: id,
      expectedRevision: snapshot.revision,
      changes: selection.role === "coordinator" ? { model: selection.choice } : { models: { [selection.role]: selection.choice } },
    });
    return `Saved models for ${snapshot.values.name}: ${selection.role} = ${selection.choice ?? (selection.role === "verifier" ? "not configured" : "inherit coordinator")}. Coordinator changes apply to subsequent requests; agents use the new choice when created or retried. Running agents keep their model. No tasks were restarted.`;
  }
  async function showModelPicker(id: string, role: ModelRole, snapshot: Awaited<ReturnType<typeof readModelSettings>>, offset = 0) {
    const catalog = await readModelCatalog(id),
      choices = catalog.scoped.flatMap((reference) => {
        const item = catalog.items.find((item) => item.reference === reference);
        return item?.configured ? [item] : [];
      }),
      pageSize = 8,
      start = Math.max(0, Math.min(offset, Math.floor(Math.max(0, choices.length - 1) / pageSize) * pageSize)),
      { values, revision } = snapshot,
      current = role === "coordinator" ? values.model : (values.models[role] ?? (role === "verifier" ? null : values.model)),
      inherited = role !== "coordinator" && role !== "verifier" && !values.models[role],
      rows: Button[][] = choices.slice(start, start + pageSize).map((item) => [
        {
          text: clip(`${item.reference === current ? "Current · " : ""}${item.reference}`, 64),
          callback_data: key({ t: "model-set", projectId: id, role, revision, choice: item.reference }),
        },
      ]);
    if (role !== "coordinator" && role !== "verifier")
      rows.push([
        {
          text: `${inherited ? "Current · " : ""}Inherit coordinator`,
          callback_data: key({ t: "model-set", projectId: id, role, revision, choice: null }),
        },
      ]);
    if (role === "verifier" && !loadProject(id).verification?.enabled)
      rows.push([
        {
          text: `${current === null ? "Current · " : ""}No verifier`,
          callback_data: key({ t: "model-set", projectId: id, role, revision, choice: null }),
        },
      ]);
    const pages: Button[] = [];
    if (start > 0)
      pages.push({ text: "Previous", callback_data: key({ t: "model-page", projectId: id, role, revision, offset: start - pageSize }) });
    if (start + pageSize < choices.length)
      pages.push({ text: "Next", callback_data: key({ t: "model-page", projectId: id, role, revision, offset: start + pageSize }) });
    if (pages.length) rows.push(pages);
    return say(
      [
        `Choose ${role} model for ${clip(values.name, 120)}.`,
        `Current: ${clip(current ?? "not configured", 1000)}${inherited ? " (inherited)" : ""}`,
        choices.length
          ? `Page ${Math.floor(start / pageSize) + 1}/${Math.ceil(choices.length / pageSize)}. Scoped models only.`
          : catalog.scopeSet
            ? "None of your scoped models is usable. Check the scope and provider credentials in Settings."
            : "No scoped models configured. Set scoped models in Settings or Pi's enabledModels.",
        `Tap a choice, or use /models <query> and /model ${role} <provider/model>.`,
      ].join("\n"),
      rows,
    );
  }

  async function modelCommand(name: string, query: string) {
    const route = routeHere();
    if (!route) return say("Pick a project first: /projects");
    const id = route.projectId;
    let confirmation: string;
    try {
      const snapshot = await readModelSettings(id);
      if (name === "models" && query) {
        const catalog = await readModelCatalog(id);
        const terms = query.toLowerCase().split(/\s+/),
          matches = catalog.items.filter(
            (item) => item.configured && terms.every((term) => `${item.reference} ${item.name}`.toLowerCase().includes(term)),
          );
        if (!matches.length) return say(`No configured models match "${clip(query, 200)}". Try /models <provider or model name>.`);
        const lines = [`Configured models for ${snapshot.values.name}:`];
        let shown = 0;
        for (const item of matches) {
          if (shown === 20 || lines.join("\n").length + item.reference.length > 3400) break;
          lines.push(item.reference);
          shown++;
        }
        lines.push(`${shown} of ${matches.length} matches.${shown < matches.length ? " Refine your search: /models <query>." : ""}`);
        lines.push("Set one: /model worker <provider/model>");
        return say(lines.join("\n"));
      }
      const { values } = snapshot;
      if (!query)
        return say(
          [
            `Models for ${values.name}:`,
            `coordinator: ${values.model}`,
            ...inheritedModelRoles.map(
              (role) => `${role}: ${values.models[role] ?? values.model}${values.models[role] ? "" : " (inherited)"}`,
            ),
            `verifier: ${values.models.verifier ?? "not configured"}`,
            "",
            modelUsage,
          ].join("\n"),
        );
      const [role, choice, ...extra] = query.split(/\s+/);
      if (!modelRole.Check(role) || extra.length) return say(modelUsage);
      if (!choice) return await showModelPicker(id, role, snapshot);
      if (role === "coordinator" && choice === "inherit") return say("The coordinator cannot inherit a model.\n" + modelUsage);
      if (role === "verifier" && choice === "inherit")
        return say("The verifier never inherits. Use /model verifier none to clear it when verification is off.");
      const selected = (role !== "coordinator" && choice === "inherit") || (role === "verifier" && choice === "none") ? null : choice;
      confirmation = await saveModel(id, role === "coordinator" ? { role, choice } : { role, choice: selected }, snapshot);
    } catch (error) {
      return say(`Models not changed: ${errorText(error)}. Use /models to reread settings, or /models <query> to find a model.`);
    }
    return say(confirmation);
  }

  /** `/status` is an owner request, so it is one manual refresh: the host's cooldown, Retry-After and in-flight sharing still apply. */
  async function limitsStatus() {
    try {
      return formatLimits(await options.dispatch({ action: "limits-refresh" }));
    } catch (error) {
      const failed = `Refresh failed: ${clip(errorText(error), 200)}`;
      try {
        return `${failed}. Last known:\n${formatLimits(await options.dispatch({ action: "limits-snapshot" }))}`;
      } catch (error) {
        return `Limits unavailable: ${clip(errorText(error), 200)}`;
      }
    }
  }
  async function command(text: string) {
    const [, name, rest = ""] = /^\/(\w+)(?:@\w+)?\s*([\s\S]*)$/.exec(text) ?? [];
    const query = rest.trim();
    if (name === "models" || name === "model") return modelCommand(name, query);
    if (name === "projects" || (name === "project" && !query)) {
      const projects = active();
      return say(
        projects.length ? `Projects:\n${projects.map((project, i) => `${i + 1}. ${project.name}`).join("\n")}` : "No active projects.",
        projects.slice(0, 30).map((project) => [{ text: project.name, callback_data: key({ t: "project", projectId: project.id }) }]),
      );
    }
    if (name === "project") {
      const project = pick(
        active().map((item) => ({ ...item, title: item.name })),
        query,
      );
      if (!project) return say(`No project matches "${query}". /projects lists them.`);
      return select(project.id, "main");
    }
    if (name === "chats" || name === "chat") {
      const route = routeHere();
      if (!route) return say("Pick a project first: /projects");
      const projectId = route.projectId,
        chats = (await options.chats(projectId)).filter((chat) => !chat.archived);
      if (name === "chats" || !query)
        return say(
          `Chats in ${loadProject(projectId).name}:\n${chats.map((chat, i) => `${i + 1}. ${chat.title}`).join("\n")}`,
          chats.slice(0, 30).map((chat) => [{ text: chat.title, callback_data: key({ t: "chat", projectId, chatId: chat.id }) }]),
        );
      const created = /^new\b\s*(.*)$/i.exec(query);
      if (created) {
        const chat = (await options.dispatch({
          action: "chat-create",
          id: projectId,
          ...(created[1].trim() ? { title: created[1].trim().slice(0, 120) } : {}),
        })) as DurableChat;
        return select(projectId, chat.id);
      }
      const chat = pick(chats, query);
      if (!chat) return say(`No chat matches "${query}". /chats lists them.`);
      return select(projectId, chat.id);
    }
    if (name === "status") {
      const route = await routeName();
      return say(`${route ? `Text goes to ${route}.` : "No project picked: /projects."}\n\n${await limitsStatus()}`);
    }
    return say(help);
  }

  async function deliver(target: Target, text: string, updateId: number) {
    try {
      const project = loadProject(target.projectId);
      await options.dispatch({
        action: "message",
        id: target.projectId,
        text: text.slice(0, 32000),
        requestId: updateRequestId(state.bot!.id, updateId),
        origin: "telegram",
        ...(target.chatId !== "main" ? { chatId: target.chatId } : {}),
      });
      await say(
        `Sent to ${project.name} · ${(await options.chats(target.projectId)).find((chat) => chat.id === target.chatId)?.title ?? "Main"}.`,
      );
    } catch (error) {
      await say(`Not sent: ${errorText(error)}`);
    }
  }
  async function answer(projectId: string, entryId: string, text: string, updateId?: number): Promise<string> {
    const entry = inbox(projectDir(projectId)).find((item) => item.id === entryId);
    if (!entry || entry.kind !== "question") return "That question is gone.";
    if (entry.result) return `Already answered: ${entry.result.text}`;
    await options.dispatch({
      action: "answer",
      id: projectId,
      entry: entryId,
      text: text.slice(0, 32000),
      origin: "telegram",
      ...(updateId !== undefined ? { requestId: updateRequestId(state.bot!.id, updateId) } : {}),
    });
    return `Answered: ${text}`;
  }

  async function onMessage(message: Message, updateId: number) {
    const text = message.text?.trim();
    if (!text) return;
    const target = message.reply_to_message ? state.messages[String(message.reply_to_message.message_id)] : undefined;
    const topic =
      message.message_thread_id === undefined || !topicsOn()
        ? undefined
        : state.topics?.find((item) => item.thread === message.message_thread_id);
    if (target?.entryId && !text.startsWith("/")) {
      const entry = inbox(projectDir(target.projectId)).find((item) => item.id === target.entryId);
      if (entry?.kind === "question" && !entry.result) return say(await answer(target.projectId, target.entryId, text, updateId));
    }
    if (text.startsWith("/")) return command(text);
    if (target) return deliver(target, text, updateId);
    if (topic) return deliver({ projectId: topic.projectId, chatId: topic.chatId }, text, updateId);
    if (!state.route) return say("Pick a project first: /projects");
    return deliver(state.route, text, updateId);
  }
  const approveButton = (projectId: string, jobId: string): Button[][] => [
    [{ text: "Approve", callback_data: key({ t: "approve-job", projectId, jobId }) }],
  ];
  /** Acknowledges at once and reports the outcome later: auto-merge can take hours and must not hold the poll loop. */
  async function approveJob(projectId: string, jobId: string, clear: () => Promise<unknown> | undefined) {
    if (!options.approve) return say("Approve is not available on this host.");
    await clear();
    await say("Approving…");
    void options
      .approve(projectId, jobId)
      .then((outcome) => say(describeAcceptance(outcome)))
      .catch((error) => say(`Approve failed: ${errorText(error)}`, approveButton(projectId, jobId)))
      .catch(() => {});
  }
  async function onCallback(callback: NonNullable<Update["callback_query"]>) {
    await call("answerCallbackQuery", { callback_query_id: callback.id }).catch(() => {});
    const action = /^k:([a-f0-9]{12})$/.test(callback.data ?? "") ? state.keys[callback.data!.slice(2)] : undefined;
    if (!action) return say("This button has expired.");
    const clear = () =>
      callback.message
        ? call("editMessageReplyMarkup", {
            chat_id: callback.message.chat.id,
            message_id: callback.message.message_id,
            reply_markup: { inline_keyboard: [] },
          }).catch(() => {})
        : undefined;
    try {
      if (action.t === "project") return await select(action.projectId, "main");
      if (action.t === "chat") return await select(action.projectId, action.chatId);
      if (action.t === "answer") {
        const reply = await answer(action.projectId, action.entryId, action.text);
        await clear();
        return await say(reply);
      }
      if (action.t === "model-set" || action.t === "model-page") {
        const snapshot = await readModelSettings(action.projectId);
        if (snapshot.revision !== action.revision) throw new Error(`Model picker is stale. Reopen /model ${action.role}.`);
        if (action.t === "model-page") {
          await clear();
          return await showModelPicker(action.projectId, action.role, snapshot, action.offset);
        }
        if (action.choice !== null) {
          const catalog = await readModelCatalog(action.projectId);
          if (!catalog.scoped.includes(action.choice) || !catalog.items.some((item) => item.reference === action.choice && item.configured))
            throw new Error(`That model is no longer available in the scope. Reopen /model ${action.role}.`);
        }
        const reply = await saveModel(action.projectId, action, snapshot);
        for (const [id, entry] of Object.entries(state.keys))
          if (
            (entry.t === "model-set" || entry.t === "model-page") &&
            entry.projectId === action.projectId &&
            entry.role === action.role &&
            entry.revision === action.revision
          )
            delete state.keys[id];
        persist();
        await clear();
        return await say(reply);
      }
      return await approveJob(action.projectId, action.jobId, clear);
    } catch (error) {
      return say(`Failed: ${errorText(error)}`);
    }
  }
  async function handle(update: Update) {
    const message = update.message,
      callback = update.callback_query,
      chat = message?.chat ?? callback?.message?.chat;
    if (!chat) return;
    const code = message?.text ? /^\/(?:pair|start)(?:@\w+)?\s+(\d{6})$/.exec(message.text.trim())?.[1] : undefined;
    if (code && state.pairing) {
      const pairing = state.pairing;
      if (Date.now() > pairing.expiresAt) {
        state.pairing = null;
        persist();
        options.changed?.();
        return;
      }
      // Wrong codes and group chats get no reply; five wrong codes cancel the code.
      if (chat.type !== "private") return;
      if (!timingSafeEqual(Buffer.from(code), Buffer.from(pairing.code))) {
        pairing.wrong++;
        if (pairing.wrong >= PAIR_TRIES) state.pairing = null;
        persist();
        if (!state.pairing) options.changed?.();
        return;
      }
      if (state.owner?.chatId !== chat.id) {
        state.messages = {};
        state.progress = {};
        state.topics = [];
      }
      state.owner = {
        chatId: chat.id,
        name:
          [message?.from?.first_name ?? chat.first_name, message?.from?.username ? `@${message.from.username}` : ""]
            .filter(Boolean)
            .join(" ") || String(chat.id),
      };
      state.pairing = null;
      state.sentSeq = options.notifier.seq();
      persist();
      options.changed?.();
      await say(`Paired. ${help}`);
      return;
    }
    if (!state.owner || chat.id !== state.owner.chatId || (callback && callback.from.id !== state.owner.chatId)) return;
    if (callback) return inbound.run({ owner: chat.id, thread: callback.message?.message_thread_id }, () => onCallback(callback));
    if (message) return inbound.run({ owner: chat.id, thread: message.message_thread_id }, () => onMessage(message, update.update_id));
  }

  async function loop() {
    let failures = 0;
    while (!closed) {
      if (!state.token || rejected) {
        polling = false;
        await sleep(3_600_000);
        continue;
      }
      polling = true;
      const controller = new AbortController(),
        token = state.token;
      poll = controller;
      try {
        const updates = await call<Update[]>(
          "getUpdates",
          { offset: state.offset, timeout: pollSeconds, allowed_updates: ["message", "callback_query"] },
          AbortSignal.any([controller.signal, AbortSignal.timeout((pollSeconds + 15) * 1000)]),
          token,
        );
        if (controller.signal.aborted || token !== state.token) continue;
        await topicsRead;
        failures = 0;
        state.lastPollAt = Date.now();
        if (state.lastError) {
          state.lastError = null;
          persist();
        }
        for (const update of updates.sort((a, b) => a.update_id - b.update_id)) {
          if (update.update_id < state.offset || closed || token !== state.token) continue;
          try {
            await handle(update);
          } catch (error) {
            options.report(redact(`update ${update.update_id}: ${errorText(error)}`));
          }
          state.offset = update.update_id + 1;
          persist();
        }
      } catch (error) {
        if (controller.signal.aborted || closed || token !== state.token) continue;
        const failure = error instanceof TelegramError ? error : new TelegramError(redact(errorText(error)), 0);
        if (failure.code === 401 || failure.code === 404) {
          rejected = true;
          state.lastError = "Telegram rejected the bot token; set it again in Settings";
          persist();
          continue;
        }
        failures++;
        state.lastError =
          failure.code === 409 ? "Another client is reading this bot's updates (409); stop it or use another bot" : failure.message;
        persist();
        await sleep(failure.retryAfter ? failure.retryAfter * 1000 : Math.min(60_000, backoffMs * 2 ** Math.min(failures - 1, 10)));
      } finally {
        if (poll === controller) poll = null;
      }
    }
    polling = false;
  }
  /** Registers the "/" menu for private chats once per bot; a failure retries on its own timer and never touches polling or pairing. */
  let commandsFor: string | null = null,
    commandsRun = 0;
  async function registerCommands() {
    const token = state.token,
      botId = state.bot?.id;
    if (!token || botId === undefined || commandsFor === `${botId}`) return;
    const run = ++commandsRun;
    for (let attempt = 0; !closed && run === commandsRun && token === state.token; attempt++) {
      try {
        await call("setMyCommands", { commands: BOT_COMMANDS, scope: { type: "all_private_chats" } }, undefined, token);
        commandsFor = `${botId}`;
        return;
      } catch (error) {
        if (error instanceof TelegramError && (error.code === 401 || error.code === 404)) return;
        const wait =
          error instanceof TelegramError && error.retryAfter
            ? error.retryAfter * 1000
            : COMMANDS_RETRY_MS[Math.min(attempt, COMMANDS_RETRY_MS.length - 1)];
        await new Promise((resolve) => setTimeout(resolve, Number(process.env.PI_PROJECTS_TELEGRAM_BACKOFF_MS ?? wait)).unref());
      }
    }
  }
  /** Threaded Mode is switched in BotFather at any time, so the flag is read again at every start. */
  async function refreshTopics() {
    const token = state.token,
      bot = state.bot;
    if (!token || !bot) return;
    try {
      const me = await call<{ id: number; has_topics_enabled?: boolean }>("getMe", {}, undefined, token);
      if (token !== state.token || me.id !== bot.id || bot.topics === (me.has_topics_enabled === true)) return;
      bot.topics = me.has_topics_enabled === true;
      persist();
      options.changed?.();
    } catch {}
  }
  const topicsRead = options.receiveUpdates !== false ? refreshTopics() : Promise.resolve();
  if (options.receiveUpdates !== false) {
    void loop();
    void registerCommands();
  }

  /** Notice text is model Markdown, sent as Telegram HTML; the header and footer are ours, escaped. */
  function format(notice: Notice): { head: string; foot: string; richHead: string; richFoot: string; buttons: Button[][] } {
    const heading = `${notice.project} · ${notice.chat}`.replace(/[\uE000\uE001]/g, ""),
      label =
        `${LABEL[notice.kind]}${notice.kind === "result" || notice.kind === "question" || notice.kind === "pr" ? "" : `: ${notice.title}`}`.replace(
          /[\uE000\uE001]/g,
          "",
        );
    const head = `<b>${escapeHtml(heading)}</b>\n${escapeHtml(label)}\n\n`,
      richHead = `**${richPlain(heading)}**  \n${richPlain(label)}\n\n`;
    const hint = (text: string) => ({ foot: `\n\n<i>${text}</i>`, richFoot: `\n\n_${richPlain(text)}_` });
    if (notice.kind === "question")
      return {
        head,
        richHead,
        ...hint("Tap an answer, or reply to this message in your own words."),
        buttons: (notice.choices ?? []).map((choice) => [
          {
            text: choice.slice(0, 60),
            callback_data: key({ t: "answer", projectId: notice.projectId, entryId: notice.entryId!, text: choice }),
          },
        ]),
      };
    return {
      head,
      richHead,
      ...hint("Reply to this message to write to this chat."),
      buttons: notice.jobId && notice.mergeable ? approveButton(notice.projectId, notice.jobId) : [],
    };
  }
  async function authorizeArtifact(projectId: string, ref: string) {
    const match = /^artifact:([a-f0-9-]{36})\/(.+)$/.exec(ref);
    if (!match) throw new AttachmentError("invalid");
    const project = loadProject(projectId);
    if (project.deleted || project.archived) throw new Error("Project is no longer active");
    // A project-scoped ref (a binary result of the coordinator) needs no lookup; any other scope must be one this project owns.
    if (match[1] === projectId) return;
    if (!(await options.artifactScopes(projectId)).has(match[1])) throw new AttachmentError("unauthorized");
  }
  /** Caption-first media/album delivery; only text exceeding caption capacity spills over. Every returned message routes replies. */
  async function sendNotice(notice: Notice) {
    if (!state.owner) return;
    const startOwner = state.owner.chatId;
    const extracted = extractTelegramMedia(notice.text);
    const formatted = format({ ...notice, text: extracted.markdown });
    const buttons = formatted.buttons;
    let text = (formatted.head + markdownToTelegramHtml(extracted.markdown) + formatted.foot).replace(
      /\uE000(\d+)\uE001/g,
      (_, index: string) => escapeHtml(extracted.media[Number(index)].caption),
    );
    if (extracted.media.length && Array.from(htmlToPlain(text)).length > 1024) {
      text = text.replace(/<i>[^<]*<\/i>$/, notice.kind === "question" ? "<i>Reply or choose an answer.</i>" : "<i>Reply to chat.</i>");
    }
    const plan: TelegramPart[] = [];
    // A cursor without a plan comes from a release that cut the HTML at 4096; resuming it must cut the same way.
    const unplanned = state.sentPart?.seq === notice.seq && !state.sentPart.plan;
    if (!extracted.media.length && unplanned) {
      for (const chunk of splitTelegramHtml(text)) plan.push({ kind: "text", text: chunk });
    } else if (!extracted.media.length) {
      const chunks = splitRich(extracted.markdown, { head: formatted.richHead.length, foot: formatted.richFoot.length });
      if (!chunks.length) chunks.push({ source: "", markdown: "" });
      chunks.forEach((chunk, index) => {
        const last = index === chunks.length - 1;
        plan.push({
          kind: "text",
          text: (index ? "" : formatted.head) + markdownToTelegramHtml(chunk.source) + (last ? formatted.foot : ""),
          rich: (index ? "" : formatted.richHead) + chunk.markdown + (last ? formatted.richFoot : ""),
        });
      });
    } else {
      const short = notice.kind === "question" ? "Reply or choose an answer." : "Reply to chat.",
        named = (value: string, plain: (caption: string) => string) =>
          value.replace(/\uE000(\d+)\uE001/g, (_, index: string) => plain(extracted.media[Number(index)].caption));
      const split = splitTelegramCaption(text);
      let [caption = "", ...overflow] = split;
      let richOverflow: TelegramPart[] | undefined;
      if (overflow.length) {
        // Attachment captions stay HTML; the text beyond the caption is rich again, cut at whole blocks.
        const blocks = blocksOf(extracted.markdown),
          html = (lead: string) => named(formatted.head + markdownToTelegramHtml(lead), escapeHtml);
        let lead = 0;
        while (
          lead < blocks.length &&
          Array.from(
            htmlToPlain(
              html(
                blocks
                  .slice(0, lead + 1)
                  .map((block) => block.lines.join("\n"))
                  .join("\n\n"),
              ),
            ),
          ).length <= 1024
        )
          lead++;
        if (lead < blocks.length && Array.from(htmlToPlain(html(""))).length <= 1024) {
          const rest = blocks
              .slice(lead)
              .map((block) => block.lines.join("\n"))
              .join("\n\n"),
            chunks = splitRich(rest, { foot: `_${richPlain(short)}_`.length + 2, expand: (text) => named(text, richPlain) });
          caption = html(
            blocks
              .slice(0, lead)
              .map((block) => block.lines.join("\n"))
              .join("\n\n"),
          );
          richOverflow = chunks.map((chunk, index): TelegramPart => {
            const last = index === chunks.length - 1;
            return {
              kind: "text",
              text: named(markdownToTelegramHtml(chunk.source), escapeHtml) + (last ? `\n\n<i>${short}</i>` : ""),
              rich: chunk.markdown + (last ? `\n\n_${richPlain(short)}_` : ""),
            };
          });
        }
      }
      let album = extracted.media.length > 1 && !buttons.length;
      let total = 0;
      if (album)
        for (const media of extracted.media) {
          try {
            await authorizeArtifact(notice.projectId, media.ref);
            const meta = inspectTelegramMedia(projectDir(notice.projectId), media.ref);
            total += meta.size;
            if (meta.method === "sendDocument" || total > TELEGRAM_FILE_LIMIT) album = false;
          } catch {
            album = false;
          }
          if (!album) break;
        }
      for (let index = 0; index < extracted.media.length;) {
        const refs = extracted.media.slice(index, index + (album ? 10 : 1)).map((media) => media.ref);
        plan.push(
          refs.length > 1
            ? { kind: "album", refs, caption: index === 0 ? caption : "" }
            : { kind: "media", ref: refs[0], caption: index === 0 ? caption : "" },
        );
        index += refs.length;
      }
      if (richOverflow) plan.push(...richOverflow);
      else for (const chunk of overflow) plan.push({ kind: "text", text: chunk });
    }
    if (state.owner?.chatId !== startOwner) throw new Error("Telegram recipient changed during delivery");
    if (extracted.media.length && state.sentPart?.seq === notice.seq && !state.sentPart.plan && state.sentPart.parts > 0) {
      // A pre-media release checkpointed text chunks, not caption parts. Never guess which content to replay.
      state.sentPart.pendingMedia = true;
      persist();
      throw new Error(UNCERTAIN_MEDIA);
    }
    const ref: TopicRef = { projectId: notice.projectId, chatId: notice.chatId || "main" },
      name = topicNameOf(ref, notice.project, notice.chat || "Main");
    if (state.sentPart?.seq !== notice.seq) {
      const thread = await topicFor(ref, name);
      state.sentPart = { seq: notice.seq, chatId: startOwner, parts: 0, plan, ...(thread === undefined ? {} : { thread }) };
    }
    const sentPart = state.sentPart;
    const chatId = (sentPart.chatId ??= startOwner);
    // Every part goes to the chat the notice was bound to; an owner replaced mid-delivery never receives the rest.
    const bound = () => {
      if (state.owner?.chatId !== chatId) throw new Error("Telegram recipient changed during delivery");
    };
    if (!topicsOn()) delete sentPart.thread;
    const remember = (thread?: number) => {
      if (thread === undefined) delete sentPart.thread;
      else sentPart.thread = thread;
      persist();
    };
    const send = <T>(run: (thread?: number) => Promise<T>) => inTopic(chatId, ref, name, sentPart.thread, run, remember);
    const parts = sentPart.plan ?? plan;
    sentPart.plan = parts;
    persist();
    bound();
    if (sentPart.pendingMedia) throw new Error(UNCERTAIN_MEDIA);
    const hasMedia = parts.some((part) => part.kind !== "text");
    const target: Target = {
      projectId: notice.projectId,
      chatId: notice.chatId,
      ...(notice.kind === "question" ? { entryId: notice.entryId } : {}),
    };
    for (let index = sentPart.parts; index < parts.length; index++) {
      bound();
      const markup = index === parts.length - 1 && buttons.length ? { reply_markup: { inline_keyboard: buttons } } : {};
      // Only spillover or ungrouped items reply to the first media message.
      const reply =
        hasMedia && sentPart.anchorMessageId
          ? { reply_parameters: { message_id: sentPart.anchorMessageId, allow_sending_without_reply: true } }
          : {};
      let sent: { message_id: number }[];
      const part = parts[index];
      if (part.kind !== "text") {
        const refs = part.kind === "album" ? part.refs : [part.ref];
        let media: ReturnType<typeof loadTelegramMedia>[] = [];
        let refusal: AttachmentRefusal = "unreadable";
        try {
          let total = 0;
          for (const ref of refs) {
            await authorizeArtifact(notice.projectId, ref);
            if (total + inspectTelegramMedia(projectDir(notice.projectId), ref).size > TELEGRAM_FILE_LIMIT)
              throw new AttachmentError("too-large");
            const file = loadTelegramMedia(projectDir(notice.projectId), ref);
            total += file.size;
            if (total > TELEGRAM_FILE_LIMIT) throw new AttachmentError("too-large");
            media.push(file);
          }
        } catch (error) {
          media = [];
          if (error instanceof AttachmentError) refusal = error.reason;
          // An album falls back to single files, which record their own refusals.
          // A retry of a part whose fallback text failed to send must not record the same refusal again.
          const seen = (state.deliveryErrors ?? []).some((e) => e.kind === "attachment" && e.seq === notice.seq && e.part === index);
          if (part.kind !== "album" && !seen)
            recordError({
              at: Date.now(),
              method: "attachment",
              description: REFUSAL_TEXT[refusal],
              kind: "attachment",
              reason: refusal,
              seq: notice.seq,
              part: index,
            });
        }
        bound();
        if (!media.length && part.kind === "album") {
          // No request started: checkpoint individual fallbacks so one missing file cannot hide valid ones.
          parts.splice(
            index,
            1,
            ...refs.map((ref, item): TelegramPart => ({ kind: "media", ref, caption: item === 0 ? part.caption : "" })),
          );
          sentPart.plan = parts;
          persist();
          index--;
          continue;
        }
        if (!media.length) {
          sent = [
            await send((thread) =>
              call<{ message_id: number }>("sendMessage", {
                chat_id: chatId,
                ...inThread(thread),
                text: `${htmlToPlain(part.caption)}\n[Attachment not sent: ${REFUSAL_TEXT[refusal]}]`,
                ...markup,
                ...reply,
              }),
            ),
          ];
        } else {
          sentPart.pendingMedia = true;
          persist();
          const upload = async (document = false): Promise<{ message_id: number }[]> => {
            const form =
              part.kind === "album"
                ? telegramAlbumForm(media, chatId, part.caption, document || media.some((file) => file.method === "sendDocument"))
                : telegramMediaForm(media[0], chatId, part.caption, document);
            if ("reply_markup" in markup) form.body.set("reply_markup", JSON.stringify(markup.reply_markup));
            if ("reply_parameters" in reply) form.body.set("reply_parameters", JSON.stringify(reply.reply_parameters));
            const result = await send((thread) => {
              if (thread === undefined) form.body.delete("message_thread_id");
              else form.body.set("message_thread_id", String(thread));
              return call<{ message_id: number } | { message_id: number }[]>(form.method, form.body);
            });
            const messages = Array.isArray(result) ? result : [result];
            if (
              messages.length !== refs.length ||
              messages.some((message) => !message || !Number.isSafeInteger(message.message_id) || message.message_id <= 0) ||
              new Set(messages.map((message) => message.message_id)).size !== messages.length
            ) {
              const description = "Telegram upload response is incomplete; delivery uncertain";
              recordError({ kind: "incomplete-response", at: Date.now(), method: form.method, description });
              throw new TelegramError(description, 0);
            }
            return messages;
          };
          try {
            try {
              sent = await upload();
            } catch (error) {
              if (!(error instanceof TelegramError && error.code === 400) || media.some((file) => file.method === "sendDocument"))
                throw error;
              sent = await upload(true);
            }
          } catch (error) {
            if (error instanceof TelegramRequestNotSentError) {
              delete sentPart.pendingMedia;
              persist();
              throw error;
            }
            // Only explicit rejection proves Telegram did not create a message or album.
            if (error instanceof TelegramError && error.code >= 400 && error.code < 500) {
              delete sentPart.pendingMedia;
              persist();
              if (error.code === 400 || error.code === 413) {
                sent = [
                  await send((thread) =>
                    call<{ message_id: number }>("sendMessage", {
                      chat_id: chatId,
                      ...inThread(thread),
                      text: `${htmlToPlain(part.caption)}\n[Telegram rejected this attachment]`,
                      ...markup,
                      ...reply,
                    }),
                  ),
                ];
              } else throw error;
            } else throw error;
          }
          delete sentPart.pendingMedia;
        }
      } else if (part.rich !== undefined) {
        try {
          sent = [
            await send((thread) =>
              call<{ message_id: number }>("sendRichMessage", {
                chat_id: chatId,
                ...inThread(thread),
                rich_message: { markdown: part.rich },
                ...markup,
                ...reply,
              }),
            ),
          ];
        } catch (error) {
          if (!richRejected(error)) throw error;
          recordRichRejection(error, "sendRichMessage", { seq: notice.seq, part: index });
          // The rejection proves nothing was created; the plan now holds the HTML parts, so a retry or restart never tries rich again for this part.
          parts.splice(index, 1, ...splitTelegramHtml(part.text).map((text): TelegramPart => ({ kind: "text", text })));
          sentPart.plan = parts;
          persist();
          index--;
          continue;
        }
      } else {
        try {
          sent = [
            await send((thread) =>
              call<{ message_id: number }>("sendMessage", {
                chat_id: chatId,
                ...inThread(thread),
                text: part.text,
                parse_mode: "HTML",
                ...markup,
                ...reply,
              }),
            ),
          ];
        } catch (error) {
          if (!(error instanceof TelegramError && error.code === 400 && /can't parse entities/i.test(error.message))) throw error;
          sent = [
            await send((thread) =>
              call<{ message_id: number }>("sendMessage", {
                chat_id: chatId,
                ...inThread(thread),
                text: htmlToPlain(part.text),
                ...markup,
                ...reply,
              }),
            ),
          ];
        }
      }
      const routed = state.owner?.chatId === chatId;
      for (const message of sent) {
        if (routed) state.messages[String(message.message_id)] = target;
        sentPart.anchorMessageId ??= message.message_id;
      }
      sentPart.parts = index + 1;
      persist();
    }
  }
  /** Sends feed notices after `sentSeq` in order; a failure stops the batch and retries with backoff, so nothing is skipped or sent twice. */
  function flush(): Promise<void> {
    if (flushing) {
      flushAgain = true;
      return flushing;
    }
    const current = (flushing = (async () => {
      await topicsRead;
      do {
        flushAgain = false;
        while (!closed && state.token && state.owner && !rejected) {
          hold();
          const next = options.notifier.feed(state.sentSeq).items[0];
          if (!next) break;
          try {
            await sendNotice(next);
            sendFailures = 0;
          } catch (error) {
            sendFailures++;
            if (hold()) {
              sendFailures = 0;
              continue;
            }
            state.lastError = redact(errorText(error));
            persist();
            if (error instanceof TelegramRequestNotSentError) return;
            clearTimeout(retry);
            retry = setTimeout(() => void flush(), Math.min(60_000, backoffMs * 2 ** Math.min(sendFailures - 1, 10)));
            retry.unref();
            return;
          }
          state.sentSeq = Math.max(state.sentSeq, next.seq);
          delete state.sentPart;
          persist();
        }
      } while (flushAgain && !closed);
    })().finally(() => {
      if (flushing === current) flushing = null;
    }));
    return current;
  }
  /** Moves an upload that may have reached Telegram out of the outbox cursor, so later notices go on; its parts, plan and notice stay recoverable.
   *  A cursor behind `sentSeq` is a recovery the host left half done: its progress replaces the older held record. */
  function hold(): boolean {
    const part = state.sentPart;
    const chatId = part?.chatId ?? (part && (state.held ?? []).find((item) => item.seq === part.seq)?.ownerChatId) ?? state.owner?.chatId;
    if (!part || chatId === undefined || (!part.pendingMedia && part.seq > state.sentSeq)) return false;
    const notice = options.notifier.feed(part.seq - 1).items.find((item) => item.seq === part.seq);
    const previous = (state.held ?? []).find((item) => item.seq === part.seq);
    state.held = [
      ...(state.held ?? []).filter((item) => item.seq !== part.seq),
      { seq: part.seq, at: Date.now(), ownerChatId: chatId, sentPart: part, notice: notice ?? previous?.notice },
    ];
    state.sentSeq = Math.max(state.sentSeq, part.seq);
    delete state.sentPart;
    if (part.pendingMedia) state.lastError = UNCERTAIN_MEDIA;
    persist();
    return true;
  }
  /** Runs after any flush in progress, so it never shares the outbox cursor with one. */
  async function resolveHeld(seq: number, outcome: HeldOutcome) {
    const run = async () => {
      hold();
      const held = (state.held ?? []).find((item) => item.seq === seq);
      if (!held) throw new Error(`No held notice ${seq}`);
      const remove = () => {
        state.held = state.held!.filter((item) => item !== held);
        if (!state.held.some((item) => item.sentPart.pendingMedia)) state.lastError = null;
        persist();
      };
      const plan = held.sentPart.plan;
      const notice = held.notice ?? options.notifier.feed(seq - 1).items.find((item) => item.seq === seq);
      const sameOwner = state.owner?.chatId === held.ownerChatId;
      if (outcome === "delivered" && !sameOwner) return remove();
      if (outcome === "delivered" && !held.sentPart.pendingMedia) throw new Error("Nothing is uncertain in this held notice; resend it");
      // Delivered confirms only the part that was in flight; parts after it were never attempted, if they can still be sent.
      const confirmed = held.sentPart.parts + (outcome === "delivered" ? 1 : 0);
      if (outcome === "delivered" && (!plan || confirmed >= plan.length || !sameOwner || !notice)) return remove();
      if (!state.owner) throw new Error("Telegram is not paired");
      if (!sameOwner) throw new Error("Held notice was for a different Telegram account; mark it delivered to drop it");
      if (!plan) throw new Error("Held notice has no saved plan, so what was sent is unknown; verify in Telegram and mark it delivered");
      if (state.sentPart) throw new Error("A notice is being delivered; retry shortly");
      if (!notice) throw new Error("Held notice has left the notification feed; verify in Telegram and mark it delivered");
      const { pendingMedia: _, ...resumed } = held.sentPart;
      state.sentPart = { ...resumed, chatId: held.ownerChatId, parts: confirmed };
      try {
        await sendNotice(notice);
      } catch (error) {
        held.sentPart = state.sentPart!;
        held.at = Date.now();
        delete state.sentPart;
        persist();
        throw error;
      }
      delete state.sentPart;
      remove();
    };
    const previous = flushing ?? Promise.resolve();
    const done = previous.then(run);
    const gate: Promise<void> = done
      .then(
        () => {},
        () => {},
      )
      .finally(() => {
        if (flushing === gate) flushing = null;
      });
    flushing = gate;
    try {
      await done;
    } finally {
      await gate;
      void flush();
    }
    return snapshot();
  }

  const progressLocks = new Map<string, Promise<unknown>>();
  const mark = { done: "✅", doing: "▶️", todo: "⬜" } as const;
  function renderProgress(view: JobProgress): { html: string; rich: string } {
    const left = view.steps.filter((step) => step.status !== "done");
    const eta = view.etaMin ?? left.reduce((sum, step) => sum + step.estimateMin, 0);
    const done = view.steps.length - left.length;
    const title = view.title.replace(/[\uE000\uE001]/g, ""),
      lines = [
        ...view.steps.map((step) => `${mark[step.status]} ${step.title}${step.status === "done" ? "" : ` · ~${step.estimateMin} min`}`),
        left.length
          ? `${done}/${view.steps.length} done · about ${Math.max(1, Math.round(eta))} min left`
          : `${done}/${view.steps.length} done`,
      ];
    return {
      html: [`<b>${escapeHtml(title)}</b>`, ...lines.map(escapeHtml)].join("\n"),
      rich: `**${richPlain(title)}**  \n${richPlain(lines.join("\n"))}`,
    };
  }
  /** Sends the Job's progress message once, then edits it in place; a deleted message is replaced. Updates for one Job run in order.
   *  Best-effort: never rejects, because the host calls it fire-and-forget; `call` records the delivery error. */
  function progress(view: JobProgress): Promise<void> {
    const run = async () => {
      await topicsRead;
      if (!state.owner || !view.steps.length) return;
      const { html: text, rich } = renderProgress(view),
        chat_id = state.owner.chatId,
        stored = (state.progress ??= {})[view.jobId],
        prior = stored?.chatId === chat_id ? stored : undefined;
      if (prior?.text === text) return;
      const ref: TopicRef = { projectId: view.projectId, chatId: view.chatId },
        name = topicNameOf(ref, view.projectId, "Main");
      const wanted = await topicFor(ref, name);
      if (state.owner?.chatId !== chat_id) return;
      // A message sent to the general thread while the topic was unavailable is replaced once the topic exists.
      if (prior && (wanted === undefined || prior.thread === wanted)) {
        try {
          await richOr(
            "editMessageText",
            () => call("editMessageText", { chat_id, message_id: prior.messageId, rich_message: { markdown: rich } }),
            () => call("editMessageText", { chat_id, message_id: prior.messageId, text, parse_mode: "HTML" }),
          );
          if (state.progress?.[view.jobId] !== prior) return;
          prior.text = text;
          return persist();
        } catch (error) {
          if (!(error instanceof TelegramError) || error.code !== 400) throw error;
          if (/not modified/i.test(error.message)) {
            prior.text = text;
            return persist();
          }
          // Any other 400 means the message is gone: fall through and send a new one.
        }
        if (state.owner?.chatId !== chat_id) return;
      }
      let thread = wanted;
      const sent = await inTopic(
        chat_id,
        ref,
        name,
        wanted,
        (at) =>
          richOr(
            "sendRichMessage",
            () => call<{ message_id: number }>("sendRichMessage", { chat_id, ...inThread(at), rich_message: { markdown: rich } }),
            () => call<{ message_id: number }>("sendMessage", { chat_id, ...inThread(at), text, parse_mode: "HTML" }),
          ),
        (at) => (thread = at),
      );
      if (state.owner?.chatId !== chat_id) return;
      state.progress![view.jobId] = { messageId: sent.message_id, text, chatId: chat_id, ...(thread === undefined ? {} : { thread }) };
      state.messages[String(sent.message_id)] = { projectId: view.projectId, chatId: view.chatId };
      persist();
    };
    const next = (progressLocks.get(view.jobId) ?? Promise.resolve()).then(run, run);
    progressLocks.set(view.jobId, next);
    return next
      .catch(() => undefined)
      .finally(() => {
        if (progressLocks.get(view.jobId) === next) progressLocks.delete(view.jobId);
      });
  }

  async function snapshot() {
    const route = state.route ? { ...state.route, name: await routeName() } : null;
    return {
      configured: Boolean(state.token),
      botUsername: state.bot?.username ?? null,
      paired: Boolean(state.owner),
      owner: state.owner?.name ?? null,
      pairing:
        state.pairing && state.pairing.expiresAt > Date.now() ? { code: state.pairing.code, expiresAt: state.pairing.expiresAt } : null,
      route,
      topics: state.bot?.topics === true,
      lastError: state.lastError,
      held: (state.held ?? []).map((item) => ({
        seq: item.seq,
        at: item.at,
        uncertain: item.sentPart.pendingMedia === true,
        resendable: item.sentPart.plan !== undefined,
        confirmedParts: item.sentPart.parts,
        remainingParts: item.sentPart.plan ? item.sentPart.plan.length - item.sentPart.parts : null,
      })),
      deliveryErrors: state.deliveryErrors ?? [],
      lastPollAt: state.lastPollAt,
      polling: polling && !rejected,
    };
  }
  const restart = () => {
    poll?.abort();
    wake?.();
  };
  return {
    snapshot,
    flush,
    resolveHeld,
    /** Keeps a chat's topic named after the chat's title, with a 📦 prefix while archived (private chats cannot close or reopen topics). Best-effort: `call` records a failure. */
    chatChanged(projectId: string, chat: DurableChat): Promise<void> {
      const ref: TopicRef = { projectId, chatId: chat.id },
        id = topicKey(ref);
      // Edits of one topic run in order and each sends the chat's latest name, so the last change wins.
      const run = async () => {
        try {
          await topicsRead;
          await creating.get(creationId(ref));
          const topic = topicOf(ref);
          if (!topic || !topicsOn()) return;
          const owner = state.owner!.chatId,
            label = clip((await topicNameOf(ref, projectId, chat.title, chat.archived === true)()).trim(), TOPIC_NAME_MAX);
          if (named.get(topic.thread) === label || state.owner?.chatId !== owner || !topicsOn() || topicOf(ref)?.thread !== topic.thread)
            return;
          try {
            await call("editForumTopic", { chat_id: owner, message_thread_id: topic.thread, name: label });
            named.set(topic.thread, label);
          } catch (error) {
            named.delete(topic.thread);
            throw error;
          }
        } catch {}
      };
      const next = (edits.get(id) ?? Promise.resolve()).then(run);
      edits.set(id, next);
      return next.finally(() => {
        if (edits.get(id) === next) edits.delete(id);
      });
    },
    progress,
    async setToken(token: string) {
      let bot: { id: number; username: string; has_topics_enabled?: boolean };
      try {
        bot = await call<{ id: number; username: string; has_topics_enabled?: boolean }>("getMe", {}, undefined, token);
      } catch (error) {
        throw new Error(
          error instanceof TelegramError && error.code === 401
            ? "Telegram rejected this token (401 Unauthorized)"
            : errorText(error).split(token).join("[token]"),
        );
      }
      const same = state.bot?.id === bot.id;
      Object.assign(
        state,
        { token, bot: { id: bot.id, username: bot.username, topics: bot.has_topics_enabled === true }, lastError: null },
        same
          ? {}
          : { owner: null, pairing: null, offset: 0, route: null, keys: {}, messages: {}, deliveryErrors: [], held: [], topics: [] },
      );
      rejected = false;
      persist();
      restart();
      void flush();
      if (options.receiveUpdates !== false) void registerCommands();
      return snapshot();
    },
    pair() {
      if (!state.token) throw new Error("Set a bot token first");
      state.pairing = { code: String(randomInt(0, 1_000_000)).padStart(6, "0"), expiresAt: Date.now() + PAIR_MS, wrong: 0 };
      persist();
      return snapshot();
    },
    unpair() {
      state.owner = null;
      state.pairing = null;
      persist();
      return snapshot();
    },
    remove() {
      Object.assign(state, {
        token: null,
        bot: null,
        owner: null,
        pairing: null,
        offset: 0,
        route: null,
        keys: {},
        messages: {},
        lastError: null,
        deliveryErrors: [],
        held: [],
        topics: [],
      });
      persist();
      restart();
      return snapshot();
    },
    close() {
      closed = true;
      clearTimeout(retry);
      restart();
    },
  };
}
export type Telegram = ReturnType<typeof startTelegram>;

/** One plain message to the paired owner from outside the host (deploy runs while the host is down). Never throws. */
export async function sendOwnerMessage(text: string): Promise<void> {
  try {
    const state = JSON.parse(readFileSync(join(home(), "telegram.json"), "utf8")) as State;
    if (!state.token || !state.owner) return;
    const base = (process.env.PI_PROJECTS_TELEGRAM_API ?? "https://api.telegram.org").replace(/\/+$/, "");
    await fetch(`${base}/bot${state.token}/sendMessage`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: state.owner.chatId, text: clip(text) }),
      signal: AbortSignal.timeout(15_000),
    });
  } catch {}
}
