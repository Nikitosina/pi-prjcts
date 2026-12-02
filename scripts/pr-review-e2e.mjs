import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { reviewSteps } from "./lib/review-map-fixture.mjs";
import { createKit, call, say } from "./lib/e2e-kit.mjs";
import { parsePrReference, reviewTarget } from "../web/pr-reference.js";
import { reviewFixture, advanceReview } from "./lib/pr-review-fixture.mjs";
let mutate = () => {};
const kit = await createKit("pr-review", {
  handler: ({ user, tools, results }) => {
    if (tools.includes("agents") && user.startsWith("[Guided tour request]")) {
      const req = JSON.parse(user.split("\n")[1]);
      return results.length
        ? say("Requested")
        : call("agents", {
            action: "spawn",
            role: "scout",
            requestId: req.requestId,
            readRef: req.head,
            brief: "Inspect the calendar at the requested head.",
          });
    }
    if (user.includes("Inspect the calendar")) {
      const steps = reviewSteps();
      mutate(steps);
      return say(JSON.stringify({ steps }));
    }
    return say("OK");
  },
});
kit.initRepo();
const f = reviewFixture(kit.root, kit.workspace, kit.core);
Object.assign(kit.hostEnv, f.env, { PI_PROJECTS_PLUGINS: new URL("./fixtures/review-host-plugin", import.meta.url).pathname });
await kit.run(async () => {
  const id = await kit.createProject("Review");

  const other = await kit.createProject("Other");
  const page = await kit.openPage(await kit.webUrl(id));
  await page.waitFor(`document.body.dataset.ready === "1"`, "inbox");
  const typeInPalette = (value) =>
    page.evaluate(
      `(() => { const i = document.querySelector('#palette[open] input'); i.value = ${JSON.stringify(value)}; i.dispatchEvent(new Event('input', { bubbles: true })); })()`,
    );
  const rows = () =>
    page.evaluate(
      `[...document.querySelectorAll('#palette li[data-index]')].map(n => ({ text: n.innerText, off: n.classList.contains('off') }))`,
    );
  const press = (key) =>
    page.evaluate(
      `document.querySelector('#palette[open] input').dispatchEvent(new KeyboardEvent('keydown', { key: ${JSON.stringify(key)}, bubbles: true, cancelable: true }))`,
    );
  await page.evaluate(`document.querySelector('[data-cmd="palette"]').click()`);
  await page.waitFor(`!!document.querySelector('#palette[open] input')`, "palette");
  await page.waitFor(`/Review a PR/.test(document.querySelector('#palette').innerText)`, "static entry once the provider is known");
  await page.shot("01-palette-empty", { force: true });
  await typeInPalette("https://review.other.example/review/17448468/details");
  await page.waitFor(`document.querySelector('#palette li')?.innerText.includes('Review PR #17448468')`, "arcanum entry");
  const [unserved] = await rows();
  assert.ok(unserved.off && /no provider/.test(unserved.text), unserved.text);
  await page.shot("02-palette-arcanum-unserved", { force: true });
  await press("Enter");
  await page.waitFor(`document.body.innerText.includes('No review provider of this project serves https://review.other.example')`, "toast");
  assert.ok(
    await page.evaluate(
      `document.querySelector('#palette').open && document.querySelector('#palette input').value === 'https://review.other.example/review/17448468/details'`,
    ),
    "a disabled entry keeps the palette open with the query",
  );
  await page.evaluate(`document.querySelector('#palette li[aria-disabled]').click()`);
  assert.ok(await page.evaluate(`document.querySelector('#palette').open`), "clicking a disabled entry keeps the palette open");
  await page.evaluate(`document.querySelector('#palette').close()`);
  assert.ok(await page.evaluate(`!document.querySelector('.rv-room')`));
  await page.evaluate(`document.querySelector('[data-cmd="palette"]').click()`);
  await page.waitFor(`!!document.querySelector('#palette[open] input')`, "palette again");
  await typeInPalette("https://github.com/acme/review/pull/7/files");
  await page.waitFor(`document.querySelector('#palette li')?.innerText.includes('Review PR #7')`, "github entry");
  const [served] = await rows();
  assert.ok(!served.off && /GitHub/.test(served.text), served.text);
  await page.shot("03-palette-github", { force: true });
  await press("Enter");
  await page.waitFor(
    `!!document.querySelector('.rv-room') && /#7/.test(document.querySelector('.rv-room').innerText)`,
    "review room of PR 7",
  );
  await page.waitFor(`!!document.querySelector('.rv-room .rv-paths')`, "review files");
  await page.shot("04-review-room", { force: true });

  await page.evaluate(`document.querySelector('[data-cmd="palette"]').click()`);
  await page.waitFor(`!!document.querySelector('#palette[open] input')`, "palette for the Arcanum link");
  await typeInPalette("https://a.yandex-team.ru/review/17448468/details");
  await page.waitFor(`document.querySelector('#palette li')?.innerText.includes('Review PR #17448468')`, "arcanum entry");
  const [arcanum] = await rows();
  assert.ok(!arcanum.off && /ReviewHost/.test(arcanum.text), arcanum.text);
  await page.shot("05-palette-arcanum", { force: true });
  await press("Enter");
  await page.waitFor(
    `!!document.querySelector('.rv-room') && /Colleague change 17448468|#17448468/.test(document.querySelector('.rv-room').innerText)`,
    "review room of the Arcanum PR",
  );
  await page.waitFor(`document.querySelector('.rv-room').innerText.includes('colleague.txt')`, "Arcanum files");
  await page.shot("06-review-room-arcanum", { force: true });

  await page.evaluate(`document.querySelector('[data-cmd="palette"]').click()`);
  await page.waitFor(`!!document.querySelector('#palette[open] input')`, "palette for the stale check");
  await typeInPalette("https://github.com/acme/review/pull/7");
  await page.waitFor(`document.querySelector('#palette li')?.innerText.includes('Review PR #7')`, "entry before the switch");
  await page.evaluate(`document.querySelector('[data-project="${other}"]').click()`);
  await page.waitFor(
    `document.querySelector('.tree-project.selected [data-project]')?.dataset.project === ${JSON.stringify(other)}`,
    "other project",
  );
  assert.ok(
    !(await rows()).some((row) => /Review PR/.test(row.text)),
    "a palette entry built for another project is gone after the switch",
  );
  await page.evaluate(`document.querySelector('#palette').close()`);
  await page.evaluate(`document.querySelector('[data-project="${id}"]').click()`);
  await page.waitFor(`document.querySelector('.tree-project.selected [data-project]')?.dataset.project === ${JSON.stringify(id)}`, "back");

  const read = (action, opts = {}) => kit.rpc({ action: `pr-review-${action}`, id, provider: "github", pr: "7", ...opts });
  for (const [action, opts] of [
    ["open", { pr: "-7" }],
    ["file", { head: f.first, path: "../secret" }],
  ])
    await assert.rejects(read(action, { ...opts, id: "00000000-0000-0000-0000-000000000000" }), /Invalid data:/);
  writeFileSync(join(kit.workspace, "untracked"), "unchanged");
  const status = () => kit.git(kit.workspace, "status", "--porcelain=v1", "-b");
  const tracked = join(kit.workspace, "README.md");
  writeFileSync(tracked, "staged");
  kit.git(kit.workspace, "add", "README.md");
  writeFileSync(tracked, "unstaged");
  const fingerprint = () => [
    status(),
    kit.git(kit.workspace, "rev-parse", "HEAD"),
    kit.git(kit.workspace, "show", ":README.md"),
    readFileSync(tracked, "utf8"),
    readFileSync(join(kit.workspace, "untracked"), "utf8"),
  ];
  const before = fingerprint();
  assert.equal((await read("open", { seen: true })).head, f.first);
  const chat = await kit.rpc({ action: "chat-create", id, title: "Colleague review" });
  const tour = () => read("tour", { head: f.first, chatId: chat.id });
  const mapStatus = () => read("tour-status");
  for (const [change, reason] of [
    [(s) => s.pop(), /missing/i],
    [(s) => s[1].files.push("calendar.js"), /duplicate/i],
    [(s) => (s[0].notes[0].line = 9999), /diff/i],
    [(s) => (s[0].why = "a".repeat(4000)), /size|invalid|long/i],
  ]) {
    mutate = change;
    await tour();
    await kit.eventually(async () => reason.test((await mapStatus()).error), "Expected refusal: " + reason, 150);
  }
  mutate = () => {};
  await Promise.all([tour(), tour()]);
  await kit.eventually(async () => (await mapStatus()).map?.head === f.first, "validated map", 150);
  const tourRequests = kit.result.calls.filter((c) => c.user.startsWith("[Guided tour request]") && !c.results.length);
  assert.equal(tourRequests.length, 5);
  const files = await read("files", { head: f.first });
  assert.deepEqual(
    files.files.map((x) => x.path),
    ["calendar.js", "docs/calendar.md", "package-lock.json", "src/workdays.js"],
  );
  assert.ok(files.files[0].stats.additions > 100 && files.files[0].stats.deletions > 100);
  const path = "calendar.js";
  assert.match((await read("file", { head: f.first, path })).diff, /\+export const days = 7/);
  await read("viewed", { head: f.first, path, viewed: true });
  assert.equal((await read("files", { head: f.first })).files[0].viewed, true);
  const add = (comment) => read("add", { head: f.first, path, side: "RIGHT", from: 1, to: 3, comment });
  await add("Check weekends");
  await add("Check holidays");
  const { drafts, revision } = await add("Keep pending");
  const op = { kind: "review", verdict: "REQUEST_CHANGES", summary: "Two questions", draftIds: drafts.slice(0, 2).map((d) => d.id) };
  const publish = (revision, operation, head = f.first) => read("publish", { revision, operation, head, confirmed: true });
  await publish(revision, op);
  const writes = () =>
    readFileSync(f.env.FAKE_GH_CALLS, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
      .filter((x) => x.mutation);
  assert.deepEqual(
    writes().map((w) => w.input),
    [
      {
        pullRequestId: "PR_7",
        commitOID: f.first,
        event: "REQUEST_CHANGES",
        body: "Two questions",
        threads: ["Check weekends", "Check holidays"].map((body) => ({
          body,
          path,
          side: "RIGHT",
          line: 3,
          startLine: 1,
          startSide: "RIGHT",
        })),
      },
    ],
  );
  let room = await read("open");
  assert.ok(room.drafts[0].published && !room.drafts[2].published);
  const threadId = room.threads[0].id;
  for (const operation of [
    { kind: "reply", threadId, body: "Thanks" },
    { kind: "resolve", threadId },
    { kind: "unresolve", threadId },
  ]) {
    await publish(room.revision, operation);
    room = await read("open");
  }
  assert.equal(room.threads[0].comments.at(-1).body, "Thanks");
  assert.equal(room.threads[0].resolved, false);
  advanceReview(f, f.second);
  await assert.rejects(publish(room.revision, { ...op, draftIds: [drafts[2].id] }, f.second), /outdated/i);
  await read("open");
  room = await read("add", { head: f.second, path, side: "RIGHT", from: 1, to: 1, comment: "Found after a timeout" });
  const lost = room.drafts.at(-1).id;
  const faulty = JSON.parse(readFileSync(f.state));
  faulty.loseReviewAnswer = true;
  writeFileSync(f.state, JSON.stringify(faulty));
  const attempt = () => publish(room.revision, { ...op, draftIds: [lost] }, f.second);
  await attempt();
  const blocked = await read("open");
  assert.ok(blocked.uncertain && blocked.threads.length && blocked.drafts.length);
  await assert.rejects(read("delete", { draftId: lost, revision: blocked.revision }));
  const local = await read("add", { head: f.second, path, side: "RIGHT", from: 1, to: 1, comment: "Still drafting" });
  await read("edit", { draftId: local.drafts.at(-1).id, revision: local.revision, comment: "Updated locally" });
  await assert.rejects(attempt(), /uncertain|changed/i);
  assert.equal(writes().length, 5);
  const unavailable = JSON.parse(readFileSync(f.state));
  unavailable.graphql = { errors: true };
  writeFileSync(f.state, JSON.stringify(unavailable));
  const offline = await read("open");
  assert.ok(offline.uncertain);
  assert.match(offline.url, /pull\/7$/);
  await read("checked", { revision: offline.revision, confirmed: true, found: true });
  delete unavailable.graphql;
  writeFileSync(f.state, JSON.stringify(unavailable));
  room = await read("open");
  assert.equal(room.drafts.find((d) => d.id === lost).published, offline.url);
  assert.ok(!room.drafts[2].published);
  assert.equal(writes().length, 5);
  assert.equal((await read("open", { seen: true })).previous, f.first);
  const range = { head: f.second, since: f.first };
  assert.deepEqual(
    (await read("files", range)).files.map((x) => [x.path, x.viewed]),
    [[path, false]],
  );
  assert.match((await read("file", { ...range, path })).diff, /-export const days = 7;\n\+export const days = 5/);
  assert.deepEqual((await read("lines", { head: f.first, path, from: 1, count: 1 })).lines, ["export const days = 7;"]);
  advanceReview(f, f.moved);
  await read("open", { seen: true });
  const moved = { head: f.moved, since: f.second };
  assert.equal((await read("files", moved)).baseMoved, true);
  await assert.rejects(read("file", { ...moved, path }), /base moved/i);
  const upstream = JSON.parse(readFileSync(f.state, "utf8"));
  upstream.pulls[0].baseRefOid = f.moved;
  writeFileSync(f.state, JSON.stringify(upstream));
  assert.equal((await read("open")).iterations.find((it) => it.head === f.moved).base, f.movedBase);
  upstream.repo.id++;
  writeFileSync(f.state, JSON.stringify(upstream));
  await assert.rejects(read("open"), /identity/i);
  assert.deepEqual(fingerprint(), before);
  kit.git(kit.workspace, "config", `url.${f.bare}.insteadOf`, f.url);
  await assert.rejects(read("file", { head: f.first, path }), /origin|checkout/i);
  kit.check("exact revisions, interdiff, viewed marks and checkout isolation", true);

  const providers = [
    { provider: "github", canReview: true, urlTemplate: "https://github.com/acme/calendar/pull/{id}" },
    { provider: "arc", canReview: true, urlTemplate: "https://a.yandex-team.ru/review/{id}" },
    { provider: "local", canReview: false, urlTemplate: "https://a.yandex-team.ru/review/{id}" },
    { provider: "bare", canReview: true, urlTemplate: "#{id}" },
    { provider: "detailed", canReview: true, urlTemplate: "https://detail.example/review/{id}/details" },
    { provider: "slashed", canReview: true, urlTemplate: "https://slash.example/pull/{id}/" },
  ];
  const target = (text, rows = []) => reviewTarget(parsePrReference(text), providers, rows);
  for (const [text, expected] of [
    ["https://a.yandex-team.ru/review/17448468/details", { provider: "arc", id: "17448468" }],
    ["https://a.yandex-team.ru/review/17448468", { provider: "arc", id: "17448468" }],
    ["  https://github.com/acme/calendar/pull/42/files?x=1#y ", { provider: "github", id: "42" }],
    ["#12", { provider: "github", id: "12" }],
    ["12", { provider: "github", id: "12" }],
    ["https://github.com/Acme/Calendar/pull/42", { provider: "github", id: "42" }],
    ["https://github.com/acme/calendar/pull/42/commits/abcdef1", { provider: "github", id: "42" }],
    ["https://github.com/acme/calendar/pull/42/commits", { provider: "github", id: "42" }],
    ["https://github.com/acme/calendar/pull/42/checks", { provider: "github", id: "42" }],
    ["https://github.com/acme/calendar/pull/42/", { provider: "github", id: "42" }],
    ["https://detail.example/review/5", { provider: "detailed", id: "5" }],
    ["https://detail.example/review/5/details", { provider: "detailed", id: "5" }],
    ["https://slash.example/pull/6/files", { provider: "slashed", id: "6" }],
  ])
    assert.deepEqual({ provider: target(text).provider, id: target(text).id }, expected, text);
  assert.equal(target("7", [{ canReview: true, id: "7", provider: "arc" }]).provider, "arc");
  for (const text of ["https://github.com/other/repo/pull/42", "https://gitlab.com/a/b/pull/1"]) {
    const none = target(text);
    assert.equal(none.provider, undefined, text);
    assert.match(none.problem, /no review provider/i, text);
  }
  for (const text of [
    "",
    "0",
    "007",
    "abc",
    "#1 and #2",
    "javascript:alert(1)//review/1",
    "https://a.yandex-team.ru/review/1/x/y",
    "https://a.yandex-team.ru/review/42/typo",
    "https://github.com/acme/calendar/pull/42/commits/not-a-sha",
    "https://a.yandex-team.ru/review/",
  ])
    assert.equal(parsePrReference(text), null, text);
  assert.equal(reviewTarget(parsePrReference("5"), [], []), null);
  assert.equal(reviewTarget(parsePrReference("5"), [providers[2]], []), null);
  kit.check("palette PR references pick the provider by URL host, never a different one", true);
});
