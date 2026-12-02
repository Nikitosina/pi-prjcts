import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { home, saveJson } from "./state.ts";

/**
 * Subscription limits for the bottom bar. Host-side only: tokens and raw provider responses stay here, the browser gets
 * normalized samples. Sources, passive first (see docs/subscription-limits.md):
 *   headers  - rate-limit headers on responses Pi already receives (pi-ai `onResponse`)
 *   endpoint - read-only GET of the provider's own usage endpoint with the login Pi or the Codex CLI already holds
 */
export type LimitProvider = "claude" | "codex" | "cursor" | "eliza" | "kimi" | "ollama" | "zai";
/** "mo" is Cursor's monthly billing cycle. */
export type LimitWindow = "5h" | "7d" | "mo";
export type LimitSample = {
  provider: LimitProvider;
  window: LimitWindow;
  usedPercent: number;
  resetsAt: number | null;
  observedAt: number;
};
export type LimitSource = "headers" | "endpoint";
export type ElizaUsage = {
  amountUsd: number;
  periodStartAt: number;
  periodEndAt: number;
  account: string;
  pool: string | null;
  observedAt: number;
};
/** What Ollama's balance endpoint reports in dollars, next to the percent windows. */
export type OllamaCredits = { includedUsd: number | null; allowanceUsd: number | null; purchasedUsd: number | null; observedAt: number };
export type ProviderLimits = {
  provider: LimitProvider;
  label: string;
  samples: Array<LimitSample & { source: LimitSource }>;
  status: "ok" | "no-data" | "unavailable";
  reason: string | null;
  lastAttemptAt: number | null;
  nextAttemptAt: number | null;
  /** Cursor only: the in-page sign-in flow. */ connect?: CursorConnect;
  /** Eliza only: actual month-to-date cost from its usage endpoint. */ usage?: ElizaUsage | null;
  /** Ollama only: remaining credits in USD from its balance endpoint. */ credits?: OllamaCredits | null;
};
export type CursorConnect = { state: "idle" | "waiting" | "failed"; loginUrl: string | null; error: string | null };

const LABELS: Record<LimitProvider, string> = {
  claude: "Claude",
  codex: "Codex",
  cursor: "Cursor",
  eliza: "Eliza",
  kimi: "Kimi",
  ollama: "Ollama",
  zai: "Z.ai",
};
export type LimitVisibility = Record<LimitProvider, boolean>;
const DEFAULT_VISIBILITY: LimitVisibility = { claude: true, codex: true, cursor: true, eliza: true, kimi: true, ollama: true, zai: true };
const visibilityPath = () => join(home(), "limits-visibility.json");
/** Display only: hidden providers are refreshed with the others, so a later re-enable shows the same numbers. */
export function limitsVisibility(): LimitVisibility {
  try {
    const saved = JSON.parse(readFileSync(visibilityPath(), "utf8"));
    return Object.fromEntries(
      (Object.keys(LABELS) as LimitProvider[]).map((provider) => [provider, saved?.[provider] !== false]),
    ) as LimitVisibility;
  } catch {
    return { ...DEFAULT_VISIBILITY };
  }
}
export function setLimitVisibility(provider: LimitProvider, visible: boolean): LimitVisibility {
  const next = { ...limitsVisibility(), [provider]: visible };
  saveJson(visibilityPath(), next);
  return next;
}
/** Endpoints are polled only by the owner's refresh, at most once per provider per cooldown. */
export const MANUAL_COOLDOWN_MS = 15_000,
  REQUEST_TIMEOUT_MS = 10_000;
/** An exhausted window counts as a known quota reset only while its reading is this fresh. */
export const QUOTA_SAMPLE_FRESH_MS = 5 * 60_000;
const WINDOW_SECONDS = { "5h": 5 * 3600, "7d": 7 * 86400 };

type Polled = Array<Omit<LimitSample, "provider" | "observedAt">>;
type ElizaReading = Omit<ElizaUsage, "observedAt">;
type OllamaReading = Omit<OllamaCredits, "observedAt">;
type PollResult = { samples: Polled; usage?: ElizaReading | null; credits?: OllamaReading | null };
type Stored = LimitSample & { source: LimitSource };
type OwnState = {
  samples: Map<LimitWindow, Stored>;
  usage: ElizaUsage | null;
  credits: OllamaCredits | null;
  reason: string | null;
  unavailable: boolean;
  lastAttemptAt: number | null;
  lastManualAt: number;
  holdUntil: number;
  inflight?: Promise<void>;
};
const state = new Map<LimitProvider, OwnState>();
const entry = (provider: LimitProvider) => {
  let value = state.get(provider);
  if (!value)
    state.set(
      provider,
      (value = {
        samples: new Map(),
        usage: null,
        credits: null,
        reason: null,
        unavailable: false,
        lastAttemptAt: null,
        lastManualAt: -Infinity,
        holdUntil: 0,
      }),
    );
  return value;
};

