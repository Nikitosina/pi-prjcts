import assert from "node:assert/strict";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

// Approve button on a mergeable Job's Ready message and the per-Job progress message, against a local fake Bot API.
const root = mkdtempSync(join(tmpdir(), "telegram-jobs-"));
process.env.PI_PROJECTS_HOME = root;
process.env.PI_PROJECTS_TELEGRAM_POLL_S = "1";
process.env.PI_PROJECTS_TELEGRAM_BACKOFF_MS = "50";
const { startTelegram } = await import("../src/telegram.ts");
const OWNER = 42;
let calls = [],
  updates = [],
  nextId = 100,
  editFault = null,
  gate = null,
  commandFaults = ["502", "429", "network"],
  topicsFlag = false,
  nextThread = 900,
  richMode = "off",
  richFault = null;
const server = createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const method = req.url.split("/").at(-1),
    input = JSON.parse(Buffer.concat(chunks).toString() || "{}");
  const reply = (value, status = 200) => (res.writeHead(status, { "content-type": "application/json" }), res.end(JSON.stringify(value)));
  if (method === "getUpdates") {
    await sleep(30);
    const batch = updates.splice(0);
    return reply({ ok: true, result: batch });
  }
  const isRich = method === "sendRichMessage" || (method === "editMessageText" && input.rich_message);
  // Rich messages are off until a case turns them on: Telegram answers an unknown method with 404 and an edit without text with 400.
  if (isRich && richMode === "off")
    return method === "sendRichMessage"
      ? reply({ ok: false, error_code: 404, description: "Not Found: method not found" }, 404)
      : reply({ ok: false, error_code: 400, description: "Bad Request: message text is empty" }, 400);
  const entry = { method, input };
  calls.push(entry);
  if (isRich && richFault) {
    const { code, description, raw } = richFault;
    richFault = null;
    if (raw !== undefined) return (res.writeHead(code), res.end(raw));
    return reply({ ok: false, error_code: code, description }, code);
  }
  if (method === "setMyCommands" && commandFaults.length) {
    const fault = commandFaults.shift();
    if (fault === "network") return req.socket.destroy();
    return reply(
      fault === "429"
        ? { ok: false, error_code: 429, description: "Too Many Requests: retry after 1", parameters: { retry_after: 0 } }
        : { ok: false, error_code: 502, description: "Bad Gateway" },
      Number(fault),
    );
  }
  if (gate?.method === method) {
    const { run } = gate;
    gate = null;
    await run();
  }
  if (method === "editMessageText" && editFault === "network") {
    editFault = null;
    return req.socket.destroy();
  }
  if (method === "editMessageText" && editFault) {
    const description = editFault;
    editFault = null;
    return reply({ ok: false, error_code: 400, description }, 400);
  }
  if (method === "getMe") return reply({ ok: true, result: { id: 1, username: "b", has_topics_enabled: topicsFlag } });
  if (method === "createForumTopic") return reply({ ok: true, result: { message_thread_id: ++nextThread } });
  const sends = method === "sendMessage" || method === "sendRichMessage";
  entry.id = sends ? ++nextId : undefined;
  reply({ ok: true, result: sends ? { message_id: entry.id } : true });
});
await new Promise((done) => server.listen(0, "127.0.0.1", done));
process.env.PI_PROJECTS_TELEGRAM_API = `http://127.0.0.1:${server.address().port}`;
writeFileSync(
  join(root, "telegram.json"),
  JSON.stringify({
    version: 1,
    token: "1:fake-token-for-tests-only",
    bot: { id: 1, username: "b" },
    owner: { chatId: OWNER, name: "Owner" },
    pairing: null,
    offset: 0,
    sentSeq: 0,
    route: null,
    keys: {},
    messages: {},
    lastError: null,
    lastPollAt: null,
  }),
);
let notices = [],
  approvals = [],
  approveResult = async () => ({ kind: "accepted", head: "a".repeat(40) });
let dispatch = async () => ({}),
  chatList = [];
