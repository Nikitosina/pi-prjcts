// Unit checks for src/usage-limits.ts using header shapes recorded from real responses (values only, no credentials).
// No network: the endpoint pollers are replaced by PI_PROJECTS_LIMITS_FIXTURE and a missing file.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "usage-limits-"));
process.env.PI_PROJECTS_LIMITS_FIXTURE = join(dir, "missing.json");
// Private agent dir and HOME: the real Cursor sign-in is never read, and no request leaves the machine.
const agent = join(dir, "agent"),
  userHome = join(dir, "home");
mkdirSync(agent);
mkdirSync(userHome);
process.env.PI_CODING_AGENT_DIR = agent;
process.env.HOME = userHome;
process.env.PI_PROJECTS_HOME = join(dir, "projects");
const seen = [];
const fake = createServer((req, res) => {
  seen.push({ url: req.url, cookie: req.headers.cookie });
  res.writeHead(200, { "content-type": "application/json" });
  res.end(
    JSON.stringify({ billingCycleEnd: "2026-11-01T00:00:00.000Z", individualUsage: { plan: { enabled: true, totalPercentUsed: 75.5 } } }),
  );
});
await new Promise((ok) => fake.listen(0, "127.0.0.1", ok));
process.env.PI_PROJECTS_CURSOR_DASHBOARD = `http://127.0.0.1:${fake.address().port}`;
const {
  MANUAL_COOLDOWN_MS,
  observeLimitHeaders,
  limitsSnapshot,
  resetLimitsForTest,
  windowForSeconds,
  parseElizaUsage,
  parseKimiUsage,
  parseZaiUsage,
  parseOllamaBalance,
  ollamaCloudProviderIds,
  setOllamaKeyResolver,
  limitsVisibility,
  setLimitVisibility,
} = await import("../src/usage-limits.ts");
const find = (snapshot, provider) => snapshot.providers.find((item) => item.provider === provider);

// Exact current Kimi shape: fractional five-hour and monthly-total quotas. The duplicate monthly-code quota is not another window.
const kimiSamples = parseKimiUsage({
  limits: [{ detail: { limit: "100", used: "48", remaining: "52" }, window: { duration: 300, timeUnit: "TIME_UNIT_MINUTE" } }],
  usages: {
    limit_5h: { used_ratio: 0.4849, reset_time: "2026-11-01T10:42:30Z" },
    limit_month_total: { used_ratio: 0.2703, reset_time: "2026-12-01T00:00:00Z" },
    limit_month_code: { used_ratio: 0.2703, reset_time: "2026-12-01T00:00:00Z" },
  },
});
assert.deepEqual(
  kimiSamples.map(({ window, resetsAt }) => ({ window, resetsAt })),
  [
    { window: "5h", resetsAt: Date.parse("2026-11-01T10:42:30Z") },
    { window: "mo", resetsAt: Date.parse("2026-12-01T00:00:00Z") },
  ],
);
assert.ok(Math.abs(kimiSamples[0].usedPercent - 48.49) < 1e-9);
assert.ok(Math.abs(kimiSamples[1].usedPercent - 27.03) < 1e-9);
assert.deepEqual(parseKimiUsage({ usages: {} }), [], "missing Kimi quotas are no data, not zero");
assert.throws(() => parseKimiUsage({ usages: { limit_5h: { used_ratio: "bad", reset_time: null } } }), /unreadable usage response/);
assert.deepEqual(parseKimiUsage({ usages: { limit_5h: { used_ratio: 2, reset_time: "bad" } } })[0], {
  window: "5h",
  usedPercent: 100,
  resetsAt: null,
});