const clamp = (value: number) => Math.min(100, Math.max(0, value));
// Only numbers and numeric strings: Number(null), Number(false) and Number([]) are 0, which would read as "nothing left".
const finite = (value: unknown): number | null => {
  const number = typeof value === "number" ? value : typeof value === "string" && value.trim() !== "" ? Number(value) : NaN;
  return Number.isFinite(number) ? number : null;
};
/** Seconds-or-milliseconds epoch to milliseconds (1e10 separates the two units). */
const epochMs = (value: unknown): number | null => {
  const number = finite(value);
  return number === null || number <= 0 ? null : number > 1e10 ? number : number * 1000;
};
/** Window by length so a weekly-only plan never shows as "5h". */
export function windowForSeconds(seconds: number): LimitWindow | null {
  if (!(seconds > 0)) return null;
  const [five, seven] = [WINDOW_SECONDS["5h"], WINDOW_SECONDS["7d"]];
  return seconds <= five * 1.5 ? "5h" : seconds >= seven * 0.5 ? "7d" : null;
}

function record(provider: LimitProvider, source: LimitSource, samples: Polled, observedAt = Date.now()): void {
  const own = entry(provider);
  for (const sample of samples) {
    const previous = own.samples.get(sample.window);
    if (previous && previous.observedAt > observedAt) continue;
    own.samples.set(sample.window, { provider, ...sample, observedAt, source });
  }
}

/** Passive: called for every provider response with its headers. Unknown providers and unparsable values are ignored. */
export function observeLimitHeaders(modelProvider: string, headers: Record<string, string>, at = Date.now()): void {
  const get = (name: string) => {
    const key = Object.keys(headers).find((item) => item.toLowerCase() === name);
    return key === undefined ? undefined : headers[key];
  };
  if (modelProvider === "anthropic") {
    const samples: Polled = [];
    for (const window of ["5h", "7d"] as const) {
      // Utilization is a 0..1 fraction; reset is epoch seconds.
      const used = finite(get(`anthropic-ratelimit-unified-${window}-utilization`));
      if (used !== null)
        samples.push({ window, usedPercent: clamp(used * 100), resetsAt: epochMs(get(`anthropic-ratelimit-unified-${window}-reset`)) });
    }
    if (samples.length) record("claude", "headers", samples, at);
  } else if (modelProvider === "openai-codex") {
    const samples: Polled = [];
    for (const slot of ["primary", "secondary"] as const) {
      const used = finite(get(`x-codex-${slot}-used-percent`)),
        minutes = finite(get(`x-codex-${slot}-window-minutes`));
      const window = minutes === null ? null : windowForSeconds(minutes * 60);
      if (used !== null && window) samples.push({ window, usedPercent: clamp(used), resetsAt: epochMs(get(`x-codex-${slot}-reset-at`)) });
    }
    if (samples.length) record("codex", "headers", samples, at);
  }
}

/** Latest reset among exhausted windows. Uses cached observations only, never provider requests. */
export function quotaResetAt(model: string, now = Date.now()): number | undefined {
  const provider = model.startsWith("anthropic/")
    ? "claude"
    : model.startsWith("openai-codex/")
      ? "codex"
      : model.startsWith("cursor/")
        ? "cursor"
        : model.startsWith("kimi-coding/")
          ? "kimi"
          : model.startsWith("zai/")
            ? "zai"
            : undefined;
  if (!provider) return undefined;
  const resets = [...(state.get(provider)?.samples.values() ?? [])].flatMap((sample) =>
    sample.usedPercent >= 100 &&
    sample.resetsAt !== null &&
    Number.isFinite(new Date(sample.resetsAt).getTime()) &&
    sample.resetsAt > now &&
    now - sample.observedAt <= QUOTA_SAMPLE_FRESH_MS
      ? [sample.resetsAt]
      : [],
  );
  return resets.length ? Math.max(...resets) : undefined;
}

/**
 * Credentials come from Pi's own resolver when the host provides one (it renews an expiring OAuth login under the auth-store lock, the same
 * path a model request takes, so a token that expired while nobody used the provider is renewed here instead of being sent stale). Without it,
 * or when it knows no login, the stored token is read from disk on every attempt. Nothing is cached between attempts.
 */
export type TokenResolver = (providerId: string) => Promise<string | undefined>;
let resolveToken: TokenResolver | null = null;
export function setLimitsTokenResolver(resolver: TokenResolver | null): void {
  resolveToken = resolver;
}
const RENEW_TIMEOUT_MS = 20_000;
async function currentToken(providerId: string, what: string, fromDisk: () => Promise<string | undefined>): Promise<string | undefined> {
  if (resolveToken) {
    let renewed: string | undefined;
    try {
      renewed = await Promise.race([
        resolveToken(providerId),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error("timeout")), RENEW_TIMEOUT_MS).unref()),
      ]);
    } catch (error) {
      // A rejected refresh token is an auth problem; a failed renewal request (offline, timeout, 5xx) is not, and nothing is stored from it.
      const text = error instanceof Error ? `${error.message} ${error.cause instanceof Error ? error.cause.message : ""}` : "";
      if (/invalid_grant|invalid_client|unauthorized|\b40[013]\b/i.test(text))
        throw new Retry(`${what} sign-in was rejected when renewing it. Sign in again`, null, true);
      throw new Retry(`Couldn't renew the ${what} sign-in right now`);
    }
    if (renewed) return renewed;
  }
  return fromDisk();
}
/** One attempt, and after an auth rejection one more with whatever the credentials now hold if that is a different token. */
async function withToken<T>(
  providerId: string,
  what: string,
  fromDisk: () => Promise<string | undefined>,
  attempt: (token: string) => Promise<T>,
): Promise<T> {
  const token = await currentToken(providerId, what, fromDisk);
  if (!token) throw new Retry(`No ${what} sign-in found (log in with /login)`, null, true);
  try {
    return await attempt(token);
  } catch (error) {
    if (!(error instanceof Retry && error.signedOut)) throw error;
    const again = await currentToken(providerId, what, fromDisk);
    if (!again || again === token) throw error;
    return attempt(again);
  }
}