const bridge = startTelegram({
  dispatch: (input) => dispatch(input),
  chats: async () => chatList,
  notifier: { seq: () => notices.length, feed: (after) => ({ items: notices.filter((n) => n.seq > after) }) },
  approve: (projectId, jobId) => (approvals.push([projectId, jobId]), approveResult()),
  report: () => {},
});
const notice = (seq, extra) => ({
  seq,
  at: 0,
  projectId: "p",
  project: "P",
  chatId: "main",
  chat: "Main",
  kind: "result",
  title: "Finished",
  text: "Ready",
  ...extra,
});
const until = async (check) => {
  for (let i = 0; i < 100; i++) {
    const value = check();
    if (value) return value;
    await sleep(50);
  }
  throw new Error("timed out");
};
const texts = () => calls.filter((c) => c.method === "sendMessage").map((c) => c.input.text);
try {
  // Slash command suggestions: registered for private chats only, retried after Bot API failures, then left alone (idempotent).
  const registered = () => calls.filter((c) => c.method === "setMyCommands");
  await until(() => registered().length >= 4);
  await sleep(400);
  assert.equal(registered().length, 4, "three failures are retried, then exactly one success and no repeat");
  const { commands, scope } = registered().at(-1).input;
  assert.deepEqual(scope, { type: "all_private_chats" });
  assert.deepEqual(
    commands.map((c) => c.command),
    ["projects", "project", "chats", "chat", "status", "models", "model"],
  );
  for (const c of commands) assert.ok(c.description.length >= 1 && c.description.length <= 256, c.command);
  assert.ok(!calls.some((c) => c.method === "sendMessage"), "registering commands never messages anyone");
  calls = [];

  // Not mergeable: plain Ready message. Mergeable: Approve button.
  notices = [notice(1, { jobId: "j1", mergeable: false })];
  await bridge.flush();
  assert.equal(calls.at(-1).input.reply_markup, undefined);
  notices.push(notice(2, { jobId: "j1", mergeable: true }));
  await bridge.flush();
  const button = calls.at(-1).input.reply_markup.inline_keyboard[0][0];
  assert.equal(button.text, "Approve");

  // Tapping it approves once, acknowledges, clears the button and reports the outcome.
  updates.push({
    update_id: 1,
    callback_query: {
      id: "c1",
      from: { id: OWNER },
      message: { message_id: 5, chat: { id: OWNER, type: "private" } },
      data: button.callback_data,
    },
  });
  await until(() => texts().some((t) => t.startsWith("Merged")));
  assert.deepEqual(approvals, [["p", "j1"]]);
  assert.ok(texts().includes("Approving…"));
  assert.ok(calls.some((c) => c.method === "editMessageReplyMarkup"));

  // A failed approval says why and offers the button again.
  approveResult = async () => {
    throw new Error("PR has conflicts");
  };
  updates.push({
    update_id: 2,
    callback_query: {
      id: "c2",
      from: { id: OWNER },
      message: { message_id: 5, chat: { id: OWNER, type: "private" } },
      data: button.callback_data,
    },
  });
  const failed = await until(() => calls.filter((c) => c.method === "sendMessage").find((c) => c.input.text.startsWith("Approve failed")));
  assert.match(failed.input.text, /conflicts/);
  assert.equal(failed.input.reply_markup.inline_keyboard[0][0].text, "Approve");

  // Progress: one message per Job, edited in place, no edit for identical text, replaced when the owner deleted it.
  calls = [];
  const plan = (statuses) => ({
    projectId: "p",
    chatId: "main",
    jobId: "j1",
    title: "Add login",
    steps: statuses.map((status, i) => ({ title: `Step ${i + 1}`, status, estimateMin: 10 })),
  });
  await bridge.progress(plan(["doing", "todo"]));
  await bridge.progress(plan(["doing", "todo"]));
  await Promise.all([bridge.progress(plan(["done", "doing"])), bridge.progress(plan(["done", "done"]))]);
  assert.deepEqual(
    calls.map((c) => c.method),
    ["sendMessage", "editMessageText", "editMessageText"],
  );
  const first = calls[0].input.text;
  assert.match(first, /Add login/);
  assert.match(calls[2].input.text, /2\/2 done/);
  assert.equal(calls[1].input.message_id, calls[2].input.message_id);
  editFault = "Bad Request: message to edit not found";
  await bridge.progress(plan(["done", "todo"]));
  assert.deepEqual(
    calls.slice(3).map((c) => c.method),
    ["editMessageText", "sendMessage"],
  );
  editFault = "Bad Request: message is not modified";
  await bridge.progress(plan(["done", "doing"]));
  assert.equal(calls.filter((c) => c.method === "sendMessage").length, 2);
  // 46: a network failure never rejects progress (the host calls it fire-and-forget); the next update edits again.
  editFault = "network";
  await bridge.progress(plan(["done", "done", "todo"]));
  await bridge.progress(plan(["done", "done", "doing"]));
  assert.deepEqual(
    calls.slice(-2).map((c) => c.method),
    ["editMessageText", "editMessageText"],
  );
  assert.equal((await bridge.snapshot()).deliveryErrors.at(-1)?.method, "editMessageText");
  // A replaced owner never gets an edit of the old account's progress message, and a send in flight for the old owner is not attributed to the new one.
  let pairingUpdate = 10;
  const repair = async (chatId, name) => {
    bridge.unpair();
    const { code } = (await bridge.pair()).pairing;
    updates.push({
      update_id: ++pairingUpdate,
      message: {
        message_id: pairingUpdate,
        chat: { id: chatId, type: "private", first_name: name },
        from: { id: chatId },
        text: `/start ${code}`,
      },
    });
    await until(() => JSON.parse(readFileSync(join(root, "telegram.json"))).owner?.chatId === chatId);
    await until(() => calls.some((c) => c.input.chat_id === chatId && String(c.input.text).startsWith("Paired")));
  };
  const progressFor = (jobId, title) => ({
    projectId: "p",
    chatId: "main",
    jobId,
    title,
    steps: [{ title: "Step", status: "doing", estimateMin: 5 }],
  });
  calls = [];
  const idBeforePairing = nextId;
  await repair(77, "Second");
  const routedAfterPairing = JSON.parse(readFileSync(join(root, "telegram.json"))).messages;
  assert(
    Object.keys(routedAfterPairing).every((id) => Number(id) > idBeforePairing),
    "old account routes are dropped on a new pairing",
  );
  calls = [];
  await bridge.progress(plan(["done", "done", "todo", "todo"]));
  assert.deepEqual(
    calls.map((c) => [c.method, c.input.chat_id]),
    [["sendMessage", 77]],
    "the old account's message id is never edited in the new chat",
  );
  const progressed = JSON.parse(readFileSync(join(root, "telegram.json")));
  assert.equal(progressed.progress.j1.chatId, 77);
  gate = { method: "sendMessage", run: () => repair(88, "Third") };
  calls = [];
  await bridge.progress(progressFor("j2", "Stale job"));
  const afterStale = JSON.parse(readFileSync(join(root, "telegram.json")));
  assert.equal(afterStale.owner.chatId, 88);
  assert.equal(afterStale.progress.j2, undefined, "a completion for the old owner records no progress for the new one");
  const staleId = calls.find((c) => c.method === "sendMessage" && c.input.text.includes("Stale job"));
  assert.equal(staleId.input.chat_id, 77);
  assert.equal(afterStale.messages[String(staleId.id)], undefined, "its message id is not routed for the new account");
  // 69: the owner changes while an edit is in flight and the answer is "not found": the replacement is not sent to the former owner.
  await bridge.progress(progressFor("j3", "Edited job"));
  gate = { method: "editMessageText", run: () => repair(OWNER, "Owner") };
  editFault = "Bad Request: message to edit not found";
  calls = [];
  await bridge.progress({ ...progressFor("j3", "Edited job"), title: "Edited job again" });
  assert.equal(
    calls.filter((c) => c.method === "sendMessage" && c.input.chat_id === 88 && String(c.input.text).includes("Edited job again")).length,
    0,
    "no replacement progress message reaches the former owner",
  );
  await repair(OWNER, "Owner");
  calls = [];
  // Mixed-origin batches keep a Telegram reply even when an event is the last input sharing its answer.
  const { saveProject } = await import("../src/state.ts");
  const { startNotifier } = await import("../src/notify.ts");
  const projectId = randomUUID(),
    requestId = randomUUID();
  saveProject({
    version: 1,
    id: projectId,
    name: "Notify",
    cwd: root,
    objective: "test",
    runtime: "durable",
    createdAt: new Date(Date.now() + 60000).toISOString(),
    model: "fake/fake",
    models: {},
    phase: "ready",
    problem: null,
  });
  let active = true;
  const submission = (id, requestId, answerId, text) => ({ id, requestId, answerId, text, status: "done", reason: null });
  const submissions = [
    { ...submission(1, requestId, 10, "Explicit reply"), origin: "telegram" },
    submission(2, "event:follow:latest", 10, "Explicit reply"),
    submission(3, "report:intermediate", 11, "Unsolicited update"),
    submission(4, randomUUID(), 12, "UI reply"),
  ];
  const errors = [];
  const owner = {
    chats: async () => [{ id: "main", title: "Main", conversationId: 1 }],
    prNotices: async () => [],
    activity: async () => ({
      jobs: [
        { id: "ready", chat: 1, status: "ready", pr: "https://example.invalid/pr/1", candidate: "a".repeat(40), endedAt: 1 },
        ...(active
          ? [
              { id: "busy", chat: 1, status: "running", plan: [] },
              {
                id: "planned",
                chat: 1,
                title: "Planned",
                status: "running",
                plan: [{ title: "Step", status: "doing", estimateMin: 5 }],
                eta: { etaMin: 5 },
              },
            ]
          : []),
      ],
      workingChats: active ? [1] : [],
    }),
    chatSubmissions: async (_, after) => submissions.filter((item) => item.id > after),
  };
  const progress = [];
  const openNotifier = () =>
    startNotifier({
      owner: () => Promise.resolve(owner),
      tickMs: 25,
      onNotice() {},
      progress: (view) => progress.push(view),
      report: (e) => errors.push(e),
    });
  let notifier = openNotifier();
  try {
    await until(() => notifier.feed(0).items.length === 1);
    assert.deepEqual(
      notifier.feed(0).items.map((item) => [item.text, item.jobId]),
      [["Explicit reply", undefined]],
    );
    assert.deepEqual(
      progress.map((view) => [view.jobId, view.title, view.etaMin, view.steps]),
      [["planned", "Planned", 5, [{ title: "Step", status: "doing", estimateMin: 5 }]]],
      "a running Job's plan is announced once, unchanged",
    );
    active = false;
    submissions.push(submission(5, "report:final", 13, "Task finished"));
    await until(() => notifier.feed(0).items.length === 2);
    assert.equal(notifier.feed(0).items[1].jobId, "ready");
    await notifier.close();
    notifier = openNotifier();
    await sleep(100);
    assert.equal(notifier.feed(0).items.length, 2, "reopening retains the notice cursor");
    const idleRequest = randomUUID();
    submissions.push({ ...submission(6, idleRequest, 14, "Another explicit reply"), origin: "telegram" });
    await until(() => notifier.feed(0).items.length === 3);
    assert.equal(notifier.feed(0).items[2].jobId, undefined, "idle direct reply does not borrow an old Ready approval");
    assert.deepEqual(errors, []);
  } finally {
    await notifier.close();
  }

  // /status: the route (or its absence) plus one owner-requested limits refresh through dispatch.
  const now = Date.now(),
    dispatched = [],
    provider = (id, label, extra) => ({
      provider: id,
      label,
      samples: [],
      status: "no-data",
      reason: null,
      lastAttemptAt: null,
      nextAttemptAt: null,
      ...extra,
    });
  let snapshot = {
    providers: [
      provider("claude", "Claude", {
        status: "ok",
        samples: [
          {
            provider: "claude",
            window: "5h",
            usedPercent: 41.6,
            resetsAt: now + (2 * 60 + 10) * 60_000,
            observedAt: now,
            source: "endpoint",
          },
          { provider: "claude", window: "7d", usedPercent: 12, resetsAt: null, observedAt: now, source: "endpoint" },
        ],
      }),
      provider("codex", "Codex", {
        status: "ok",
        samples: [{ provider: "codex", window: "7d", usedPercent: 88, resetsAt: null, observedAt: now - 45 * 60_000, source: "endpoint" }],
        reason: "Codex rate limited the usage request",
        nextAttemptAt: now + 3 * 60_000,
      }),
      provider("cursor", "Cursor", { reason: "x".repeat(6000) }),
      provider("eliza", "Eliza", {
        status: "ok",
        usage: { amountUsd: 12.3, periodStartAt: now - 86400e3, periodEndAt: now + 86400e3, account: "a", pool: null, observedAt: now },
      }),
      provider("kimi", "Kimi", { status: "unavailable", reason: "Kimi rejected the sign-in (HTTP 401)" }),
    ],
    visibility: { claude: true, codex: true, cursor: true, eliza: true, kimi: false },
    observedAt: now,
  };
  dispatch = async (input) => {
    dispatched.push(input.action);
    if (input.action === "limits-refresh" || input.action === "limits-snapshot") return snapshot;
    return {};
  };
  let updateId = 100;
  const status = async () => {
    const before = calls.length;
    updates.push({ update_id: ++updateId, message: { message_id: updateId, chat: { id: OWNER, type: "private" }, text: "/status" } });
    const sent = await until(() => calls.slice(before).find((c) => c.method === "sendMessage"));
    return sent.input;
  };
  calls = [];
  let reply = await status();
  assert.deepEqual(dispatched, ["limits-refresh"], "one explicit refresh per /status");
  assert.equal(reply.parse_mode, undefined);
  assert.ok(reply.text.length <= 4096);
  assert.match(reply.text, /No project picked: \/projects\./);
  assert.match(reply.text, /Claude: 5h 42% · resets in 2h 1\dm; 7d 12%/);
  assert.match(reply.text, /Codex: 7d 88% \(45m old\) · Codex rate limited the usage request · retry in 3m/);
  assert.match(reply.text, /Cursor: no data · x+…/);
  assert.match(reply.text, /Eliza: \$12\.30 this period · resets in 1d/);
  assert.doesNotMatch(reply.text, /Kimi/);
  assert.doesNotMatch(reply.text, /Cursor[^\n]*\d%|Cursor[^\n]*\$/);

  // With a route: the route line stays first. Hidden-everything and a failed refresh still answer.
  chatList = [{ id: "main", title: "Main" }];
  updates.push({ update_id: ++updateId, message: { message_id: updateId, chat: { id: OWNER, type: "private" }, text: "/project Notify" } });
  await until(() => texts().some((t) => t.startsWith("Now talking to Notify")));
  snapshot = { ...snapshot, visibility: { claude: false, codex: false, cursor: false, eliza: false, kimi: false } };
  reply = await status();
  assert.match(reply.text, /^Text goes to Notify · Main\./);
  assert.match(reply.text, /hidden/i);
  dispatched.length = 0;
  dispatch = async (input) => {
    dispatched.push(input.action);
    if (input.action === "limits-refresh") throw new Error("host busy");
    return { ...snapshot, visibility: { ...snapshot.visibility, kimi: true } };
  };
  reply = await status();
  assert.deepEqual(dispatched, ["limits-refresh", "limits-snapshot"]);
  assert.match(reply.text, /Refresh failed: host busy/);
  assert.match(reply.text, /Kimi: unavailable · Kimi rejected the sign-in/);
  dispatch = async () => {
    throw new Error("host down");
  };
  reply = await status();
  assert.match(reply.text, /^Text goes to Notify · Main\./);
  assert.match(reply.text, /Limits unavailable: host down/);
  // 62: with topics on, a Job's progress message and the reply to a button pressed in a topic stay in that chat's topic.
  topicsFlag = true;
  await bridge.setToken("1:fake-token-for-tests-only");
  assert.equal((await bridge.snapshot()).topics, true);
  calls = [];
  await bridge.progress(progressFor("j9", "Topic job"));
  assert.deepEqual(
    calls.map((c) => c.method),
    ["createForumTopic", "sendMessage"],
  );
  assert.equal(calls[0].input.name, "p · Main");
  assert.equal(calls[1].input.message_thread_id, nextThread);
  const progressThread = nextThread;
  // j1's progress message was sent to the general thread before topics were on; the next update replaces it in the topic.
  calls = [];
  await bridge.progress(plan(["todo", "todo", "todo", "todo", "todo"]));
  assert.deepEqual(
    calls.map((c) => [c.method, c.input.message_thread_id]),
    [["sendMessage", progressThread]],
  );
  notices.push(notice(3, { jobId: "j2", mergeable: true }));
  await bridge.flush();
  const topicNotice = calls.at(-1);
  assert.equal(topicNotice.input.message_thread_id, progressThread, "the notice shares its chat's topic with the progress message");
  assert.equal(calls.filter((c) => c.method === "createForumTopic").length, 0, "the topic is reused");
  calls = [];
  // The aborted poll of setToken may still be answered by the fake server; let it drain so it does not swallow the update.
  await sleep(200);
  updates.push({
    update_id: ++updateId,
    callback_query: {
      id: "c9",
      from: { id: OWNER },
      message: { message_id: topicNotice.id, message_thread_id: progressThread, chat: { id: OWNER, type: "private" } },
      data: topicNotice.input.reply_markup.inline_keyboard[0][0].callback_data,
    },
  });
  const pressed = await until(() => calls.find((c) => c.method === "sendMessage"));
  assert.equal(pressed.input.message_thread_id, progressThread, "the reply to a press stays in the topic");
  // Rich messages (telegram-failures.md 90-99): text goes out as rich Markdown, with the same topic, buttons and reply routing.
  const { richMarkdown, splitRich, blocksOf } = await import("../src/telegram-rich.ts");
  assert.equal(richMarkdown("costs $5 and $10, $HOME"), "costs \\$5 and \\$10, \\$HOME");
  assert.equal(
    richMarkdown("a == b, x || y, <u>raw</u> and </b> and <!-- c -->"),
    "a =\\= b, x |\\| y, \\<u>raw\\</u> and \\</b> and \\<!-- c -->",
  );
  assert.equal(richMarkdown("keep \\$5 and `$x == y || z` and 1 < 2"), "keep \\$5 and `$x == y || z` and 1 < 2");
  assert.equal(richMarkdown("| a || b |\n|---|---|---|\n| $1 | | == |"), "| a || b |\n|---|---|---|\n| \\$1 | | =\\= |");
  assert.equal(richMarkdown("```math\n$x$ == 1\n```"), "```text\n$x$ == 1\n```");
  assert.equal(richMarkdown("one\ntwo\n\n- a\n- b\n\n# H\nlast"), "one  \ntwo\n\n- a\n- b\n\n# H\nlast");
  const pipes = "```sh\necho a || b | grep $X ==\n| not | a table |\n```";
  assert.equal(richMarkdown(`before\n${pipes}\nafter`), `before\n${pipes}\nafter`);
  assert.equal(richMarkdown("||private||"), "|\\|private|\\|", "a lone pipe line is prose, not a table row");
  const tilde = "~~~sh\n~~~suffix\necho $HOME\n~~~";
  assert.equal(richMarkdown(tilde), tilde, "a longer line starting with the fence is code, not its end");
  const hugeHead = `|${"x".repeat(40000)}|\n|---|\n|1|`;
  for (const text of [hugeHead, `|${"x".repeat(40000)}|\n|---|`, "$".repeat(20000), "==".repeat(20000)]) {
    const cut = splitRich(text, { head: 100, foot: 100 });
    assert.ok(
      cut.length >= 2 &&
        cut.length <= 4 &&
        cut.every((part) => part.markdown.length <= 32768) &&
        cut[0].markdown.length <= 32768 - 100 &&
        cut.at(-1).markdown.length <= 32768 - 100,
      `bounded split: ${cut.length}`,
    );
    assert.equal(
      cut
        .map((part) => part.source)
        .join("")
        .replaceAll("\n", ""),
      text.replaceAll("\n", ""),
      "nothing is lost",
    );
  }
  const odd = [
    `~~~\n\n${"a".repeat(32768)}\n~~~`,
    `${"a".repeat(32745)}\uE0000\uE001${"y".repeat(100)}`,
    `~~~${"a".repeat(32768)}\n~~~`,
    `~~~${"a".repeat(32768)}\nx\n~~~`,
    `${"a".repeat(32765)}😀xx`,
  ];
  for (const text of odd) {
    const cut = splitRich(text);
    assert.ok(cut.length >= 1 && cut.every((part) => part.markdown.length <= 32768), "odd input fits");
    assert.ok(
      cut.every((part) => !/[\uD800-\uDBFF]$|^[\uDC00-\uDFFF]/.test(part.source)),
      "no half emoji",
    );
    assert.equal(
      cut
        .map((part) => part.source)
        .join("")
        .replace(/[\n~]/g, ""),
      text.replace(/[\n~]/g, ""),
      "odd input loses nothing",
    );
  }
  // telegram-failures.md 109: escaping growth never cuts a block that fits whole.
  const grownFence = `\`\`\`\n${"x".repeat(25000)}\n\`\`\``;
  const grownText = `${"$".repeat(7000)}\n\n${grownFence}`;
  const grown = splitRich(grownText);
  assert.ok(grown.length === 2 && grown.every((part) => part.markdown.length <= 32768), `grown: ${grown.map((p) => p.markdown.length)}`);
  assert.equal(grown.filter((part) => part.markdown.includes("x".repeat(25000))).length, 1, "the fence stays whole");
  const grownTable = `${"$".repeat(7000)}\n\n| k | v |\n|---|---|\n${Array.from({ length: 450 }, (_, i) => `| r${i} | ${"y".repeat(40)} |`).join("\n")}`;
  const grownParts = splitRich(grownTable);
  assert.ok(grownParts.every((part) => part.markdown.length <= 32768));
  assert.equal(
    grownParts.filter((part) => part.source.includes("| r0 |") && part.source.includes("| r449 |")).length,
    1,
    "the table stays whole",
  );
  // 111: footnotes are literal.
  assert.equal(richMarkdown("see[^1] and `[^2]`\n\n[^1]: note $x"), "see\\[^1] and `[^2]`\n\n\\[^1]: note \\$x");
  // 112: CommonMark code spans.
  assert.equal(richMarkdown("\\`$x$\\` and <details>"), "\\`\\$x\\$\\` and \\<details>");
  assert.equal(richMarkdown("`$x$`` $y"), "`\\$x\\$`` \\$y");
  assert.equal(richMarkdown("``a ` $b`` $c"), "``a ` $b`` \\$c");
  // 113: GFM tables without outer pipes and with one-dash cells; a cut table repeats its header.
  const kinds = (text) => blocksOf(text).map((b) => b.kind);
  assert.deepEqual(kinds("A | B\n--- | ---\n1 | 2"), ["table"]);
  assert.deepEqual(kinds("| a |\n|-|\n| 1 |"), ["table"]);
  assert.deepEqual(kinds("a | b | c\n--- | ---\n1 | 2 | 3"), ["text"], "cell counts differ");
  assert.deepEqual(kinds("Title\n---\ntext"), ["text"]);
  assert.deepEqual(kinds("x | y\nplain"), ["text"]);
  const noPipes = `A | B\n--- | ---\n${Array.from({ length: 3000 }, (_, i) => `r${i} | ${"v".repeat(12)}`).join("\n")}`;
  const noPipeParts = splitRich(noPipes);
  assert.ok(
    noPipeParts.length >= 2 && noPipeParts.every((part) => part.source.startsWith("A | B\n--- | ---\n")),
    "header repeats in every part",
  );
  assert.ok(noPipeParts.every((part) => part.markdown.length <= 32768));
  // 108, 115: info strings with spaces are fences.
  const attrs = "```python linenums\n$x$ == 1 || 2\n```";
  assert.equal(richMarkdown(attrs), attrs);
  assert.equal(richMarkdown("```math foo\n$x$\n```"), "```text foo\n$x$\n```");
  assert.deepEqual(kinds(`${attrs}\n\nafter`), ["fence", "text"]);
  assert.equal(richMarkdown("use ```x``` and $5"), "use ```x``` and \\$5", "inline triple backticks are no fence");
  // 116: a code span crosses a line break; a long header is repeated; decoration is kept free only where it is added; a huge fence does not throw.
  assert.equal(richMarkdown("`a\n$b` $c"), "`a\n$b` \\$c");
  assert.equal(richMarkdown("`a\n\n$b` $c"), "`a\n\n\\$b` \\$c", "a blank line ends a paragraph, so no span crosses it");
  const wideHead = `| ${"h".repeat(9000)} | v |\n|---|---|\n${Array.from({ length: 450 }, (_, i) => `| r${i} | ${"y".repeat(60)} |`).join("\n")}`;
  const wideParts = splitRich(wideHead);
  assert.ok(
    wideParts.length >= 2 && wideParts.every((part) => part.source.startsWith(`| ${"h".repeat(9000)} | v |\n|---|---|\n`)),
    "a long header is repeated",
  );
  assert.equal(richMarkdown("# H `\nx `$a` $b"), "# H `\nx `$a` \\$b", "a heading ends a code span context");
  const wideHead2 = `| ${"h".repeat(17000)} |\n|---|\n${Array.from({ length: 700 }, (_, i) => `| r${i} |`).join("\n")}`;
  const wideParts2 = splitRich(wideHead2);
  assert.ok(
    wideParts2.length >= 2 && wideParts2.every((part) => part.source.startsWith(`| ${"h".repeat(17000)} |\n|---|\n`)),
    "a header that fits is repeated",
  );
  assert.equal(richMarkdown("`a\n2. $b`"), "`a\n2. $b`", "an ordered item numbered 2 does not interrupt a paragraph");
  assert.equal(richMarkdown("`a\n01. $b`"), "`a\n01. \\$b`", "an item numbered 01 interrupts a paragraph");
  assert.equal(richMarkdown("`a\n001) $b`"), "`a\n001) \\$b`", "an item numbered 001 interrupts a paragraph");
  assert.equal(richMarkdown("`a\n10. $b`"), "`a\n10. $b`", "an item numbered 10 does not");
  const bigTable = `| h |\n|-|\n${Array.from({ length: 495 }, (_, i) => `| r${i} |`).join("\n")}`;
  assert.equal(splitRich(bigTable).length, 1, "a table of 497 blocks fits one message");
  const midTable = splitRich(`\`\`\`\n${"x".repeat(32000)}\n\`\`\`\n\n${bigTable}\n\n\`\`\`\n${"y".repeat(32000)}\n\`\`\``, {
    head: 40,
    foot: 40,
  });
  assert.equal(
    midTable.filter((part) => part.source.includes("| r0 |") && part.source.includes("| r494 |")).length,
    1,
    "a middle message takes the whole table",
  );
  const mixed = splitRich(`| h |\n|-|\n| ${"x".repeat(29990)} |\n| ${"$".repeat(10000)} |`);
  assert.ok(
    mixed.length === 2 &&
      mixed[0].source.includes("x".repeat(29990)) &&
      mixed[1].source.startsWith("| h |\n|-|\n| $") &&
      mixed.every((part) => part.markdown.length <= 32768),
    "a row that fits with its escaped header is not cut",
  );
  const oneBig = splitRich(`| h |\n|-|\n| ${"x".repeat(29990)} |\n| ${"$".repeat(20000)} |`);
  assert.ok(
    oneBig.some((part) => part.source.startsWith("| h |\n|-|\n| xxx") && part.source.includes("x".repeat(29990))) &&
      oneBig.every((part) => part.markdown.length <= 32768),
    "an oversized row does not make a fitting row be cut",
  );
  const longTable = `| h |\n|-|\n${Array.from({ length: 993 }, (_, i) => `| r${i} |`).join("\n")}`;
  assert.equal(splitRich(longTable, { head: 30, foot: 30 }).length, 2, "the header's room is kept only in the first message");
  const shaped = splitRich(`| h |\n|-|\n\uE0000\uE001\n${"|".repeat(20000)}\n${"x".repeat(10000)}`, {
    expand: (text) => text.replace(/\uE000\d+\uE001/g, ""),
  });
  assert.ok(
    shaped.every((part) => part.markdown.length <= 32768),
    "a table that expansion turns into prose is measured as prepared",
  );
  const bareTable = splitRich(`\uE0000\uE001||${"x".repeat(32758)}\n-|-|-`, { expand: (text) => text.replace(/\uE000\d+\uE001/g, "") });
  assert.ok(
    bareTable.length > 0 &&
      bareTable.every((part) => part.markdown.length <= 32768) &&
      bareTable
        .map((part) => part.markdown)
        .join("")
        .includes("x".repeat(32758)),
    "a table without rows is not dropped",
  );
  const roomy = splitRich(`| ${"h".repeat(32732)} |\n|-|\n| aaaaaa |\n| bbbbbb |\n| cccccc |`, { head: 40 });
  assert.ok(
    roomy.length === 3 && roomy.slice(1).every((part) => part.source.startsWith(`| ${"h".repeat(32732)} |\n|-|`)),
    "rows beside a header that does not fit the first message keep the header",
  );
  const tableRows = splitRich(`| h |\n|-|\n| ${"x".repeat(30000)} |\n| ${"x".repeat(5000)} |`);
  assert.ok(
    tableRows.length === 2 && tableRows[0].source.includes("x".repeat(30000)) && tableRows[1].source.startsWith("| h |\n|-|\n"),
    "rows that fit whole are not cut",
  );
  const manySpans = Array.from({ length: 10000 }, (_, i) => `line ${i} \`code\` $x`).join("\n");
  assert.ok(richMarkdown(manySpans).length > manySpans.length, "many code spans");
  const middle = splitRich(`intro\n\n\`\`\`\n${"x".repeat(32750)}\n\`\`\`\n\noutro`, { head: 40, foot: 40 });
  assert.equal(
    middle.filter((part) => part.markdown.includes("x".repeat(32750))).length,
    1,
    "a fence that fits a whole message stays whole",
  );
  assert.ok(middle.length === 3 && middle[1].markdown.length <= 32768);
  const tight = splitRich(`\`\`\`\n${"x".repeat(32760)}\n\`\`\``, { head: 40, foot: 40 });
  assert.equal(tight.length, 3, "header and footer stand alone when the fence takes the whole message");
  const huge = splitRich(`\`\`\`\n${"a\n".repeat(200000)}\`\`\``);
  assert.ok(huge.length >= 12 && huge.every((part) => part.markdown.length <= 32768), "a fence of 200000 lines is cut");
  const expanded = splitRich("a \uE0000\uE001 b \uE0001\uE001 c", {
    expand: (text) => text.replace(/\uE000\d+\uE001/g, "x".repeat(20000)),
  });
  assert.ok(expanded.length >= 2 && expanded.every((part) => part.markdown.length <= 32768), "placeholders count at their final size");
  assert.equal(richMarkdown("```\nopen"), "```\nopen\n```", "an unterminated fence is closed");
  const richCalls = () => calls.filter((c) => c.method === "sendRichMessage");
  const richErrors = async () => (await bridge.snapshot()).deliveryErrors.filter((e) => e.kind === "rich-rejected");
  const stored = () => JSON.parse(readFileSync(join(root, "telegram.json")));
  const TABLE = "| a | b |\n|:--|--:|\n| 1 | 2 |";
  richMode = "on";
  await sleep(300);
  calls = [];
  notices.push(
    notice(4, {
      jobId: "j4",
      mergeable: true,
      text: `# Plan\n\n${TABLE}\n\nCosts $5 and $10, run echo $HOME\n\n${pipes}\n\n- [x] done\n- [ ] todo`,
    }),
  );
  await bridge.flush();
  assert.deepEqual(
    calls.map((c) => c.method),
    ["sendRichMessage"],
    "a table, heading and code go out as one rich message",
  );
  const rich = calls[0].input;
  assert.equal(rich.chat_id, OWNER);
  assert.equal(rich.message_thread_id, progressThread, "the rich message stays in the chat's topic");
  assert.equal(rich.reply_markup.inline_keyboard[0][0].text, "Approve", "the button stays");
  assert.equal(rich.text, undefined);
  assert.equal(rich.parse_mode, undefined);
  const markdown = rich.rich_message.markdown;
  assert.match(markdown, /^\*\*P · Main\*\*/);
  for (const part of ["# Plan\n", TABLE, "Costs \\$5 and \\$10, run echo \\$HOME", pipes, "- [x] done\n- [ ] todo"])
    assert.ok(markdown.includes(part), `rich markdown keeps ${JSON.stringify(part)}`);
  assert.deepEqual(stored().messages[String(calls[0].id)], { projectId: "p", chatId: "main" }, "replies to the rich message route");

  // A reply to a rich message reaches its chat, and the acknowledgement is rich too, with the text as written.
  const routed = [];
  dispatch = async (input) => (routed.push(input), {});
  calls = [];
  notices.push(notice(5, { projectId, project: "Notify", text: "Reply **here**" }));
  await bridge.flush();
  const replyTo = calls.find((c) => c.method === "sendRichMessage");
  assert.deepEqual(stored().messages[String(replyTo.id)], { projectId, chatId: "main" });
  updates.push({
    update_id: ++updateId,
    message: {
      message_id: updateId,
      chat: { id: OWNER, type: "private" },
      text: "answer $5 == ok",
      reply_to_message: { message_id: replyTo.id },
    },
  });
  const ack = await until(() => calls.find((c) => c.method === "sendRichMessage" && c.input.rich_message.markdown.includes("Sent to")));
  assert.deepEqual(
    routed.map((r) => [r.action, r.id, r.text]),
    [["message", projectId, "answer $5 == ok"]],
  );
  assert.equal(ack.input.rich_message.markdown, "Sent to Notify \u00b7 Main\\.");

  // Rejected rich: the same part goes once as HTML, one typed error, and the next notice tries rich again.
  calls = [];
  richFault = { code: 400, description: "Bad Request: can't parse rich message" };
  notices.push(notice(6, { text: "**bold** FALLBACK" }));
  await bridge.flush();
  assert.deepEqual(
    calls.map((c) => c.method),
    ["sendRichMessage", "sendMessage"],
  );
  assert.equal(calls[1].input.parse_mode, "HTML");
  assert.match(calls[1].input.text, /<b>bold<\/b> FALLBACK/);
  assert.equal(calls[1].input.message_thread_id, progressThread);
  const rejected = (await richErrors()).filter((e) => e.seq === 6);
  assert.equal(rejected.length, 1);
  assert.deepEqual([rejected[0].method, rejected[0].code, rejected[0].seq, rejected[0].part], ["sendRichMessage", 400, 6, 0]);
  calls = [];
  notices.push(notice(7, { text: "NEXT rich" }));
  await bridge.flush();
  assert.deepEqual(
    calls.map((c) => c.method),
    ["sendRichMessage"],
  );
  richFault = { code: 404, description: "Not Found: method not found" };
  calls = [];
  notices.push(notice(8, { text: "UNKNOWN method" }));
  await bridge.flush();
  assert.deepEqual(
    calls.map((c) => c.method),
    ["sendRichMessage", "sendMessage"],
    "an unknown method falls back too",
  );

  // A refusal about the chat or the message says nothing about the rich format: no HTML copy, no rejection recorded.
  calls = [];
  richFault = { code: 400, description: "Bad Request: chat not found" };
  notices.push(notice(9, { text: "DESTINATION refused" }));
  await bridge.flush();
  await until(() => richCalls().length === 2);
  assert.ok(
    calls.every((c) => c.method === "sendRichMessage"),
    "no HTML copy for a destination error",
  );
  assert.equal((await richErrors()).filter((e) => e.seq === 9).length, 0);

  // A server error or a dropped connection is not a rejection: no HTML copy, the retry sends the rich message again.
  calls = [];
  richFault = { code: 502, description: "Bad Gateway" };
  notices.push(notice(10, { text: "FIVEXX once" }));
  await bridge.flush();
  await until(() => richCalls().length === 2);
  await sleep(150);
  assert.deepEqual(
    calls.map((c) => c.method),
    ["sendRichMessage", "sendRichMessage"],
    "the 5xx is retried as rich, never as HTML",
  );
  assert.equal((await richErrors()).filter((e) => e.seq === 10).length, 0, "a 5xx records no rich rejection");

  // Progress: the first message is rich, an edit uses rich_message, a rejected edit falls back to an HTML edit of the same message.
  calls = [];
  await bridge.progress(progressFor("j5", "Rich $job"));
  await bridge.progress({ ...progressFor("j5", "Rich $job"), steps: [{ title: "Step", status: "done", estimateMin: 5 }] });
  assert.deepEqual(
    calls.map((c) => c.method),
    ["sendRichMessage", "editMessageText"],
  );
  assert.equal(calls[0].input.message_thread_id, progressThread);
  assert.match(calls[0].input.rich_message.markdown, /^\*\*Rich \\\$job\*\*/);
  assert.equal(calls[1].input.message_id, calls[0].id);
  assert.equal(calls[1].input.text, undefined);
  assert.match(calls[1].input.rich_message.markdown, /1\/1 done/);
  calls = [];
  richFault = { code: 400, description: "Bad Request: can't parse rich message" };
  await bridge.progress({ ...progressFor("j5", "Rich $job"), steps: [{ title: "Step", status: "todo", estimateMin: 5 }] });
  assert.deepEqual(
    calls.map((c) => [c.method, c.input.parse_mode ?? null]),
    [
      ["editMessageText", null],
      ["editMessageText", "HTML"],
    ],
  );
  assert.equal(calls[1].input.message_id, calls[0].input.message_id);

  // Limits: 32768 characters and 500 blocks, not 4096; a fence or a table is never cut.
  const prose = (lines) => Array.from({ length: lines }, (_, i) => `line ${String(i).padStart(4, "0")} ${"x".repeat(90)}`).join("\n\n");
  const send = async (seq, text) => {
    calls = [];
    notices.push(notice(seq, { text }));
    await bridge.flush();
    return richCalls().map((c) => c.input.rich_message.markdown);
  };
  const one = await send(11, prose(80));
  assert.equal(one.length, 1, "8000 characters are one rich message");
  assert.ok(one[0].length > 4096 && calls.every((c) => c.method === "sendRichMessage"));
  const wide = await send(12, prose(400));
  assert.ok(wide.length === 2 && wide.every((m) => m.length <= 32768), `40000 characters split in two: ${wide.map((m) => m.length)}`);
  assert.ok(wide[0].length > 30000, "the first part is filled up to the limit");
  const items = (n) => Array.from({ length: n }, (_, i) => `- item ${i}`).join("\n");
  const many = await send(13, items(600));
  const blocks = many.map((m) => m.split("\n").filter((l) => l.startsWith("- ")).length);
  assert.ok(many.length === 2 && blocks.every((n) => n <= 500) && blocks[0] > 400, `600 items split by the block limit: ${blocks}`);
  const code = Array.from({ length: 200 }, (_, i) => `c${i} ${"y".repeat(95)} | $`).join("\n");
  const fenced = await send(14, `${prose(150)}\n\n\`\`\`sh\n${code}\n\`\`\`\n\n${prose(2)}`);
  assert.ok(fenced.length >= 2);
  for (const part of fenced)
    assert.equal(part.split("\n").filter((l) => l.startsWith("```")).length % 2, 0, "every fence is closed in its part");
  assert.equal(fenced.filter((part) => part.includes("c0 ") || part.includes("c199 ")).length, 1, "the fence is whole in one part");
  const rows = Array.from({ length: 300 }, (_, i) => `| r${i} | v |`).join("\n");
  const tables = await send(15, `${prose(250)}\n\n| k | v |\n|---|---|\n${rows}\n`);
  assert.ok(tables.length >= 2);
  assert.ok(tables.filter((part) => part.includes("| r0 |") && part.includes("| r299 |")).length === 1, "the table is whole in one part");
  // telegram-failures.md 110: a bare or malformed answer is no proof the message was not created, so there is no HTML copy.
  for (const [seq, fault] of [
    [20, { code: 400, raw: "" }],
    [21, { code: 404, raw: "<html>Not Found</html>" }],
    [22, { code: 400, raw: "{}" }],
    [23, { code: 400, raw: JSON.stringify({ ok: false, description: "Bad Request: can't parse rich message" }) }],
    [24, { code: 400, raw: JSON.stringify({ ok: false, error_code: 400 }) }],
    [25, { code: 400, description: "Bad Request: wrong file identifier" }],
    [26, { code: 400, description: "Bad Request: can't parse reply parameters JSON object" }],
    [28, { code: 400, description: "Bad Request: sendRichMessage: can't parse reply parameters JSON object" }],
    [29, { code: 400, description: "Bad Request: can't parse message_effect_id" }],
  ]) {
    calls = [];
    richFault = fault;
    notices.push(notice(seq, { text: `BARE ${seq}` }));
    await bridge.flush();
    await until(() => richCalls().length === 2);
    assert.ok(
      calls.every((c) => c.method === "sendRichMessage"),
      `no HTML copy for ${JSON.stringify(fault)}`,
    );
    assert.equal((await richErrors()).filter((e) => e.seq === seq).length, 0);
  }

  calls = [];
  richFault = { code: 400, description: `Bad Request: can't parse entities: Unsupported start tag "chat" at byte offset 0` };
  notices.push(notice(30, { text: "TAG" }));
  await bridge.flush();
  assert.deepEqual(
    calls.map((c) => c.method),
    ["sendRichMessage", "sendMessage"],
  );
  for (const [seq, tag] of [
    [32, "button"],
    [33, "BUTTON_DATA_INVALID"],
    [34, "reply markup"],
  ]) {
    calls = [];
    richFault = { code: 400, description: `Bad Request: can't parse entities: Unsupported start tag "${tag}" at byte offset 0` };
    notices.push(notice(seq, { text: "TAG " + tag }));
    await bridge.flush();
    assert.deepEqual(
      calls.map((c) => c.method),
      ["sendRichMessage", "sendMessage"],
      `a parse rejection naming "${tag}" falls back once`,
    );
  }
  calls = [];
  richFault = { code: 400, description: "Bad Request: cannot parse entities in rich message" };
  notices.push(notice(35, { text: "ENTITIES" }));
  await bridge.flush();
  assert.deepEqual(
    calls.map((c) => c.method),
    ["sendRichMessage", "sendMessage"],
    "a parse error about the rich content falls back",
  );
  console.log("telegram-jobs-unit ok");
} finally {
  bridge.close();
  server.close();
  server.closeAllConnections();
}
