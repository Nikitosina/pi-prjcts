// Multi-host inbox stage 3 (scripts/remote-hosts-failures.md, 21–43): one sidebar grouped by host, the shared Decision inbox,
// answers routed to the item's own host, per-host live state, host menus, the unchanged single-host page, and Settings, the Host agent
// and the status line on the open chat's host.
import { fork } from "node:child_process";
import { once } from "node:events";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { inboxRelay } from "./lib/inbox-relay.mjs";
import { createKit, call as tool, say } from "./lib/e2e-kit.mjs";
import { pairHost, typeAndSend } from "./lib/inbox-journeys.mjs";

const hostile = '<strong id="remote-markup">Markup</strong>';

const handler =
  (host) =>
  ({ role, user, results, msgs }) => {
    if (role !== "coordinator" || results.length) return say(`${host} done`);
    if (user.includes("Ask question")) return tool("projects_question", { question: `Which colour for ${host}?` });
    const archive = /Ask approval (\S+)/.exec(user);
    if (archive)
      return tool("owner_approval_request", { action: "archive", input: { id: archive[1] }, summary: `Archive the ${host} sandbox` });
    return say(`${host} replies to ${user.slice(0, 40)}`);
  };

// Each host reads its own machine readout and subscription reading, so the status line names the host it reads. Every host also stores
// its own Appearance, but the inbox shows only this machine's.
const READING = {
  "This machine": { ram: 16, battery: 81, claude: 11, theme: "midnight", font: "system-sans", key: "F6" },
  "Home Mac": { ram: 64, battery: 62, claude: 66, theme: "light", font: "system-mono", key: "F7" },
  "Work Mac": { ram: 32, battery: 43, claude: 33, theme: "claude", font: "jetbrains-mono", key: "F8" },
};
function readings(kit, name) {
  const { ram, battery, claude } = READING[name];
  const machine = join(kit.root, "machine.json"),
    limits = join(kit.root, "limits.json");
  writeFileSync(machine, JSON.stringify({ ram: { usedGb: 4, totalGb: ram }, cpu: 10, ssd: 50, ssdFreeGb: 200, battery }));
  writeFileSync(limits, JSON.stringify({ claude: [{ window: "5h", usedPercent: claude, resetsAt: Date.now() + 7200e3 }] }));
  Object.assign(kit.hostEnv, { PI_PROJECTS_MACHINE_FIXTURE: machine, PI_PROJECTS_LIMITS_FIXTURE: limits });
  return kit;
}
async function prepare(kit, name) {
  await kit.rpc({ action: "limits-refresh" });
  const { revision } = await kit.rpc({ action: "ui-get" });
  const { theme, font, key } = READING[name];
  await kit.rpc({ action: "ui-set", revision, patch: { theme, font, hotkeys: { "toggle-list": key } } });
}

const relay = await inboxRelay();
const local = readings(await createKit("multi-host", { handler: handler("This machine") }), "This machine");
const remote = async (name) =>
  readings(
    await createKit(`multi-host-${name.split(" ")[0].toLowerCase()}`, { env: { NODE_EXTRA_CA_CERTS: relay.cert }, handler: handler(name) }),
    name,
  );