async function readJson(path: string): Promise<any> {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch {
    return null;
  }
}

/** `signedOut` is only for a real 401/403 (or no credential at all); everything else, network included, is transient and keeps the normal backoff. */
class Retry extends Error {
  afterMs: number | null;
  signedOut: boolean;
  constructor(message: string, afterMs: number | null = null, signedOut = false) {
    super(message);
    this.afterMs = afterMs;
    this.signedOut = signedOut;
  }
}
const unreachable = (what: string) => new Retry(`Couldn't reach ${what}`);
const retryAfter = (response: Response, now = Date.now()) => {
  const value = response.headers.get("retry-after")?.trim();
  if (!value) return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return seconds > 0 ? seconds * 1000 : null;
  const at = Date.parse(value);
  return Number.isFinite(at) && at > now ? at - now : null;
};
async function getJson(
  url: string,
  headers: Record<string, string>,
  what: string,
  authHint = "Pi renews it before it expires; if this stays, sign in again",
): Promise<any> {
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) }).catch(() => {
    throw unreachable(what);
  });
  if (response.status === 401 || response.status === 403) {
    await response.body?.cancel();
    throw new Retry(`${what} rejected the sign-in (HTTP ${response.status}). ${authHint}`, null, true);
  }
  if (response.status === 429) {
    await response.body?.cancel();
    throw new Retry(`${what} rate limited the usage request`, retryAfter(response));
  }
  if (response.status >= 500) {
    await response.body?.cancel();
    throw new Retry(`${what} is having trouble (HTTP ${response.status})`, retryAfter(response));
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw new Retry(`${what} usage request failed (HTTP ${response.status})`);
  }
  // The timeout also covers the body; a connection that dies mid-body is the network, not a bad response.
  const text = await response.text().catch(() => {
    throw unreachable(what);
  });
  try {
    return JSON.parse(text);
  } catch {
    throw new Retry(`${what} returned an unreadable usage response`);
  }
}

/** Current Kimi Coding response: fractions under `usages`; monthly code duplicates monthly total and is not another window. */
export function parseKimiUsage(data: unknown): Polled {
  const usages = data !== null && typeof data === "object" ? (data as { usages?: unknown }).usages : null;
  const samples: Polled = [];
  for (const [window, key] of [
    ["5h", "limit_5h"],
    ["mo", "limit_month_total"],
  ] as const) {
    const raw = usages !== null && typeof usages === "object" ? (usages as Record<string, any>)[key] : undefined;
    if (raw === undefined) continue;
    const used = finite(raw?.used_ratio);
    if (used === null) throw new Retry("Kimi returned an unreadable usage response");
    samples.push({
      window,
      usedPercent: clamp(used * 100),
      resetsAt: typeof raw?.reset_time === "string" ? Date.parse(raw.reset_time) || null : null,
    });
  }
  return samples;
}
const kimiUsageUrl = () => process.env.PI_PROJECTS_KIMI_USAGE_URL ?? "https://api.kimi.com/coding/v1/usages";
async function pollKimi(): Promise<Polled> {
  // Kimi Coding is subscription-backed but authenticates this read-only usage endpoint with its existing API key.
  const data = await withToken(
    "kimi-coding",
    "Kimi",
    () => storedKey("kimi-coding"),
    (token) => getJson(kimiUsageUrl(), { Authorization: `Bearer ${token}` }, "Kimi", "Log in to kimi-coding with /login"),
  );
  return parseKimiUsage(data);
}

const asRecord = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? Object.fromEntries(Object.entries(value)) : null;
/** Z.ai GLM Coding Plan quota. TIME_LIMIT is the MCP and web-search allowance, not a model quota. */
const ZAI_MODEL_QUOTAS = new Set(["CREDIT_LIMIT", "TOKENS_LIMIT"]);
/** `unit` 3 is hours and 6 is weeks: only these exact durations are the two windows the bar shows. */
const zaiWindow = (unit: number | null, number: number | null): LimitWindow | null =>
  unit === 3 && number === 5 ? "5h" : unit === 6 && number === 1 ? "7d" : null;