// Z.ai: model quotas are CREDIT_LIMIT (current plans) and TOKENS_LIMIT (older); TIME_LIMIT is the MCP allowance. unit 3 = hours, 6 = weeks, reset in epoch ms.
const zaiLimit = (type, unit, number, extra = {}) => ({ type, unit, number, percentage: 1, nextResetTime: 1796206052195, ...extra });
const zaiSamples = parseZaiUsage({
  code: 200,
  success: true,
  data: {
    level: "lite",
    limits: [
      zaiLimit("CREDIT_LIMIT", 3, 5, { usage: 2000, currentValue: 4, remaining: 1995, nextResetTime: 1796206052195 }),
      zaiLimit("CREDIT_LIMIT", 6, 1, { percentage: 50, nextResetTime: 1796792751983 }),
      zaiLimit("TIME_LIMIT", 5, 1, { percentage: 99, nextResetTime: 1 }),
    ],
  },
});
assert.deepEqual(zaiSamples, [
  { window: "5h", usedPercent: 0.2, resetsAt: 1796206052195 },
  { window: "7d", usedPercent: 50, resetsAt: 1796792751983 },
]);
assert.deepEqual(parseZaiUsage({ code: 200, data: { limits: [zaiLimit("TOKENS_LIMIT", 3, 5, { percentage: 130 })] } }), [
  { window: "5h", usedPercent: 100, resetsAt: 1796206052195 },
]);
assert.deepEqual(
  parseZaiUsage({ code: 200, data: { limits: [zaiLimit("TIME_LIMIT", 5, 1)] } }),
  [],
  "the MCP allowance is not a model window",
);
assert.deepEqual(parseZaiUsage({ code: 200, data: { limits: [zaiLimit("CREDIT_LIMIT", 1, 1)] } }), [], "an unknown unit is no window");
assert.deepEqual(
  parseZaiUsage({
    code: 200,
    data: {
      limits: [
        zaiLimit("CREDIT_LIMIT", 3, 8, { percentage: 90 }),
        zaiLimit("CREDIT_LIMIT", 6, 2, { percentage: 80 }),
        zaiLimit("CREDIT_LIMIT", 3, 5, { percentage: 10 }),
      ],
    },
  }).map(({ window, usedPercent }) => ({ window, usedPercent })),
  [{ window: "5h", usedPercent: 10 }],
  "only exact 5 hours and 1 week are windows, and others never take their slot",
);
assert.throws(
  () => parseZaiUsage({ code: 500, success: false, msg: "token expired" }),
  /unreadable usage response/,
  "text alone is not an auth error",
);
assert.equal(parseZaiUsage({ code: 200, data: { limits: [zaiLimit("CREDIT_LIMIT", 3, 5, { nextResetTime: null })] } })[0].resetsAt, null);
for (const bad of [
  null,
  "x",
  {},
  { code: 200 },
  { code: 200, data: {} },
  { code: 200, data: { limits: [zaiLimit("CREDIT_LIMIT", 3, 5, { percentage: "bad" })] } },
  { code: 500, msg: "boom", data: { limits: [] } },
  { code: 200, success: false, data: { limits: [] } },
])
  assert.throws(() => parseZaiUsage(bad), /unreadable usage response|rejected the sign-in/, JSON.stringify(bad));
assert.throws(() => parseZaiUsage({ code: 1001, success: false, msg: "Authorization Token Missing" }), /rejected the sign-in/);

// Visibility is instance-wide, durable and independent. A damaged file fails open to the established all-visible default.
assert.deepEqual(limitsVisibility(), { claude: true, codex: true, cursor: true, eliza: true, kimi: true, ollama: true, zai: true });
// Ollama /api/balance: both documented `included` shapes. Remaining percent becomes used percent; nothing is invented.
const legacy = parseOllamaBalance({
  included: {
    session: { remaining_percent: 70, resets_at: "2026-11-15T10:00:00Z" },
    weekly: { remaining_percent: 25.5, resets_at: "2026-11-20T00:00:00Z" },
  },
  purchased: { balance_usd: 4.5 },
});
assert.deepEqual(
  legacy.samples.map((s) => [s.window, Math.round(s.usedPercent * 10) / 10, s.resetsAt]),
  [
    ["5h", 30, Date.parse("2026-11-15T10:00:00Z")],
    ["7d", 74.5, Date.parse("2026-11-20T00:00:00Z")],
  ],
);
assert.equal(legacy.credits.purchasedUsd, 4.5);
const credits = parseOllamaBalance({
  included: { balance_usd: 15, allowance_usd: 20, period: { from: "2026-11-01T00:00:00Z", until: "2026-12-01T00:00:00Z" } },
  purchased: { balance_usd: 0 },
});
assert.deepEqual(credits.samples, [{ window: "mo", usedPercent: 25, resetsAt: Date.parse("2026-12-01T00:00:00Z") }]);
assert.deepEqual(credits.credits, { includedUsd: 15, allowanceUsd: 20, purchasedUsd: 0 });
assert.deepEqual(
  parseOllamaBalance({ included: { balance_usd: 0, allowance_usd: 0, period: {} }, purchased: {} }).samples,
  [],
  "no allowance, no percent",
);
assert.throws(() => parseOllamaBalance({ included: { session: { remaining_percent: "x" }, weekly: {} } }), /unreadable balance response/);
assert.throws(() => parseOllamaBalance(null), /unreadable balance response/);
// Required quota values are numbers: null, booleans and arrays never read as 0 (which would show a full bar).
for (const bad of [null, false, true, [], {}, ""])
  assert.throws(
    () => parseOllamaBalance({ included: { balance_usd: bad, allowance_usd: 20 } }),
    /unreadable balance response/,
    JSON.stringify(bad),
  );