try {
  await local.run(async () => {
    const url = new URL((await local.rpc({ action: "web" })).url);
    local.initRepo();
    const localProject = await local.createProject("Local notes");
    await prepare(local, "This machine");
    await local.ask(localProject, "Ask question");
    const home = await remote("Home Mac");
    await home.run(async () => {
      const work = await remote("Work Mac");
      await work.run(async () => {
        const hosts = {};
        for (const [kit, name, project] of [
          [home, "Home Mac", "Garden plan"],
          [work, "Work Mac", "Quarterly report"],
        ]) {
          mkdirSync(join(kit.home, "remote"), { recursive: true });
          writeFileSync(join(kit.home, "remote/config.json"), JSON.stringify({ enabled: true, relay: relay.origin, hostName: name }));
          const status = await kit.rpc({ action: "remote-reload" });
          relay.allow(status.hostId);
          await kit.waitFor(async () => (await kit.rpc({ action: "remote-status" })).connection === "connected", `${name} connected`);
          kit.initRepo();
          hosts[name] = { kit, hostId: status.hostId, project: await kit.createProject(project) };
          await prepare(kit, name);
        }
        await home.rpc({ action: "host-agent-send", requestId: crypto.randomUUID(), text: "Hello Home agent" });
        await home.waitFor(
          async () => JSON.stringify((await home.rpc({ action: "host-agent-history" })).items).includes("Home Mac done"),
          "Home Mac Host agent answered",
        );
        await home.ask(hosts["Home Mac"].project, "Ask question");
        const sandbox = await work.createProject("Sandbox");
        await work.createProject(hostile);
        await work.ask(hosts["Work Mac"].project, `Ask approval ${sandbox}`);
        await work.waitFor(
          async () => (await work.rpc({ action: "approvals-list" })).approvals.some((item) => item.state === "pending"),
          "work approval pending",
        );

        const page = await local.openPage(url.href, { trustedSpki: relay.spki });
        const links = relay.browserLinks();
        await page.waitFor(`document.body.dataset.ready === '1'`, "inbox ready");
        const q = (expression) => page.evaluate(expression);
        const ids = { local: "local", home: hosts["Home Mac"].hostId, work: hosts["Work Mac"].hostId };
        const group = (key, state) => `!!document.querySelector('[data-host-group="${key}"][data-state="${state}"]')`;
        const decisions = () => q(`[...document.querySelectorAll('#decisions .decision')].map((d) => d.innerText.replace(/\\s+/g, ' '))`);
        const waitDecisions = (count, label) =>
          page.waitFor(`document.querySelectorAll('#decisions .decision').length === ${count}`, label);
        const groupText = (key) => `document.querySelector('[data-host-group="${key}"]').innerText`;
        const press = (selector) => q(`document.querySelector(${JSON.stringify(selector)}).click()`);
        const menuItem = async (key, label) => {
          await press(`[data-host-menu="${key}"]`);
          await page.waitFor(`!!document.querySelector('.host-menu')`, "host menu");
          await q(
            `[...document.querySelectorAll('.host-menu button')].find((b) => b.textContent.startsWith(${JSON.stringify(label)})).click()`,
          );
        };
        const type = async (selector, text) => {
          const field = `document.querySelector(${JSON.stringify(selector)})`;
          // Insert text goes to whatever has focus: a field that cannot take it yet would send the text to another box.
          await page.waitFor(`(${field}.focus(), document.activeElement === ${field})`, `focus on ${selector}`);
          await page.cdp("Input.insertText", { text });
        };

        // 36: no remote hosts, the page is the pre-stage page and opens no tunnel
        assert.equal(await q(`document.querySelectorAll('[data-host-group]').length`), 0);
        assert.equal(await q(`document.querySelector('#decisions').hidden`), true);
        assert.equal(await q(`document.querySelector('.list-head').hidden`), false);
        assert.equal(links().length, 0);

        for (const name of ["Home Mac", "Work Mac"]) {
          await pairHost(page, (await hosts[name].kit.rpc({ action: "remote-pair-start" })).link);
          await page.waitFor(group(hosts[name].hostId, "online"), `${name} group online`);
        }
        // 24: order and one host per group; 28: markup stays text; 36's counterpart: the top button goes
        assert.deepEqual(await q(`[...document.querySelectorAll('[data-host-group] .host-name')].map((n) => n.textContent)`), [
          "This machine",
          "Home Mac",
          "Work Mac",
        ]);
        await page.waitFor(
          `${groupText(ids.work)}.includes('Quarterly report') && ${groupText(ids.work)}.includes(${JSON.stringify(hostile)})`,
          "work projects",
        );
        assert.equal(await q(`!!document.querySelector('#remote-markup')`), false);
        assert.ok(!(await q(`${groupText(ids.home)}.includes('Quarterly report')`)), "no project in two groups");
        assert.equal(await q(`document.querySelector('.list-head').hidden`), true);
        assert.equal(await q(`document.querySelector('#remote-hosts').hidden`), true);
        assert.equal(await q(`document.querySelector('#host-connection, #inbox-host')`), null, "34: no global switcher");

        // 29, 30: three items, each with its own host chip
        await waitDecisions(3, "three decisions");
        const tagged = await q(
          `[...document.querySelectorAll('#decisions .decision')].map((d) => d.querySelector('.host-tag').textContent)`,
        );
        assert.deepEqual(tagged, ["This machine", "Home Mac", "Work Mac"]);
        assert.match(await q(`document.querySelector('#status-pill').innerText`), /3 needs you/);
        await page.shot("hosts-online", { force: true });
        await press(`[data-host-menu="${ids.home}"]`);
        await page.waitFor(`!!document.querySelector('.host-menu')`, "host menu");
        await page.shot("host-menu", { force: true });
        await press(`[data-host-menu="${ids.home}"]`);
        await page.viewport(390, 844, true);
        await q(`document.querySelector('#app').dataset.sheet = 'list'`);
        await page.shot("hosts-online-390", { force: true });
        await page.viewport(1440, 1000);
        await q(`document.querySelector('#app').dataset.sheet = ''`);

        // 21, 22, 29: a question opens in its chat on its own host, and its answer reaches that host only
        await q(`document.querySelector('#decisions [data-decision-host="${ids.home}"]').click()`);
        await page.waitFor(`document.querySelector('#crumbs').innerText.includes('Garden plan')`, "Home chat opened");
        assert.match(await q(`document.querySelector('#crumbs').innerText`), /Home Mac/);
        await typeAndSend(page, "#questions textarea", "Blue");
        await home.waitFor(
          async () =>
            (await home.rpc({ action: "show", id: hosts["Home Mac"].project })).inbox.some((i) => i.kind === "question" && i.result),
          "answer stored on Home Mac",
        );
        assert.ok(
          !(await local.rpc({ action: "show", id: localProject })).inbox.some((i) => i.kind === "question" && i.result),
          "local question untouched",
        );
        assert.ok(
          !(await work.rpc({ action: "show", id: hosts["Work Mac"].project })).inbox.some((i) => i.kind === "question" && i.result),
        );
        await waitDecisions(2, "answered question left the inbox");

        // 29: an approval is decided on its host, once
        await q(`document.querySelector('#decisions [data-approval] [data-decide=approve]').click()`);
        await work.waitFor(
          async () => (await work.rpc({ action: "list" })).find((p) => p.id === sandbox)?.archived,
          "Work Mac archived its sandbox",
        );
        assert.equal((await work.rpc({ action: "approvals-list" })).approvals.filter((a) => a.state === "done").length, 1);
        await waitDecisions(1, "approval left the inbox");

        // 31, 30: a new question on a remote host shows without a reload
        await work.ask(hosts["Work Mac"].project, "Ask question");
        await waitDecisions(2, "new Work Mac question");
        assert.ok((await decisions()).some((t) => t.includes("Which colour for Work Mac?") && t.includes("Work Mac")));

        // 37: New project goes to the group's own host
        async function createOn(key, kit, name) {
          await menuItem(key, "New project on");
          await page.waitFor(`document.querySelector('#new-project').open`, "new project dialog");
          assert.match(await q(`document.querySelector('#np-title').textContent`), key === "local" ? /This machine/ : /Mac/);
          await type("#new-project [name=name]", name);
          await type("#new-project [name=cwd]", kit.workspace);
          await q(`document.querySelector('#new-project form').requestSubmit()`);
          await page.waitFor(
            `!document.querySelector('#new-project').open && ${groupText(key)}.includes(${JSON.stringify(name)})`,
            `${name} listed in its group`,
          );
          assert.ok((await kit.rpc({ action: "list" })).some((p) => p.name === name));
        }
        await createOn(ids.home, home, "Made on Home");
        assert.ok(!(await local.rpc({ action: "list" })).some((p) => p.name === "Made on Home"));
        assert.ok(!(await work.rpc({ action: "list" })).some((p) => p.name === "Made on Home"));
        await createOn("local", local, "Made here");
        // The dialog gives no model, so the project gets the default one, which the fake provider has no credentials for: its change stream is refused.

        // 23, 34, 38–43: Settings, the Host agent and the status line run on the open chat's host. Soft checks, so a red run
        // lists every case that fails.
        const followed = [];
        const seen = `({ url: location.search, crumbs: document.querySelector('#crumbs').innerText, bar: document.querySelector('#statusline').innerText.replace(/\\s+/g, ' '), theme: document.documentElement.dataset.theme, settings: document.querySelector('#settings').open && document.querySelector('#settings select.host-picker')?.value, agent: document.querySelector('#host-agent').dataset.open === '1' && document.querySelector('#agent-host select')?.value, composer: document.querySelector('#ha-composer textarea').value, drafts: Object.keys(localStorage).filter((key) => key.includes('pi-draft:')) })`;
        const expect = async (label, expression) => {
          const ok = await page.waitFor(expression, label, 50).then(
            () => true,
            () => false,
          );
          followed.push({ label, ok, ...(ok ? {} : { saw: await q(seen).catch((error) => error.message) }) });
        };
        const NAMES = { local: "This machine", home: "Home Mac", work: "Work Mac" };
        // The open chat's host everywhere the page shows a host: the chat (a remote chat's crumbs start with its host), the address, the
        // status line and the host `ui` document.
        const onHost = (key) => {
          const { ram, battery, claude } = READING[NAMES[key]];
          const { theme, font } = READING[NAMES.local];
          const bar = `document.querySelector('#statusline').innerText.replace(/\\s+/g, ' ')`;
          const crumbs = `document.querySelector('#crumbs').innerText`;
          return `${key === "local" ? `!/^(Home|Work) Mac/.test(${crumbs})` : `${crumbs}.startsWith(${JSON.stringify(NAMES[key])})`} && new URL(location.href).searchParams.get('host') === ${key === "local" ? "null" : JSON.stringify(ids[key])} && ${bar}.includes('mem 4/${ram} GB') && ${bar}.includes('bat ${battery}%') && ${bar}.includes('${claude}%') && document.documentElement.dataset.theme === '${theme}' && document.documentElement.dataset.font === '${font}'`;
        };
        const settingsOn = (key) =>
          `document.querySelector('#settings').open && document.querySelector('#settings select.host-picker')?.value === ${JSON.stringify(key === "local" ? "" : ids[key])}`;
        const agentOn = (key) =>
          `document.querySelector('#host-agent').dataset.open === '1' && document.querySelector('#agent-host select')?.value === ${JSON.stringify(key === "local" ? "" : ids[key])}`;
        const openProject = (key) =>
          press(
            `[data-host-group="${key === "local" ? "local" : ids[key]}"] [data-project="${key === "local" ? localProject : hosts[NAMES[key]].project}"]`,
          );
        const viaPalette = async (name) => {
          await press(`[data-cmd="palette"]`);
          await page.waitFor(`!!document.querySelector('#palette[open] input')`, "palette open");
          await q(
            `(() => { const i = document.querySelector('#palette[open] input'); i.value = ${JSON.stringify(name)}; i.dispatchEvent(new Event('input', { bubbles: true })); i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })); })()`,
          );
        };
        const closeSettings = () =>
          q(`document.querySelector('#settings').open && document.querySelector('#settings [data-cmd="settings"]').click()`);

        // 41: the group menu opens that host's first project, then its Settings, on this page: a reload would drop the mark
        await q(`window.__samePage = true`);
        await menuItem(ids.work, "Settings");
        await expect(
          "41 group menu Settings opens Work Mac in place",
          `window.__samePage === true && document.body.dataset.ready === '1' && ${settingsOn("work")} && ${onHost("work")}`,
        );
        await page.shot("settings-switcher", { force: true });

        // 38, 39, 43: a local chat after Work Mac's Settings: the status line, the address and Settings name this machine
        await closeSettings();
        await openProject("local");
        await expect("38 status line follows a local chat", onHost("local"));
        await page.shot("follow-local-statusline", { force: true });
        await press(`[data-cmd="settings"]`);
        await expect("39 Settings opened after the switch is this machine's", `${settingsOn("local")} && ${onHost("local")}`);
        await page.shot("follow-local-settings", { force: true });

        // 39, 41: the header picker switches in place to Home Mac's first project; Settings stays open and follows
        await q(
          `(() => { const p = document.querySelector('#settings select.host-picker'); p.value = ${JSON.stringify(ids.home)}; p.dispatchEvent(new Event('change', { bubbles: true })); })()`,
        );
        await expect("39 header picker follows in place", `window.__samePage === true && ${settingsOn("home")} && ${onHost("home")}`);
        await page.shot("follow-home-settings", { force: true });

        // 38, 39: the reverse, while Settings stays open: a local chat from the palette
        await viaPalette("Local notes");
        await expect("38 39 open Settings follows a local chat", `${settingsOn("local")} && ${onHost("local")}`);

        // 42: unsaved input asks first; refusing keeps the chat, the host and the input
        await q(`document.querySelector('#settings nav [data-section="notifications"]').click()`);
        await page.waitFor(`!!document.querySelector('#telegram-token')`, "Notifications section");
        await type("#telegram-token", "123:unsaved");
        await q(`window.__asked = []; window.confirm = (text) => (window.__asked.push(text), false)`);
        await viaPalette("Garden plan");
        await expect(
          "42 a dirty form asks and refusing keeps it",
          `window.__asked.length === 1 && ${settingsOn("local")} && ${onHost("local")} && document.querySelector('#telegram-token')?.value === '123:unsaved'`,
        );
        await page.shot("dirty-settings-kept", { force: true });
        await q(`window.confirm = (text) => (window.__asked.push(text), true)`);
        await viaPalette("Garden plan");
        await expect("42 confirming switches", `window.__asked.length === 2 && ${settingsOn("home")} && ${onHost("home")}`);
        await closeSettings();

        // 40, 41: the Host agent of the group menu's host, then it follows a chat switch; each host keeps its own composer draft
        await menuItem("local", "Host agent");
        const transcript = `document.querySelector('#host-agent .ha-body').innerText`;
        await expect(
          "41 group menu Host agent opens this machine's",
          `${agentOn("local")} && ${onHost("local")} && !${transcript}.includes('Home Mac done')`,
        );
        await type("#ha-composer textarea", "draft for the agent");
        await openProject("home");
        await expect(
          "40 open Host agent follows a Home Mac chat",
          `${agentOn("home")} && ${onHost("home")} && ${transcript}.includes('Home Mac done') && document.querySelector('#ha-composer textarea').value === ''`,
        );
        await page.shot("follow-home-agent", { force: true });
        await menuItem(ids.work, "Host agent");
        await expect(
          "40 41 group menu Host agent reaches Work Mac in place",
          `window.__samePage === true && ${agentOn("work")} && ${onHost("work")} && !${transcript}.includes('Home Mac done')`,
        );
        await openProject("local");
        await expect(
          "40 this machine's draft is back with its host",
          `${agentOn("local")} && ${onHost("local")} && document.querySelector('#ha-composer textarea').value === 'draft for the agent'`,
        );
        await press(`#host-agent .ha-head [data-cmd="host-agent"]`);

        // 40: a closed drawer keeps no controls of the host it was left on; reopened expanded, it loads the new host's
        await menuItem("local", "Host agent");
        await press(`#host-agent [data-ha-settings]`);
        await expect("40 Host agent settings expanded", `!!document.querySelector('#ha-settings .ha-row')`);
        await press(`#host-agent .ha-head [data-cmd="host-agent"]`);
        await openProject("home");
        await expect(
          "40 a closed drawer drops the previous host's settings controls",
          `document.querySelector('#ha-settings').innerHTML === ''`,
        );
        await menuItem(ids.home, "Host agent");
        await expect(
          "40 reopened expanded drawer shows the new host's settings",
          `${agentOn("home")} && !!document.querySelector('#ha-settings .ha-row') && document.querySelectorAll('#ha-tier-select option').length > 1`,
        );
        await press(`#host-agent [data-ha-settings]`);
        await press(`#host-agent .ha-head [data-cmd="host-agent"]`);
        await openProject("local");

        // 43: a stale ?host= gives way to the host that lists the project; the owner's bookmark opens its host's Settings
        const stale = new URL(url.href);
        stale.searchParams.set("project", localProject);
        stale.searchParams.set("host", ids.home);
        await page.navigate(stale.href);
        await expect("43 stale ?host= gives way to the project's host", `document.body.dataset.ready === '1' && ${onHost("local")}`);
        const bookmark = new URL(url.href);
        bookmark.searchParams.set("project", hosts["Home Mac"].project);
        bookmark.searchParams.set("host", ids.home);
        bookmark.searchParams.set("panel", "settings");
        await page.navigate(bookmark.href);
        await expect(
          "43 baseline, as before: a Home Mac bookmark opens its Settings",
          `document.body.dataset.ready === '1' && ${settingsOn("home")} && ${onHost("home")}`,
        );
        await closeSettings();
        await openProject("local");
        await expect("38 43 leaving the bookmark for a local chat", onHost("local"));

        // 41: a menu request that another selection supersedes opens nothing. The first selection is held until the second completed.
        await openProject("home");
        await expect("41 baseline: Home Mac is open", onHost("home"));
        await q(
          `(() => { window.__gate41 = new Promise((go) => (window.__release41 = go)); window.__held41 = false; const real = fetch; window.fetch = async (...args) => { if (!window.__held41 && args[0] === '/api') { window.__held41 = true; await window.__gate41; } return real(...args); }; })()`,
        );
        await press(`[data-host-menu="local"]`);
        await page.waitFor(`!!document.querySelector('.host-menu')`, "host menu");
        await q(`[...document.querySelectorAll('.host-menu button')].find((b) => b.textContent.startsWith('Settings')).click()`);
        await page.waitFor(`window.__held41 === true`, "the first selection is held");
        await openProject("work");
        await expect("41 the second selection completed", onHost("work"));
        await q(`window.__release41()`);
        await new Promise((done) => setTimeout(done, 500)); // the released handler settles
        await expect("41 a superseded Settings request opens nothing", `!document.querySelector('#settings').open && ${onHost("work")}`);
        await openProject("local");
        await expect("38 41 back on this machine", onHost("local"));

        await closeSettings();
        // 39: a draft typed while its save runs survives the save
        await press(`[data-cmd="settings"]`);
        await q(`document.querySelector('#settings nav [data-section="prompt"]').click()`);
        await page.waitFor(`!!document.querySelector('#settings .pb-row')`, "prompt blocks");
        await q(`document.querySelector('#settings [aria-label="Behavior blocks"] .pb-row').click()`);
        await type("#settings .pb-text", " first edit");
        await q(
          `(() => { window.__gate = new Promise((go) => (window.__open = go)); const real = fetch; window.fetch = async (...args) => { if (String(args[1]?.body).includes('prompt-blocks-set')) { window.__held = true; await window.__gate; } return real(...args); }; })()`,
        );
        await press(`#settings #pb-save`);
        await type("#settings .pb-text", " second edit");
        assert.equal(await q(`window.__held === true`), true, "the save is held while the second edit is typed");
        await q(`window.__open()`);
        await page.waitFor(`!!document.querySelector('#settings [aria-label="Behavior blocks"] .pb-src.edited')`, "block saved");
        await new Promise((done) => setTimeout(done, 400)); // the save then clears its draft and redraws
        await expect(
          "39 a draft typed during a save is kept",
          `document.querySelector('#settings .pb-text').value.includes('second edit') && document.querySelector('#settings #pb-save').disabled === false`,
        );
        await q(`document.querySelector('#settings #pb-revert').click()`);
        // 39: a return to the text a save started from is an edit too: the acknowledgement of the older text must not delete it
        await type("#settings .pb-text", " third edit");
        await q(
          `(() => { window.__held = false; window.__gate = new Promise((go) => (window.__open = go)); window.__before = document.querySelector('#settings .pb-text').value.replace(' third edit', ''); })()`,
        );
        await press(`#settings #pb-save`);
        await page.waitFor(`window.__held === true`, "the second save is held");
        await q(
          `(() => { const t = document.querySelector('#settings .pb-text'); t.value = window.__before; t.dispatchEvent(new Event('input', { bubbles: true })); })()`,
        );
        await q(`window.__open()`);
        await new Promise((done) => setTimeout(done, 600));
        await expect(
          "39 an edit back to the earlier text during a save is kept",
          `document.querySelector('#settings .pb-text').value === window.__before && document.querySelector('#settings #pb-save').disabled === false`,
        );
        await q(`document.querySelector('#settings #pb-revert').click()`);
        await closeSettings();

        const switchTo = async (value) => {
          await page.waitFor(`!!document.querySelector('#settings select.host-picker')`, "host picker");
          await q(
            `(() => { const p = document.querySelector('#settings select.host-picker'); p.value = ${JSON.stringify(value)}; p.dispatchEvent(new Event('change', { bubbles: true })); })()`,
          );
        };
        // 50: Appearance is this machine's whatever host is open: the controls, the page and the hotkey table keep this machine's values
        await press(`[data-cmd="settings"]`);
        await q(`document.querySelector('#settings nav [data-section="appearance"]').click()`);
        await page.waitFor(`!!document.querySelector('#settings [data-theme-option]')`, "Appearance section");
        const lookOf = (key) => {
          const { theme, font } = READING[NAMES.local];
          return `document.querySelector('#settings [data-theme-option][aria-checked="true"]')?.dataset.themeOption === '${theme}' && document.querySelector('#settings [data-font-option][aria-checked="true"]')?.dataset.fontOption === '${font}' && document.documentElement.dataset.theme === '${theme}' && ${settingsOn(key)}`;
        };
        await expect("50 Appearance shows this machine's theme and font", lookOf("local"));
        for (const key of ["work", "home", "local"]) {
          await switchTo(key === "local" ? "" : ids[key]);
          await expect(`50 Appearance stays this machine's on ${NAMES[key]}`, lookOf(key));
          await page.shot(`appearance-on-${key}`, { force: true });
        }

        // 41: a key captured for a hotkey after the host changed binds nothing, on either host
        await q(`document.querySelector('#settings nav [data-section="hotkeys"]').click()`);
        await page.waitFor(`!!document.querySelector('#settings [data-rebind]')`, "Hotkeys section");
        await q(`document.querySelector('#settings [data-rebind]').click()`);
        await switchTo(ids.home);
        await expect("41 Hotkeys stay this machine's on Home Mac", `${settingsOn("home")} && ${onHost("home")}`);
        await expect(
          "50 the hotkey table keeps this machine's binding on Home Mac",
          `document.querySelector('#settings [data-rebind="toggle-list"]')?.closest('tr').querySelector('kbd').innerText === '${READING[NAMES.local].key}'`,
        );
        await page.cdp("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "F9", code: "F9", windowsVirtualKeyCode: 120 });
        await page.cdp("Input.dispatchKeyEvent", { type: "keyUp", key: "F9", code: "F9", windowsVirtualKeyCode: 120 });
        await new Promise((done) => setTimeout(done, 600));
        for (const [kit, name] of [
          [home, "Home Mac"],
          [local, "This machine"],
        ])
          followed.push({
            label: `41 no key captured on the other host reaches ${name}`,
            ok: !JSON.stringify((await kit.rpc({ action: "ui-get" })).ui.hotkeys ?? {}).includes("F9"),
          });
        await closeSettings();

        // 51: tool summaries follow the open chat's host while display settings stay this machine's
        const uiOn = async (kit, patch) => kit.rpc({ action: "ui-set", revision: (await kit.rpc({ action: "ui-get" })).revision, patch });
        const summariesOf = async (kit) => (await kit.rpc({ action: "ui-get" })).ui.toolSummaries.enabled;
        await uiOn(local, { showThinking: false });
        await uiOn(home, { toolSummaries: { enabled: true, model: "fake/fake-model" }, showThinking: true });
        await openProject("work");
        await press(`[data-cmd="settings"]`);
        await q(`document.querySelector('#settings nav [data-section="appearance"]').click()`);
        await page.waitFor(`document.querySelector('#tool-summaries')?.checked === false`, "Chat display on Work Mac");
        await switchTo(ids.home);
        await expect(
          "51 tool summaries follow the open chat's host, thinking stays this machine's",
          `${settingsOn("home")} && document.querySelector('#tool-summaries')?.checked === true && document.querySelector('#show-thinking')?.checked === false`,
        );
        await switchTo("");
        await expect(
          "51 tool summaries of this machine are its own",
          `${settingsOn("local")} && document.querySelector('#tool-summaries')?.checked === false && document.querySelector('#show-thinking')?.checked === false`,
        );
        // 53: a summaries change goes to the open chat's host, a display change to this machine
        await uiOn(local, { toolSummaries: { enabled: true, model: "fake/fake-model" } });
        await switchTo(ids.home);
        await page.waitFor(`${settingsOn("home")} && document.querySelector('#tool-summaries')?.checked === true`, "Home summaries drawn");
        await q(`document.querySelector('#tool-summaries').click()`);
        await q(`document.querySelector('#settings [data-motion="off"]').click()`);
        await new Promise((done) => setTimeout(done, 600));
        for (const [label, ok] of [
          ["53 a summaries change on Home Mac is written to Home Mac", (await summariesOf(home)) === false],
          ["53 a summaries change on Home Mac leaves this machine's alone", (await summariesOf(local)) === true],
          ["53 a display change on Home Mac is written to this machine", (await local.rpc({ action: "ui-get" })).ui.animations === "off"],
          ["53 a display change on Home Mac leaves Home Mac's alone", (await home.rpc({ action: "ui-get" })).ui.animations !== "off"],
        ])
          followed.push({ label, ok });
        await uiOn(local, { animations: "subtle", showThinking: true, toolSummaries: { enabled: false } });
        // 52: a ui-set on the open chat's host changes nothing of this machine's look
        await uiOn(home, { theme: "claude", font: "jetbrains-mono", hotkeys: { "toggle-list": "F9" } });
        await new Promise((done) => setTimeout(done, 700));
        await expect("52 a remote ui-set leaves this machine's look", `${settingsOn("home")} && ${onHost("home")}`);
        await uiOn(home, {
          theme: READING["Home Mac"].theme,
          font: READING["Home Mac"].font,
          hotkeys: { "toggle-list": READING["Home Mac"].key },
        });
        await closeSettings();
        await openProject("local");
        await press(`[data-cmd="settings"]`);
        await q(`document.querySelector('#settings nav [data-section="appearance"]').click()`);
        await page.waitFor(`!!document.querySelector('#chat-size-percent')`, "Appearance section");
        const memoryOpen = `document.querySelector('#center').dataset.focus === 'memory'`;
        await q(
          `(() => { const f = document.querySelector('#chat-size-percent'); f.value = f.value === '137' ? '138' : '137'; f.dispatchEvent(new Event('input', { bubbles: true })); window.confirm = () => false; })()`,
        );
        await viaPalette("Garden plan › Memory");
        await new Promise((done) => setTimeout(done, 600));
        await expect("43 a refused switch does not open Memory", `!(${memoryOpen}) && ${onHost("local")}`);
        await q(`window.confirm = () => true`);
        await viaPalette("Garden plan › Memory");
        await expect("43 an accepted switch opens Memory on the new host", `${memoryOpen} && ${onHost("home")}`);
        await closeSettings();
        await openProject("local");

        // 39: the palette opens the project of the host it lists, also when two hosts list one project id
        const twin = crypto.randomUUID();
        for (const [kit, name] of [
          [home, "Home Mac"],
          [work, "Work Mac"],
        ])
          await kit.rpc({
            action: "create",
            requestId: twin,
            name: `Twin on ${name}`,
            cwd: kit.workspace,
            objective: "Same id on two hosts",
            model: "fake/fake-model",
          });
        await page.waitFor(
          `${groupText(ids.home)}.includes('Twin on Home Mac') && ${groupText(ids.work)}.includes('Twin on Work Mac')`,
          "twins listed",
        );
        await openProject("local");
        await viaPalette("Twin on Work Mac");
        await expect(
          "39 palette opens the twin of the host it lists",
          `${onHost("work")} && document.querySelector('#crumbs').innerText.includes('Twin on Work Mac')`,
        );
        await openProject("local");
        await closeSettings();
        // 54: a page served by Home Mac alone (the phone path has no other local host) uses Home Mac's Appearance
        const homePage = await home.openPage((await home.rpc({ action: "web" })).url);
        await homePage.waitFor(`document.body.dataset.ready === '1'`, "Home Mac's own page ready");
        const { theme: homeTheme, font: homeFont } = READING["Home Mac"];
        followed.push({
          label: "54 a page served by Home Mac alone uses Home Mac's theme and font",
          ok: await homePage
            .waitFor(
              `document.documentElement.dataset.theme === '${homeTheme}' && document.documentElement.dataset.font === '${homeFont}'`,
              "Home Mac's own look",
              50,
            )
            .then(
              () => true,
              () => false,
            ),
        });
        await homePage.shot("home-page-appearance", { force: true });
        const homeUi = async (patch) => home.rpc({ action: "ui-set", revision: (await home.rpc({ action: "ui-get" })).revision, patch });
        const homeHas = async (theme) => (await home.rpc({ action: "ui-get" })).ui.theme === theme;
        const settleHome = async (theme) => {
          for (let i = 0; i < 100 && !(await homeHas(theme)); i++) await new Promise((done) => setTimeout(done, 100));
        };
        await homePage.evaluate(`document.querySelector('[data-cmd="settings"]').click()`);
        await homePage.evaluate(`document.querySelector('#settings nav [data-section="appearance"]').click()`);
        await homePage.waitFor(`!!document.querySelector('#settings [data-theme-option]')`, "Home page Appearance section");
        const pickTheme = (theme) => homePage.evaluate(`document.querySelector('#settings [data-theme-option="${theme}"]').click()`);
        const relayPath = (id) => homePage.evaluate(`history.replaceState(null, '', '/h/${id}/')`);
        const relayA = "A".repeat(43),
          relayB = "B".repeat(43);
        // 55: a relay host's startup cache is its own
        await relayPath(relayA);
        await pickTheme("midnight");
        await settleHome("midnight");
        await homePage.waitFor(
          `JSON.parse(localStorage.getItem('pi-relay:${relayA}:pi-ui2-ui') || '{}').theme === 'midnight'`,
          "relay host A's look cached",
        );
        await relayPath(relayB);
        await homePage.evaluate(
          `new Promise((done) => { document.documentElement.dataset.theme = ''; const s = document.createElement('script'); s.src = '/theme.js?again'; s.onload = done; document.head.append(s); })`,
        );
        followed.push({
          label: "55 a relay host's first paint is not another relay host's look",
          ok: (await homePage.evaluate(`document.documentElement.dataset.theme`)) === "claude",
        });
        await relayPath(relayA);
        await homePage.evaluate(
          `new Promise((done) => { const s = document.createElement('script'); s.src = '/theme.js?back'; s.onload = done; document.head.append(s); })`,
        );
        followed.push({
          label: "55 a relay host's first paint is its own last look",
          ok: (await homePage.evaluate(`document.documentElement.dataset.theme`)) === "midnight",
        });
        await homePage.evaluate(`history.replaceState(null, '', '/')`);
        // 57: a read held back until after a Settings write does not undo it
        await homePage.evaluate(
          `(() => { const real = window.fetch; window.fetch = async (url, init) => { const response = await real(url, init); if (window.holdUiGet && String(init?.body).includes('"ui-get"')) { window.holdUiGet = false; await new Promise((done) => (window.releaseUiGet = done)); } return response; }; window.holdUiGet = true; })()`,
        );
        await homeUi({ theme: "light" });
        await homePage.waitFor(`!!window.releaseUiGet`, "a ui-get is held");
        await pickTheme("claude");
        await settleHome("claude");
        await homePage.evaluate(
          `(() => { window.seen = []; new MutationObserver(() => window.seen.push(document.documentElement.dataset.theme)).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] }); window.releaseUiGet(); })()`,
        );
        await new Promise((done) => setTimeout(done, 800));
        followed.push({
          label: "57 an older read does not overwrite a saved Appearance",
          ok: await homePage.evaluate(`!window.seen.includes('light') && document.documentElement.dataset.theme === 'claude'`),
        });
        writeFileSync(join(local.artifacts, "follow-host.json"), JSON.stringify(followed, null, 2) + "\n");
        assert.deepEqual(
          followed.filter((item) => !item.ok),
          [],
          "every follow-host case",
        );

        await page.navigate(url.href);
        await page.waitFor(`document.body.dataset.ready === '1' && ${groupText(ids.work)}.includes('Quarterly report')`, "inbox again");

        // 26, 27, 32: offline collapses the group and drops its items; back online restores them without a reload
        await home.ask(hosts["Home Mac"].project, "Ask question");
        await page.waitFor(`document.querySelectorAll('#decisions .decision').length === 3`, "Home question back");
        await home.stopHost();
        await page.waitFor(group(ids.home, "offline"), "Home Mac offline");
        assert.ok(!(await q(`${groupText(ids.home)}.includes('Garden plan')`)));
        assert.ok(!(await decisions()).some((t) => t.includes("Home Mac")));
        assert.match(await q(`document.querySelector('#status-pill').innerText`), /2 needs you/);
        await page.shot("host-offline", { force: true });
        await page.viewport(390, 844, true);
        await q(`document.querySelector('#app').dataset.sheet = 'list'`);
        await page.shot("host-offline-390", { force: true });
        await page.viewport(1440, 1000);
        await q(`document.querySelector('#app').dataset.sheet = ''`);
        home.startHost();
        await home.waitHost();
        // The inbox retries an offline host with a backoff of up to 30 s, so one retry can land just after a slow restart.
        await page.waitFor(group(ids.home, "online"), "Home Mac back online", 480);
        await page.waitFor(
          `${groupText(ids.home)}.includes('Garden plan') && document.querySelectorAll('#decisions .decision').length === 3`,
          "Home Mac items back",
        );

        // 25, 26, 33: a host that needs an update collapses; an older host without question titles shows a count
        await work.stopHost();
        const peer = fork(new URL("./lib/inbox-version-peer.mjs", import.meta.url), {
          env: { ...work.hostEnv, INBOX_TEST_ROOT: work.root },
          stdio: ["ignore", "inherit", "inherit", "ipc"],
        });
        const ended = once(peer, "exit");
        try {
          await once(peer, "message");
          let seq = 0;
          const control = async (op, value) => {
            const reply = once(peer, "message");
            peer.send({ id: ++seq, op, value });
            const [data] = await reply;
            assert.equal(data.error, undefined);
          };
          await page.waitFor(group(ids.work, "needs update"), "Work Mac needs update");
          assert.ok(!(await q(`${groupText(ids.work)}.includes('Quarterly report')`)));
          assert.ok(!(await decisions()).some((t) => t.includes("Work Mac")));
          await page.shot("host-needs-update", { force: true });
          await page.viewport(390, 844, true);
          await q(`document.querySelector('#app').dataset.sheet = 'list'`);
          await page.shot("host-needs-update-390", { force: true });
          await page.viewport(1440, 1000);
          await q(`document.querySelector('#app').dataset.sheet = ''`);
          await control("projects", [{ id: "legacy-1", name: "Legacy project", cwd: "/tmp", notice: { questions: 2 }, activity: {} }]);
          await control("restart", 2);
          await page.reload(); // "needs update" ends the tunnel for good, as in remote-hosts-e2e
          await page.waitFor(group(ids.work, "online"), "older host online");
          await page.waitFor(`${groupText(ids.work)}.includes('Legacy project')`, "older host project");
          assert.ok((await decisions()).some((t) => t.includes("2 questions") && t.includes("Work Mac")));

          // 35: Forget host from the group menu removes the group and its items at once
          await q(`window.confirm = () => true`);
          await menuItem(ids.work, "Forget host");
          await page.waitFor(`!document.querySelector('[data-host-group="${ids.work}"]')`, "Work Mac group gone");
          assert.ok(!(await decisions()).some((t) => t.includes("Work Mac")));
          assert.equal(await q(`document.querySelectorAll('[data-host-group]').length`), 2);
          assert.ok(!(await q(`document.querySelector('#crumbs').innerText.includes('Legacy')`)));
        } finally {
          peer.disconnect();
          await ended;
        }
        await page.shot("after-forget", { force: true });

        // 50: a revoked host leaves the open chat for an available host
        await openProject("home");
        await expect("44 on a Home Mac chat", `document.querySelector('#crumbs').innerText.startsWith('Home Mac')`);
        const deviceId = await q(`(async()=> (await (await import('/inbox-wire/store.js')).get('inbox-device:${ids.home}')).id)()`);
        await home.rpc({ action: "remote-revoke", deviceId, confirm: deviceId });
        await page.waitFor(group(ids.home, "revoked"), "Home Mac revoked");
        await expect("44 a revoked host leaves the open chat", onHost("local"));
        await page.shot("after-revoke", { force: true });
        // 56: an Appearance changed while the change stream was down shows after the reconnect
        await home.stopHost();
        const uiFile = join(home.home, "ui.json");
        writeFileSync(uiFile, JSON.stringify({ ...JSON.parse(readFileSync(uiFile, "utf8")), theme: "midnight" }));
        home.startHost();
        await home.waitHost();
        followed.push({
          label: "56 the reconnect rereads Appearance changed while the stream was down",
          ok: await homePage.waitFor(`document.documentElement.dataset.theme === 'midnight'`, "look after reconnect", 40).then(
            () => true,
            () => false,
          ),
        });
        writeFileSync(join(local.artifacts, "follow-host.json"), JSON.stringify(followed, null, 2) + "\n");
        assert.deepEqual(
          followed.filter((item) => !item.ok),
          [],
          "every follow-host case, after the revoke",
        );
        local.result.httpErrors = local.result.httpErrors.filter((e) => !e.url.endsWith("/changes"));
        // Check 56 restarts Home Mac under its open page, whose change stream is refused once while the host comes back.
        home.result.httpErrors = home.result.httpErrors.filter((e) => !e.url.endsWith("/changes"));
      });
      assert.equal(work.result.status, "passed", work.result.failure);
    });
    assert.equal(home.result.status, "passed", home.result.failure);
  });
} finally {
  await relay.close();
}