/** Body-level codes Z.ai uses for a missing, invalid or expired token. */
const ZAI_AUTH_CODES = new Set([401, 1000, 1001, 1002, 1003, 1004]);
export function parseZaiUsage(data: unknown): Polled {
  const unreadable = () => new Retry("Z.ai returned an unreadable usage response");
  const root = asRecord(data);
  if (!root) throw unreadable();
  const code = finite(root.code);
  if (code !== null && ZAI_AUTH_CODES.has(code)) throw new Retry("Z.ai rejected the sign-in. Check the Z.ai API key in Pi", null, true);
  if (root.success === false || (code !== null && code !== 200)) throw unreadable();
  const limits = asRecord(root.data)?.limits;
  if (!Array.isArray(limits)) throw unreadable();
  const samples: Polled = [];
  for (const item of limits) {
    const raw = asRecord(item);
    if (!raw || typeof raw.type !== "string" || !ZAI_MODEL_QUOTAS.has(raw.type)) continue;
    const window = zaiWindow(finite(raw.unit), finite(raw.number));
    if (!window || samples.some((sample) => sample.window === window)) continue;
    // `percentage` is rounded to a whole percent; the counters are exact.
    const used = finite(raw.currentValue),
      total = finite(raw.usage),
      percent = used !== null && total !== null && total > 0 ? (used / total) * 100 : finite(raw.percentage);
    if (percent === null) throw unreadable();
    samples.push({ window, usedPercent: clamp(percent), resetsAt: epochMs(raw.nextResetTime) });
  }
  return samples;
}
const zaiUsageUrl = () => process.env.PI_PROJECTS_ZAI_USAGE_URL ?? "https://api.z.ai/api/monitor/usage/quota/limit";
/** The API key Pi resolves for the `zai` provider (config, environment or auth.json); the host wires it to Pi's model runtime. */
export type ZaiKeyResolver = () => Promise<string | undefined>;
let resolveZaiKey: ZaiKeyResolver | null = null;
export function setZaiKeyResolver(resolver: ZaiKeyResolver | null): void {
  resolveZaiKey = resolver;
}
async function pollZai(): Promise<Polled> {
  return withToken(
    "zai",
    "Z.ai",
    async () => (await resolveZaiKey?.().catch(() => undefined)) || storedKey("zai"),
    async (token) =>
      parseZaiUsage(await getJson(zaiUsageUrl(), { Authorization: `Bearer ${token}` }, "Z.ai", "Check the Z.ai API key in Pi")),
  );
}

/**
 * Ollama Cloud's `GET /api/balance` (documented in ollama/docs/openapi.yaml, bearer API key). `included` has two shapes: current plans report
 * remaining and allowance dollars for a period (a monthly window; used = 1 - balance / allowance), legacy plans report the remaining percent and reset
 * of a session (the 5-hour window) and a week (the 7-day window). `/api/usage` only counts requests and is not a quota.
 */
export function parseOllamaBalance(data: unknown): { samples: Polled; credits: OllamaReading } {
  const unreadable = () => new Retry("Ollama returned an unreadable balance response");
  const record = asRecord;
  const root = record(data),
    included = record(root?.included);
  if (!root || !included) throw unreadable();
  const purchasedRaw = record(root.purchased)?.balance_usd,
    purchasedUsd = purchasedRaw === undefined ? null : finite(purchasedRaw);
  const date = (value: unknown) => (typeof value === "string" ? Date.parse(value) || null : null);
  const samples: Polled = [];
  let includedUsd: number | null = null,
    allowanceUsd: number | null = null;
  if ("session" in included || "weekly" in included) {
    for (const [window, key] of [
      ["5h", "session"],
      ["7d", "weekly"],
    ] as const) {
      const raw = record(included[key]),
        remaining = finite(raw?.remaining_percent);
      if (!raw || remaining === null) throw unreadable();
      samples.push({ window, usedPercent: clamp(100 - remaining), resetsAt: date(raw.resets_at) });
    }
  } else {
    includedUsd = finite(included.balance_usd);
    allowanceUsd = finite(included.allowance_usd);
    if (includedUsd === null || allowanceUsd === null) throw unreadable();
    // A plan with no included allowance has no percent to show; the dollars still reach the details.
    if (allowanceUsd > 0)
      samples.push({
        window: "mo",
        usedPercent: clamp((1 - includedUsd / allowanceUsd) * 100),
        resetsAt: date(record(included.period)?.until),
      });
  }
  return { samples, credits: { includedUsd, allowanceUsd, purchasedUsd } };
}
/**
 * Providers that may receive the Ollama Cloud key: every model of the provider talks to https://ollama.com. A name proves nothing, so a local or
 * proxy server called "ollama" never gets the key, and a custom provider pointed at Cloud does.
 */
export function ollamaCloudProviderIds(providers: { id: string; baseUrls: string[] }[]): string[] {
  const cloud = (baseUrl: string) => {
    try {
      const url = new URL(baseUrl);
      return url.protocol === "https:" && url.hostname === "ollama.com";
    } catch {
      return false;
    }
  };
  return providers.filter((provider) => provider.baseUrls.length > 0 && provider.baseUrls.every(cloud)).map((provider) => provider.id);
}
const ollamaBalanceUrl = () => process.env.PI_PROJECTS_OLLAMA_BALANCE_URL ?? "https://ollama.com/api/balance";
/** The API key of the Ollama Cloud connection Pi already holds; the host wires it to Pi's model runtime. Never cached, never sent anywhere else. */
export type OllamaKeyResolver = () => Promise<string | undefined>;
let resolveOllamaKey: OllamaKeyResolver | null = null;
export function setOllamaKeyResolver(resolver: OllamaKeyResolver | null): void {
  resolveOllamaKey = resolver;
}
async function pollOllama(): Promise<PollResult> {
  const key = await resolveOllamaKey?.().catch(() => undefined);
  if (!key) throw new Retry("No Ollama Cloud connection found in Pi. Add an Ollama Cloud provider with its API key to Pi", null, true);
  const data = await getJson(ollamaBalanceUrl(), { Authorization: `Bearer ${key}` }, "Ollama", "Check the Ollama Cloud API key in Pi");
  return parseOllamaBalance(data);
}