assert.throws(
  () => parseOllamaBalance({ included: { session: { remaining_percent: null }, weekly: { remaining_percent: 50 } } }),
  /unreadable/,
);
assert.throws(
  () => parseOllamaBalance({ included: { session: { remaining_percent: [] }, weekly: { remaining_percent: 50 } } }),
  /unreadable/,
);

// Only a provider whose every model really talks to https://ollama.com may receive the Ollama key; its name proves nothing.
const cloud = "https://ollama.com/v1";
assert.deepEqual(
  ollamaCloudProviderIds([
    { id: "ollama", baseUrls: ["http://localhost:11434/v1"] },
    { id: "ollama-cloud", baseUrls: ["https://proxy.internal/v1"] },
    { id: "ollama-mixed", baseUrls: [cloud, "https://proxy.internal/v1"] },
    { id: "ollama-plain", baseUrls: ["http://ollama.com/v1"] },
    { id: "ollama-lookalike", baseUrls: ["https://ollama.com.evil.example/v1"] },
    { id: "ollama-nomodels", baseUrls: [] },
    { id: "ollama-garbage", baseUrls: ["not a url"] },
    { id: "my-cloud", baseUrls: [cloud, cloud] },
    { id: "ollama-cloud-real", baseUrls: ["https://ollama.com/api"] },
  ]),
  ["my-cloud", "ollama-cloud-real"],
);
assert.deepEqual(
  ollamaCloudProviderIds([{ id: "ollama", baseUrls: ["http://127.0.0.1:11434/v1"] }]),
  [],
  "a local server alone yields no connection",
);

// A successful refresh replaces what the provider reported before: a legacy 5h/7d reading never survives a move to the monthly plan.
let balance = null;
const balanceServer = createServer((req, res) => {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify(balance));
});
await new Promise((ok) => balanceServer.listen(0, "127.0.0.1", ok));
process.env.PI_PROJECTS_OLLAMA_BALANCE_URL = `http://127.0.0.1:${balanceServer.address().port}/api/balance`;
setOllamaKeyResolver(async () => "fake-key");
resetLimitsForTest();
const ollamaAt = async (now) => find(await limitsSnapshot(now, true), "ollama");
const windowsOf = (item) => item.samples.map((sample) => `${sample.window}:${Math.round(sample.usedPercent)}`);
balance = { included: { session: { remaining_percent: 10 }, weekly: { remaining_percent: 5 } }, purchased: { balance_usd: 1 } };
assert.deepEqual(windowsOf(await ollamaAt(500_000)), ["5h:90", "7d:95"]);
balance = { included: { balance_usd: 15, allowance_usd: 20, period: { until: "2026-12-01T00:00:00Z" } }, purchased: {} };
let ollamaNow = await ollamaAt(500_000 + MANUAL_COOLDOWN_MS + 1);
assert.deepEqual(windowsOf(ollamaNow), ["mo:25"], "legacy windows are gone");
balance = { included: { balance_usd: 0, allowance_usd: 0 }, purchased: { balance_usd: 2 } };
ollamaNow = await ollamaAt(500_000 + 2 * (MANUAL_COOLDOWN_MS + 1));
assert.deepEqual(windowsOf(ollamaNow), [], "a plan with no allowance keeps no stale percent");
assert.equal(ollamaNow.status, "ok");
assert.equal(ollamaNow.credits.purchasedUsd, 2);
balance = { included: { balance_usd: null, allowance_usd: 20 } };
ollamaNow = await ollamaAt(500_000 + 3 * (MANUAL_COOLDOWN_MS + 1));
assert.match(ollamaNow.reason, /unreadable balance response/);
assert.equal(ollamaNow.credits.purchasedUsd, 2, "an unreadable reply keeps the last good reading and says so");
setOllamaKeyResolver(null);
balanceServer.close();
resetLimitsForTest();
setLimitVisibility("claude", false);
setLimitVisibility("kimi", false);
assert.deepEqual(limitsVisibility(), { claude: false, codex: true, cursor: true, eliza: true, kimi: false, ollama: true, zai: true });
setLimitVisibility("claude", true);
assert.equal(limitsVisibility().claude, true);
writeFileSync(join(dir, "projects", "limits-visibility.json"), "not json");
assert.deepEqual(limitsVisibility(), { claude: true, codex: true, cursor: true, eliza: true, kimi: true, ollama: true, zai: true });