const claudeUsageUrl = () => process.env.PI_PROJECTS_CLAUDE_USAGE_URL ?? "https://api.anthropic.com/api/oauth/usage";
const codexUsageUrl = () => process.env.PI_PROJECTS_CODEX_USAGE_URL ?? "https://chatgpt.com/backend-api/wham/usage";
const storedAccess = async (key: string) => {
  const token = (await readJson(join(getAgentDir(), "auth.json")))?.[key]?.access;
  return typeof token === "string" && token ? token : undefined;
};
const storedKey = async (key: string) => {
  const token = (await readJson(join(getAgentDir(), "auth.json")))?.[key]?.key;
  return typeof token === "string" && token ? token : undefined;
};
// Read-only on purpose: refreshing the Claude Code credential would rotate its refresh token and sign the CLI out.
export type ClaudeCodeCredentialReader = () => Promise<string | undefined>;
// Claude Code suffixes the service with a hash of CLAUDE_CONFIG_DIR when that selects another profile.
const claudeCodeKeychainService = () => {
  const dir = process.env.CLAUDE_CONFIG_DIR?.normalize("NFC");
  return dir ? `Claude Code-credentials-${createHash("sha256").update(dir).digest("hex").slice(0, 8)}` : "Claude Code-credentials";
};
const readClaudeCodeKeychain: ClaudeCodeCredentialReader = () =>
  new Promise((resolve) => {
    if (process.platform !== "darwin" || process.env.PI_PROJECTS_CLAUDE_CODE_KEYCHAIN === "off") return resolve(undefined);
    execFile("security", ["find-generic-password", "-s", claudeCodeKeychainService(), "-w"], { timeout: 5000 }, (error, stdout) =>
      resolve(error ? undefined : stdout.trim() || undefined),
    );
  });
const readClaudeCodeFile: ClaudeCodeCredentialReader = async () => {
  const path =
    process.env.PI_PROJECTS_CLAUDE_CODE_CREDENTIALS ??
    join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), ".credentials.json");
  try {
    return await readFile(path, "utf8");
  } catch {
    return undefined;
  }
};
let claudeCodeReader: ClaudeCodeCredentialReader | null = null;
export function setClaudeCodeCredentialReader(reader: ClaudeCodeCredentialReader | null): void {
  claudeCodeReader = reader;
}
const readClaudeCodeCredential = async () =>
  claudeCodeReader ? claudeCodeReader() : ((await readClaudeCodeKeychain()) ?? (await readClaudeCodeFile()));
const CLAUDE_CODE_EXPIRED = "Claude Code sign-in expired; it renews the next time Claude Code runs";
async function claudeCodeToken(now = Date.now()): Promise<string | undefined> {
  const raw = await readClaudeCodeCredential().catch(() => undefined);
  let oauth: { accessToken?: unknown; expiresAt?: unknown } | undefined;
  try {
    oauth = raw ? JSON.parse(raw)?.claudeAiOauth : undefined;
  } catch {
    return undefined;
  }
  const token = oauth?.accessToken;
  if (typeof token !== "string" || !token) return undefined;
  const expiresAt = finite(oauth?.expiresAt);
  if (expiresAt !== null && expiresAt <= now) throw new Retry(CLAUDE_CODE_EXPIRED, null, true);
  return token;
}

async function pollClaude(): Promise<Polled> {
  const request = (token: string, authHint?: string) =>
    getJson(
      claudeUsageUrl(),
      { Authorization: `Bearer ${token}`, "anthropic-beta": "oauth-2025-04-20", "User-Agent": "claude-code/2.1.0" },
      "Claude",
      authHint,
    );
  let data: any;
  try {
    // Read-only GET; undocumented. Same call Claude Code's own usage view makes.
    data = await withToken("anthropic", "Claude", () => storedAccess("anthropic"), request);
  } catch (error) {
    if (!(error instanceof Retry && error.signedOut)) throw error;
    const token = await claudeCodeToken();
    if (!token) throw error;
    data = await request(token, "Sign in again with Claude Code");
  }
  const samples: Polled = [];
  for (const [window, raw] of [
    ["5h", data?.five_hour],
    ["7d", data?.seven_day],
  ] as const) {
    const used = finite(raw?.utilization);
    // Utilization is already a percent here (the 0..1 fraction is only the header form).
    if (used !== null)
      samples.push({
        window,
        usedPercent: clamp(used),
        resetsAt: typeof raw.resets_at === "string" ? Date.parse(raw.resets_at) || null : epochMs(raw.resets_at),
      });
  }
  return samples;
}

async function pollCodex(): Promise<Polled> {
  const cliTokens = async () => (await readJson(join(process.env.CODEX_HOME ?? join(homedir(), ".codex"), "auth.json")))?.tokens;
  const account = async (): Promise<string | null> => {
    const id = (await readJson(join(getAgentDir(), "auth.json")))?.["openai-codex"]?.accountId ?? (await cliTokens())?.account_id;
    return typeof id === "string" && id ? id : null;
  };
  const fromDisk = async () => (await storedAccess("openai-codex")) ?? ((await cliTokens())?.access_token || undefined);
  // Read-only GET; undocumented. Same call the Codex app's usage view makes.
  const data = await withToken("openai-codex", "ChatGPT/Codex", fromDisk, async (token) => {
    const id = await account();
    return getJson(
      codexUsageUrl(),
      {
        Authorization: `Bearer ${token}`,
        ...(id ? { "ChatGPT-Account-Id": id } : {}),
        "User-Agent": "codex-cli",
        originator: "Codex Desktop",
      },
      "Codex",
    );
  });
  const samples: Polled = [];
  for (const raw of [data?.rate_limit?.primary_window, data?.rate_limit?.secondary_window]) {
    const used = finite(raw?.used_percent),
      seconds = finite(raw?.limit_window_seconds);
    const window = seconds === null ? null : windowForSeconds(seconds);
    if (used !== null && window)
      samples.push({
        window,
        usedPercent: clamp(used),
        resetsAt:
          epochMs(raw.reset_at) ?? (finite(raw.reset_after_seconds) === null ? null : Date.now() + finite(raw.reset_after_seconds)! * 1000),
      });
  }
  return samples;
}

/** Cursor hosts; overridable so the e2e never reaches cursor.com. */
const cursorDashboard = () => process.env.PI_PROJECTS_CURSOR_DASHBOARD ?? "https://cursor.com";
const cursorApi = () => process.env.PI_PROJECTS_CURSOR_API ?? "https://api2.cursor.sh";
/** The session JWT Cursor's own login (the CLI's browser flow, also Pi's `/login cursor`) issues; `sub` builds the dashboard cookie. */
function cursorSession(token: string): { cookie: string; expiresAt: number | null } | null {
  try {
    const payload = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8"));
    if (typeof payload.sub !== "string" || !payload.sub) return null;
    return {
      cookie: `WorkosCursorSessionToken=${encodeURIComponent(payload.sub)}%3A%3A${token}`,
      expiresAt: typeof payload.exp === "number" ? payload.exp * 1000 : null,
    };
  } catch {
    return null;
  }
}
/** Read-only: Pi's own Cursor login first, then the cursor-agent file token (`~/.cursor/auth.json`, older CLIs). Keychain and IDE storage are not read. */
async function cursorToken(): Promise<string | null> {
  const pi = (await readJson(join(getAgentDir(), "auth.json")))?.cursor?.access;
  if (typeof pi === "string" && pi) return pi;
  const cli = (await readJson(join(homedir(), ".cursor", "auth.json")))?.accessToken;
  return typeof cli === "string" && cli ? cli : null;
}
async function pollCursor(): Promise<Polled> {
  const token = await cursorToken(),
    session = token ? cursorSession(token) : null;
  if (!token || !session) throw new Retry("No Cursor sign-in found. Use Connect Cursor", null, true);
  if (session.expiresAt !== null && session.expiresAt <= Date.now())
    throw new Retry("Cursor sign-in expired. Use Connect Cursor", null, true);
  // Read-only GET; undocumented dashboard route (the one cursor.com/dashboard and pi-cursor's /cursor.usage call).
  const data = await getJson(
    `${cursorDashboard()}/api/usage-summary`,
    { Cookie: session.cookie, Origin: "https://cursor.com", Referer: "https://cursor.com/dashboard" },
    "Cursor",
  );
  const plan = data?.individualUsage?.plan,
    used = finite(plan?.totalPercentUsed);
  if (plan?.enabled === false || used === null) return [];
  return [
    {
      window: "mo",
      usedPercent: clamp(used),
      resetsAt: typeof data.billingCycleEnd === "string" ? Date.parse(data.billingCycleEnd) || null : null,
    },
  ];
}

const utcMonth = (at: number) => {
  const date = new Date(at),
    year = date.getUTCFullYear(),
    month = date.getUTCMonth();
  return [Date.UTC(year, month, 1), Date.UTC(year, month + 1, 1)] as const;
};
/** EffectiveUsage partitions spending across the returned buckets, so their monthly stats sum to actual spend. */
export function parseElizaUsage(data: unknown, startedAt = Date.now(), finishedAt = startedAt): ElizaReading | null {
  const record = (value: unknown): Record<string, unknown> | null =>
    value !== null && typeof value === "object" && !Array.isArray(value) ? Object.fromEntries(Object.entries(value)) : null;
  const root = record(data),
    account = root?.account,
    pool = root?.pool,
    usage = record(root?.usage);
  if (!root || typeof account !== "string" || !account || typeof pool !== "string" || !usage)
    throw new Retry("Eliza returned an unreadable usage response");
  let amountUsd = 0,
    buckets = 0;
  for (const bucket of Object.values(usage)) {
    const monthly = record(record(bucket)?.stats)?.monthly,
      rawCost = record(monthly)?.cost;
    const cost = typeof rawCost === "number" || (typeof rawCost === "string" && rawCost.trim()) ? finite(rawCost) : null;
    if (cost === null || cost < 0) throw new Retry("Eliza returned an unreadable usage response");
    amountUsd += cost;
    buckets++;
  }
  const [periodStartAt, periodEndAt] = utcMonth(startedAt);
  if (utcMonth(finishedAt)[0] !== periodStartAt) throw new Retry("Eliza usage crossed the UTC month boundary");
  if (!buckets) return null;
  if (!Number.isFinite(amountUsd)) throw new Retry("Eliza returned an unreadable usage response");
  return { amountUsd, periodStartAt, periodEndAt, account, pool: pool || null };
}
const elizaUsageUrl = () => process.env.PI_PROJECTS_ELIZA_USAGE_URL ?? "https://api.eliza.yandex.net/v2/usage";
async function pollEliza(): Promise<PollResult> {
  const token = process.env.ELIZA_TOKEN?.trim();
  if (!token) throw new Retry("No Eliza OAuth token found. Set ELIZA_TOKEN on the host", null, true);
  const startedAt = Date.now();
  const data = await getJson(elizaUsageUrl(), { Authorization: `OAuth ${token}` }, "Eliza", "Set a current ELIZA_TOKEN on the host");
  return { samples: [], usage: parseElizaUsage(data, startedAt, Date.now()) };
}