// Eliza: sum actual monthly cost across usage buckets. The account and UTC calendar-month bounds come from the response and documented reset rule.
const october = Date.parse("2026-10-26T18:00:00Z");
const elizaBody = {
  account: "owner",
  pool: "",
  usage: {
    all: { stats: { monthly: { requests: 58, cost: 5.25 } } },
    "chain:top_opensource": { stats: { monthly: { requests: 10, cost: 0.095 } } },
  },
};
assert.deepEqual(parseElizaUsage(elizaBody, october), {
  amountUsd: 5.345,
  periodStartAt: Date.parse("2026-10-01T00:00:00Z"),
  periodEndAt: Date.parse("2026-11-01T00:00:00Z"),
  account: "owner",
  pool: null,
});
// EffectiveUsage caps the chain bucket at 300 and moves its 200 overflow into all. The
// dedicated claude bucket is separate. 220 + 300 + 50 therefore counts the 500 chain spend once.
const bucket = (cost) => ({ stats: { monthly: { requests: 1, cost } } });
const overlapping = parseElizaUsage(
  {
    ...elizaBody,
    usage: {
      all: { ...bucket(220), by_family: { gpt: { monthly: { requests: 1, cost: 20 } } } },
      "chain:kimi_zai": { ...bucket(300), by_family: { kimi: { monthly: { requests: 1, cost: 500 } } } },
      claude: bucket(50),
    },
  },
  october,
);
assert.equal(overlapping.amountUsd, 570, "chain overflow and dedicated buckets are not double counted");
assert.throws(
  () => parseElizaUsage(elizaBody, Date.parse("2026-10-31T23:59:59Z"), Date.parse("2026-11-01T00:00:01Z")),
  /crossed the UTC month boundary/,
  "a response crossing the boundary is discarded rather than assigned to the new month",
);
assert.throws(
  () => parseElizaUsage({ ...elizaBody, usage: {} }, Date.parse("2026-10-31T23:59:59Z"), Date.parse("2026-11-01T00:00:01Z")),
  /crossed the UTC month boundary/,
  "an empty boundary-crossing response also retries instead of clearing the cache",
);
const beforeBoundary = parseElizaUsage(elizaBody, Date.parse("2026-10-31T23:59:59Z"), Date.parse("2026-10-31T23:59:59.500Z"));
assert.equal(beforeBoundary.periodStartAt, Date.parse("2026-10-01T00:00:00Z"));
assert.equal(beforeBoundary.periodEndAt, Date.parse("2026-11-01T00:00:00Z"));
assert.equal(parseElizaUsage({ ...elizaBody, usage: {} }, october), null, "an empty usage object is no data, not a fabricated zero");
for (const bad of [
  { ...elizaBody, account: "" },
  { ...elizaBody, pool: null },
  { ...elizaBody, usage: { all: { stats: { monthly: { cost: -1 } } } } },
  { ...elizaBody, usage: { all: { stats: { monthly: {} } } } },
  { ...elizaBody, usage: { all: { stats: { monthly: { cost: null } } } } },
])
  assert.throws(() => parseElizaUsage(bad, october), /unreadable usage response/);

// Anthropic unified headers: utilization is a 0..1 fraction, reset is epoch seconds.
observeLimitHeaders(
  "anthropic",
  {
    "anthropic-ratelimit-unified-5h-utilization": "0.11",
    "anthropic-ratelimit-unified-5h-reset": "1792750800",
    "anthropic-ratelimit-unified-7d-utilization": "0.36",
    "anthropic-ratelimit-unified-7d-reset": "1792774800",
    "anthropic-ratelimit-unified-status": "allowed",
  },
  1_000,
);
let claude = find(await limitsSnapshot(1_000), "claude");
assert.deepEqual(
  claude.samples.map(({ window, usedPercent, resetsAt, observedAt, source }) => ({ window, usedPercent, resetsAt, observedAt, source })),
  [
    { window: "5h", usedPercent: 11, resetsAt: 1792750800000, observedAt: 1_000, source: "headers" },
    { window: "7d", usedPercent: 36, resetsAt: 1792774800000, observedAt: 1_000, source: "headers" },
  ],
);

// Codex: primary/secondary are classified by window length, so a weekly-only plan is never shown as 5h; an empty secondary is ignored.
resetLimitsForTest();
observeLimitHeaders(
  "openai-codex",
  {
    "X-Codex-Primary-Used-Percent": "3",
    "x-codex-primary-window-minutes": "10080",
    "x-codex-primary-reset-at": "1793294761",
    "x-codex-secondary-used-percent": "0",
    "x-codex-secondary-window-minutes": "0",
    "x-codex-secondary-reset-at": "",
  },
  2_000,
);
const codex = find(await limitsSnapshot(2_000), "codex");
assert.deepEqual(
  codex.samples.map(({ window, usedPercent, resetsAt }) => ({ window, usedPercent, resetsAt })),
  [{ window: "7d", usedPercent: 3, resetsAt: 1793294761000 }],
);
assert.equal(windowForSeconds(300 * 60), "5h");
assert.equal(windowForSeconds(604800), "7d");
assert.equal(windowForSeconds(86400), null);
assert.equal(windowForSeconds(0), null);

// Garbage and other providers never create numbers.
resetLimitsForTest();
observeLimitHeaders("anthropic", { "anthropic-ratelimit-unified-5h-utilization": "abc" });
observeLimitHeaders("openai", { "x-codex-primary-used-percent": "5", "x-codex-primary-window-minutes": "300" });
observeLimitHeaders("anthropic", { "anthropic-ratelimit-unified-7d-utilization": "", "anthropic-ratelimit-unified-7d-reset": "1" });
const none = await limitsSnapshot(3_000, true);
assert.equal(find(none, "claude").samples.length, 0);
assert.equal(find(none, "claude").status, "no-data");
assert.equal(find(none, "cursor").status, "unavailable");
assert.equal(find(none, "cursor").samples.length, 0);

// Cursor: signed out is unavailable (and offers Connect); a stored sign-in gives the monthly window from the usage summary.
assert.equal(find(none, "cursor").connect.state, "idle");
resetLimitsForTest();
const jwt = `x.${Buffer.from(JSON.stringify({ sub: "auth0|user_1", exp: Math.floor(Date.now() / 1000) + 3600 })).toString("base64url")}.y`;
writeFileSync(
  join(agent, "auth.json"),
  JSON.stringify({ cursor: { type: "oauth", access: jwt, refresh: "r", expires: Date.now() + 3600_000 } }),
);
// M1: a read never contacts Cursor, even with a sign-in on disk; only the refresh does.
assert.equal(find(await limitsSnapshot(5_000), "cursor").samples.length, 0);
assert.equal(seen.length, 0, "a plain read sends nothing");
const cursor = find(await limitsSnapshot(5_000, true), "cursor");
assert.deepEqual(
  cursor.samples.map(({ window, usedPercent, resetsAt }) => ({ window, usedPercent, resetsAt })),
  [{ window: "mo", usedPercent: 75.5, resetsAt: Date.parse("2026-11-01T00:00:00.000Z") }],
);
assert.equal(seen.length, 1);
assert.equal(seen[0].url, "/api/usage-summary");
assert.ok(seen[0].cookie.startsWith("WorkosCursorSessionToken=auth0%7Cuser_1%3A%3A"));
assert.ok(!JSON.stringify(cursor).includes(jwt), "the token never reaches the snapshot");
// An expired sign-in is not sent anywhere.
resetLimitsForTest();
writeFileSync(
  join(agent, "auth.json"),
  JSON.stringify({ cursor: { access: `x.${Buffer.from(JSON.stringify({ sub: "s", exp: 1 })).toString("base64url")}.y` } }),
);
assert.equal(find(await limitsSnapshot(6_000, true), "cursor").status, "unavailable");
assert.equal(seen.length, 1);
fake.close();