/** Browser e2e only: PI_PROJECTS_LIMITS_FIXTURE=<file> replaces provider endpoints with local data. Cursor always uses its own fake/real poller. */
const fixture = (provider: LimitProvider): (() => Promise<PollResult>) | undefined =>
  // Cursor and Ollama (when its balance URL is set) read the test's fake endpoint instead of the fixture file.
  process.env.PI_PROJECTS_LIMITS_FIXTURE && provider !== "cursor" && !(provider === "ollama" && process.env.PI_PROJECTS_OLLAMA_BALANCE_URL)
    ? async (): Promise<PollResult> => {
        const data = await readJson(process.env.PI_PROJECTS_LIMITS_FIXTURE!),
          fail = data?.[`${provider}Fail`];
        if (fail === "unreachable") throw unreachable(LABELS[provider]);
        if (fail === "auth")
          throw new Retry(
            `${LABELS[provider]} rejected the sign-in (HTTP 401). Pi renews it before it expires; if this stays, sign in again`,
            null,
            true,
          );
        return {
          samples:
            provider === "eliza"
              ? []
              : provider === "ollama"
                ? data?.ollama
                  ? parseOllamaBalance(data.ollama).samples
                  : []
                : (data?.[provider] ?? []),
          ...(provider === "eliza" ? { usage: data?.eliza ? parseElizaUsage(data.eliza) : null } : {}),
          ...(provider === "ollama" ? { credits: data?.ollama ? parseOllamaBalance(data.ollama).credits : null } : {}),
        };
      }
    : undefined;
const POLLERS: Record<LimitProvider, () => Promise<PollResult>> = {
  claude: async () => ({ samples: await pollClaude() }),
  codex: async () => ({ samples: await pollCodex() }),
  cursor: async () => ({ samples: await pollCursor() }),
  eliza: pollEliza,
  kimi: async () => ({ samples: await pollKimi() }),
  ollama: pollOllama,
  zai: async () => ({ samples: await pollZai() }),
};
const pollerOf = (provider: LimitProvider): (() => Promise<PollResult>) => fixture(provider) ?? POLLERS[provider];

/** The refresh button: waits out the provider's Retry-After, shares a request in flight, and is rate-limited per provider. */
function refreshProvider(provider: LimitProvider, now: number): Promise<void> {
  const own = entry(provider);
  if (own.inflight) return own.inflight;
  if (now < own.holdUntil || now - own.lastManualAt < MANUAL_COOLDOWN_MS) return Promise.resolve();
  own.lastManualAt = now;
  own.lastAttemptAt = now;
  const startedAt = Date.now();
  own.inflight = pollerOf(provider)()
    .then(
      (result) => {
        // Ollama's and Z.ai's reading is the whole account state: a plan change must not leave the old plan's windows behind.
        if (provider === "ollama" || provider === "zai") own.samples.clear();
        record(provider, "endpoint", result.samples);
        if (provider === "eliza") own.usage = result.usage ? { ...result.usage, observedAt: Date.now() } : null;
        if (provider === "ollama") own.credits = result.credits ? { ...result.credits, observedAt: Date.now() } : null;
        const hasData = result.samples.length > 0 || own.usage !== null || own.credits !== null;
        own.holdUntil = 0;
        own.reason = hasData ? null : provider === "eliza" ? "Eliza returned no usage data" : "The provider returned no usage windows";
        own.unavailable = false;
      },
      (error) => {
        own.reason = error instanceof Error ? error.message : "Usage request failed";
        own.unavailable = error instanceof Retry && error.signedOut;
        const afterMs = error instanceof Retry ? error.afterMs : null;
        own.holdUntil = afterMs !== null ? now + Date.now() - startedAt + afterMs : 0;
      },
    )
    .finally(() => {
      own.inflight = undefined;
    });
  return own.inflight;
}

/**
 * "Connect Cursor": Cursor's own browser login (PKCE; the flow `cursor-agent login` and Pi's `/login cursor` use), run host-side.
 * The user opens the URL, the host polls Cursor until the login completes, then stores the tokens in Pi's auth store, the
 * same place `/login cursor` keeps them. Nothing is pasted and the browser never sees a token.
 */