// M1/M7: reads are cache-only. Nothing is fetched by a read however much time passes, and an unread provider has no numbers.
resetLimitsForTest();
writeFileSync(join(dir, "fixture.json"), JSON.stringify({ claude: [{ window: "5h", usedPercent: 50, resetsAt: null }] }));
process.env.PI_PROJECTS_LIMITS_FIXTURE = join(dir, "fixture.json");
const unread = find(await limitsSnapshot(10_000), "claude");
assert.deepEqual([unread.samples.length, unread.status, unread.lastAttemptAt], [0, "no-data", null], "a read before any refresh is empty");
const first = await limitsSnapshot(10_000, true);
assert.equal(find(first, "claude").samples[0].source, "endpoint");
writeFileSync(join(dir, "fixture.json"), JSON.stringify({ claude: [{ window: "5h", usedPercent: 80, resetsAt: null }] }));
assert.equal(MANUAL_COOLDOWN_MS, 15_000);
for (const at of [71_000, 311_000, 3_600_000, 86_400_000])
  assert.equal(find(await limitsSnapshot(at), "claude").samples[0].usedPercent, 50, `no poll from a read at ${at} ms`);
assert.equal(find(await limitsSnapshot(86_400_000, true), "claude").samples[0].usedPercent, 80, "the refresh fetches");
// A fresh passive sample still shows without any fetch.
observeLimitHeaders("anthropic", { "anthropic-ratelimit-unified-5h-utilization": "0.9" }, Date.now());
assert.equal(find(await limitsSnapshot(Date.now() + 1000), "claude").samples[0].usedPercent, 90);

// M4/M6 Manual refresh: fetches whenever pressed, once per click, rate-limited per provider; failure keeps the last numbers.
resetLimitsForTest();
let mode = "ok",
  hits = 0;
const flaky = createServer((req, res) => {
  hits++;
  if (mode === "fail") {
    res.writeHead(500);
    res.end("boom");
    return;
  }
  res.writeHead(200, { "content-type": "application/json" });
  res.end(
    JSON.stringify({ billingCycleEnd: "2026-11-01T00:00:00.000Z", individualUsage: { plan: { enabled: true, totalPercentUsed: 10 } } }),
  );
});
await new Promise((ok) => flaky.listen(0, "127.0.0.1", ok));
process.env.PI_PROJECTS_CURSOR_DASHBOARD = `http://127.0.0.1:${flaky.address().port}`;
writeFileSync(
  join(agent, "auth.json"),
  JSON.stringify({ cursor: { type: "oauth", access: jwt, refresh: "r", expires: Date.now() + 3600_000 } }),
);
const T = 1_000_000_000;
assert.equal(find(await limitsSnapshot(T, true), "cursor").samples[0].usedPercent, 10);
assert.equal(hits, 1);
await limitsSnapshot(T + 3_600_000);
assert.equal(hits, 1, "a read an hour later does not poll");
mode = "fail";
let refreshed = find(await limitsSnapshot(T + 60_000, true), "cursor");
assert.equal(hits, 2, "manual refresh fetches a minute later");
assert.equal(refreshed.samples[0].usedPercent, 10, "failure keeps the last numbers");
assert.ok(refreshed.reason, "failure reason is reported");
await limitsSnapshot(T + 61_000, true);
assert.equal(hits, 2, "second click inside the 15 s cooldown is ignored");
await limitsSnapshot(T + 3_600_000);
assert.equal(hits, 2, "M3 a failure never schedules a retry of its own");
mode = "ok";
refreshed = find(await limitsSnapshot(T + 60_000 + MANUAL_COOLDOWN_MS + 1, true), "cursor");
assert.equal(hits, 3, "manual refresh after a failure fetches once the cooldown passed");
// Two clicks while one request is in flight share it.
await Promise.all([limitsSnapshot(T + 120_000, true), limitsSnapshot(T + 120_000, true)]);
assert.equal(hits, 4, "concurrent refreshes share one request");
assert.equal(refreshed.reason, null);
assert.equal(refreshed.samples[0].usedPercent, 10);
flaky.close();
console.log("usage-limits unit checks passed");