/** Merge the `cursor` entry into Pi's auth.json (where `/login cursor` keeps it): one read-modify-write, atomic rename, 0600, every other entry untouched. */
async function storeCursorLogin(credential: { type: "oauth"; access: string; refresh: string; expires: number }): Promise<void> {
  const path = join(getAgentDir(), "auth.json"),
    temp = `${path}.${process.pid}.tmp`;
  // A missing file starts empty; an unreadable one is never overwritten.
  const text = await readFile(path, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return "{}";
    throw error;
  });
  const current = JSON.parse(text);
  await writeFile(temp, JSON.stringify({ ...current, cursor: credential }, null, 2) + "\n", { mode: 0o600 });
  await rename(temp, path);
}
const LOGIN_WINDOW_MS = 5 * 60_000;
let connect: CursorConnect & { startedAt: number } = { state: "idle", loginUrl: null, error: null, startedAt: 0 };
/** `changed` runs when the flow ends (signed in and read once, failed or timed out), so open pages reread without polling. */
export function startCursorLogin(now = Date.now(), changed: () => void = () => {}): CursorConnect {
  if (connect.state === "waiting" && now - connect.startedAt < LOGIN_WINDOW_MS) return connect;
  const verifier = randomBytes(96).toString("base64url"),
    challenge = createHash("sha256").update(verifier).digest("base64url"),
    uuid = randomUUID();
  const loginUrl = `${cursorDashboard()}/loginDeepControl?${new URLSearchParams({ challenge, uuid, mode: "login", redirectTarget: "cli" })}`;
  const flow = (connect = { state: "waiting", loginUrl, error: null, startedAt: now });
  void (async () => {
    let wait = 1000;
    while (connect === flow && Date.now() - flow.startedAt < LOGIN_WINDOW_MS) {
      await new Promise((resolve) => setTimeout(resolve, wait));
      const response = await fetch(`${cursorApi()}/auth/poll?uuid=${uuid}&verifier=${verifier}`, {
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      }).catch(() => null);
      if (response?.status === 404 || !response) {
        wait = Math.min(wait * 1.2, 5000);
        continue;
      }
      if (!response.ok) throw new Error(`Cursor login failed (HTTP ${response.status})`);
      const done = (await response.json()) as { accessToken?: unknown; refreshToken?: unknown };
      if (typeof done.accessToken !== "string" || typeof done.refreshToken !== "string") throw new Error("Cursor login returned no tokens");
      const session = cursorSession(done.accessToken);
      if (!session) throw new Error("Cursor login returned an unreadable token");
      await storeCursorLogin({
        type: "oauth",
        access: done.accessToken,
        refresh: done.refreshToken,
        expires: (session.expiresAt ?? Date.now() + 3600_000) - 300_000,
      });
      connect = { state: "idle", loginUrl: null, error: null, startedAt: 0 };
      // The owner pressed Connect: read the new sign-in's usage once, outside the refresh cooldown.
      entry("cursor").lastManualAt = -Infinity;
      await refreshProvider("cursor", Date.now()).catch(() => {});
      changed();
      return;
    }
    if (connect === flow) {
      connect = { state: "failed", loginUrl: null, error: "The Cursor sign-in was not completed in time", startedAt: flow.startedAt };
      changed();
    }
  })().catch((error) => {
    if (connect === flow) {
      connect = {
        state: "failed",
        loginUrl: null,
        error: error instanceof Error ? error.message : "Cursor sign-in failed",
        startedAt: flow.startedAt,
      };
      changed();
    }
  });
  return connect;
}

/** Normalized state for the browser. Triggers at most one poll per provider per 5 minutes (plus backoff after failures); `refresh` polls now. */
/** A read returns what was last observed and never contacts a provider; `refresh` is the owner's refresh button. */
export async function limitsSnapshot(
  now = Date.now(),
  refresh = false,
): Promise<{ providers: ProviderLimits[]; visibility: LimitVisibility; observedAt: number }> {
  if (refresh) await Promise.all((Object.keys(LABELS) as LimitProvider[]).map((provider) => refreshProvider(provider, now)));
  const providers = (Object.keys(LABELS) as LimitProvider[]).map((provider): ProviderLimits => {
    const own = entry(provider),
      samples = [...own.samples.values()].sort((a, b) => a.window.localeCompare(b.window)),
      hasData = samples.length > 0 || own.usage !== null || own.credits !== null;
    return {
      provider,
      label: LABELS[provider],
      samples,
      status: hasData ? "ok" : own.unavailable ? "unavailable" : "no-data",
      reason: own.reason,
      lastAttemptAt: own.lastAttemptAt,
      nextAttemptAt: own.holdUntil > now ? own.holdUntil : null,
      ...(provider === "cursor" ? { connect: { state: connect.state, loginUrl: connect.loginUrl, error: connect.error } } : {}),
      ...(provider === "eliza" ? { usage: own.usage } : {}),
      ...(provider === "ollama" ? { credits: own.credits } : {}),
    };
  });
  return { providers, visibility: limitsVisibility(), observedAt: Date.now() };
}

/** Test seam: forget everything observed. */
export function resetLimitsForTest(): void {
  state.clear();
  connect = { state: "idle", loginUrl: null, error: null, startedAt: 0 };
}
