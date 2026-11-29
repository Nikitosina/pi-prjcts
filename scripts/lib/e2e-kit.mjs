// Shared harness for the fake-model E2Es (private HOME, owned host on a private socket, local fake model, raw-CDP Chrome).
// Used by the MCP and plugin suites; older suites keep their inline copies. Never reaches real providers, CI or trackers.
// PI_PROJECTS_CORE (default: the working directory) is the core checkout whose host is started; artifacts always go under the working directory, so a plugin repository can run its suites against a core checkout.
import { spawn, execFileSync } from "node:child_process";
import { createServer, request } from "node:http";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, realpathSync, writeFileSync, createWriteStream } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";

const chunk = (delta, finish) =>
  `data: ${JSON.stringify({ id: "fake", object: "chat.completion.chunk", created: 0, model: "fake-model", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
// Old scripts delegate with `projects_delegate {role, task}`; the coordinator now has the `agents` tool.
const modern = (name, args) =>
  name === "projects_delegate"
    ? [
        "agents",
        {
          action: "spawn",
          role: args.role ?? "worker",
          brief: args.task,
          title: args.title ?? String(args.task).slice(0, 40),
          ...(args.role && args.role !== "worker" ? {} : { acceptance: args.acceptance ?? ["done"] }),
          requestId: args.requestId ?? randomUUID(),
          ...(args.branch ? { branch: args.branch } : {}),
          ...(args.ref ? { readRef: args.ref } : {}),
          ...(args.workspaceScopeId ? { scopeId: args.workspaceScopeId } : {}),
        },
      ]
    : name === "projects_worker_control"
      ? ["agents", { action: "send", id: args.threadId, message: args.text, followUp: true, ...(args.ref ? { readRef: args.ref } : {}) }]
      : name === "projects_delegate_child"
        ? [
            "subagent",
            {
              role: args.role === "worker" ? "verifier" : args.role,
              ...(args.role === "reviewer" ? { kind: "full" } : {}),
              task: args.task,
            },
          ]
        : [name, args];
export const call = (name, args) =>
  ([name, args] = modern(name, args)) &&
  chunk(
    {
      role: "assistant",
      tool_calls: [{ index: 0, id: randomUUID(), type: "function", function: { name, arguments: JSON.stringify(args) } }],
    },
    null,
  ) +
    chunk({}, "tool_calls") +
    "data: [DONE]\n\n";
export const say = (value) => chunk({ role: "assistant", content: value }, null) + chunk({}, "stop") + "data: [DONE]\n\n";
const contentText = (content) =>
  typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content.map((part) => part.text ?? "").join("")
      : JSON.stringify(content ?? "");
export { delay, randomUUID };

/** Poll `fn` until it returns something truthy (returns that value) or `timeout` ms pass (throws `Timed out: <description>`). Cheap probes only: the default interval is 25 ms. */
export async function waitFor(fn, description = "condition", { timeout = 30000, interval = 25 } = {}) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() >= deadline) throw Error(`Timed out: ${description}`);
    await delay(interval);
  }
}
/** Screenshots that no assertion reads are only written when E2E_SHOTS=1. */
export const shotsEnabled = () => process.env.E2E_SHOTS === "1";
/** E2E_VIDEO=1 records the page as `video.mp4` in the artifacts (needs ffmpeg on PATH); proof media only, no assertion reads it. A page
 * opened with `{ video: "segment" }` records only between `page.screencast(true)` and `page.screencast(false)`. */
const videoEnabled = () => process.env.E2E_VIDEO === "1";

/** `handler({ role, user, results, tools, system, msgs })` returns a response string (say/call) or nothing (default: "DONE <role>"). */
export async function createKit(name, { env: extraEnv = {}, handler = () => undefined } = {}) {
  if (process.env.NODE_OPTIONS || process.env.PI_PACKAGE_DIR) throw Error("Clear runtime overrides first");
  const repo = process.cwd(),
    core = process.env.PI_PROJECTS_CORE || repo;
  const artifacts = join(repo, "artifacts", `${name}-${new Date().toISOString().replaceAll(":", "-")}`);
  const root = join(realpathSync(tmpdir()), `${name}-${randomUUID()}`);
  const dirs = {
    home: join(root, "home"),
    workspace: join(root, "workspace"),
    agentDir: join(root, "agent"),
    userHome: join(root, "userhome"),
  };
  for (const dir of [artifacts, root, ...Object.values(dirs)]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const result = { root, checks: [], calls: [], errors: [], httpErrors: [] };
  const redact = (text) => String(text).replace(/token=[^&#\s"]+/gi, "token=[redacted]");
  const kit = { repo, core, artifacts, root, ...dirs, result, delay, call, say, redact };
  kit.save = () => writeFileSync(join(artifacts, "report.json"), JSON.stringify(result, null, 2) + "\n", { mode: 0o600 });
  kit.check = (label, ok, detail) => {
    if (!ok) throw Error(`${label}: ${JSON.stringify(detail ?? null).slice(0, 3000)}`);
    result.checks.push(label);
  };
  kit.git = (dir, ...args) => execFileSync("/usr/bin/git", ["-C", dir, ...args], { encoding: "utf8" }).trim();
  kit.initRepo = (dir = dirs.workspace) => {
    kit.git(dir, "init", "-b", "main");
    kit.git(dir, "config", "user.email", "e2e@example.invalid");
    kit.git(dir, "config", "user.name", "E2E");
    writeFileSync(join(dir, "README.md"), "base\n");
    kit.git(dir, "add", ".");
    kit.git(dir, "commit", "-qm", "c1");
  };
  kit.waitFor = waitFor;
  kit.eventually = async (fn, description, tries = 600) => {
    for (let i = 0; i < tries * 4; i++) {
      const value = await fn();
      if (value) return value;
      await delay(25);
    }
    throw Error(description);
  };

  const model = createServer((req, res) => {
    req.setEncoding("utf8");
    let body = "";
    req.on("data", (part) => {
      body += part;
    });
    req.on("end", async () => {
      const input = JSON.parse(body),
        msgs = input.messages,
        tools = (input.tools ?? []).map((t) => t.function?.name).filter(Boolean);
      const systemText = contentText(msgs.find((m) => m.role === "system" || m.role === "developer")?.content);
      const role = tools.includes("agents")
        ? "coordinator"
        : systemText.includes("Review the pinned candidate")
          ? "reviewer"
          : tools.includes("job")
            ? "worker"
            : tools.includes("projects_verify_run")
              ? "verifier"
              : tools.includes("code_read")
                ? "scout"
                : tools.includes("bash")
                  ? "worker"
                  : "other";
      const lastUser = msgs.findLastIndex((m) => m.role === "user"),
        user = contentText(msgs[lastUser]?.content);
      const results = msgs
        .slice(lastUser + 1)
        .filter((m) => m.role === "tool")
        .map((m) => contentText(m.content));
      const system = contentText(msgs.find((m) => m.role === "system" || m.role === "developer")?.content);
      result.calls.push({
        at: Date.now(),
        model: input.model,
        url: req.url,
        role,
        user: user.slice(0, 3000),
        results: results.map((r) => r.slice(0, 4000)),
        resultLengths: results.map((r) => r.length),
        userLength: user.length,
        tools,
        system,
        reasoning: input.reasoning_effort ?? null,
      });
      const out = await handler({ role, model: input.model, user, results, tools, system, msgs, request: input });
      // Async iterables let browser tests hold a stream open until an interaction finishes.
      if (out?.[Symbol.asyncIterator]) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        for await (const part of out) res.write(part);
        return res.end();
      }
      // Objects can supply response headers for quota/reset tests, with either an error body or a stream.
      if (out !== null && typeof out === "object") {
        res.writeHead(out.status, { "content-type": out.stream ? "text/event-stream" : "application/json", ...out.headers });
        return res.end(out.stream ?? JSON.stringify(out.body));
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      if (out !== undefined) return res.end(out);
      res.end(say(role === "coordinator" && user.startsWith("[Durable work") ? "Noted report." : `DONE ${role}`));
    });
  });
  await new Promise((ok) => model.listen(0, "127.0.0.1", ok));
  writeFileSync(
    join(dirs.agentDir, "models.json"),
    JSON.stringify({
      providers: {
        fake: {
          baseUrl: `http://127.0.0.1:${model.address().port}/v1`,
          apiKey: "fake",
          api: "openai-completions",
          models: [{ id: "fake-model", name: "Fake", reasoning: false, input: ["text"], contextWindow: 128000, maxTokens: 4096 }],
        },
      },
    }),
  );
  kit.lastCall = (role, marker) => result.calls.findLast((c) => c.role === role && c.user.includes(marker));
  kit.toolResult = (role, marker) =>
    result.calls.findLast((c) => c.role === role && c.user.includes(marker) && c.results.length >= 1)?.results.at(-1) ?? "";

  const socket = join(
    tmpdir(),
    `pi-projects-${process.getuid?.() ?? "user"}-${createHash("sha256").update(dirs.home).digest("hex").slice(0, 12)}.sock`,
  );
  kit.hostEnv = {
    ...process.env,
    HOME: dirs.userHome,
    PI_PROJECTS_HOME: dirs.home,
    PI_PROJECTS_HOST: "1",
    PI_CODING_AGENT_DIR: dirs.agentDir,
    PI_OFFLINE: "1",
    ...extraEnv,
  };
  for (const key of Object.keys(kit.hostEnv)) if (key.startsWith("PI_SUBAGENT") || key === "PI_SESSION_FILE") delete kit.hostEnv[key];
  let host,
    hostEnded = false,
    hostExit,
    hostRun = 0;
  kit.startHost = () => {
    const log = createWriteStream(join(artifacts, `host-${++hostRun}.log`), { flags: "wx", mode: 0o600 });
    host = spawn(process.execPath, [join(core, "src/host.ts")], { cwd: core, env: kit.hostEnv, stdio: ["ignore", "pipe", "pipe"] });
    host.stdout.pipe(log);
    host.stderr.pipe(log);
    hostEnded = false;
    hostExit = new Promise((ok) =>
      host.once("exit", () => {
        hostEnded = true;
        ok();
      }),
    );
  };
  kit.rpc = (input) =>
    new Promise((resolve, reject) => {
      const req = request(
        {
          socketPath: socket,
          method: input ? "POST" : "GET",
          path: input ? "/api" : "/health",
          headers: input ? { "content-type": "application/json" } : {},
          timeout: 90000,
        },
        (res) => {
          res.setEncoding("utf8");
          let text = "";
          res.on("data", (part) => {
            text += part;
          });
          res.on("end", () => {
            try {
              const reply = JSON.parse(text);
              if (!reply.ok) throw Error(reply.error);
              resolve(reply.data);
            } catch (error) {
              reject(error);
            }
          });
        },
      );
      req.on("error", reject);
      req.end(input ? JSON.stringify(input) : undefined);
    });
  kit.rejects = async (input) => {
    try {
      await kit.rpc(input);
      return null;
    } catch (error) {
      return String(error.message ?? error);
    }
  };
  kit.waitHost = () =>
    kit.eventually(async () => {
      if (hostEnded) throw Error("Host exited");
      try {
        return (await kit.rpc()).pid === host.pid;
      } catch {
        return false;
      }
    }, "Owned host did not start");
  kit.stopHost = async () => {
    if (!hostEnded) {
      try {
        await kit.rpc({ action: "shutdown" });
      } catch {}
      await Promise.race([hostExit, delay(15000)]);
    }
    if (!hostEnded && host) host.kill("SIGKILL");
  };
  kit.restartHost = async () => {
    await kit.stopHost();
    kit.startHost();
    await kit.waitHost();
  };

  /** Composer attachments on disk: `{ scope, id, name }` for every file under `<project>/artifacts/<scope>/attachments/<id>/`. */
  kit.attachmentFiles = (projectId) => {
    const base = join(dirs.home, projectId, "artifacts"),
      found = [];
    for (const scope of existsSync(base) ? readdirSync(base, { withFileTypes: true }).filter((entry) => entry.isDirectory()) : [])
      try {
        for (const { name: id } of readdirSync(join(base, scope.name, "attachments"), { withFileTypes: true }).filter((entry) =>
          entry.isDirectory(),
        ))
          for (const name of readdirSync(join(base, scope.name, "attachments", id))) found.push({ scope: scope.name, id, name });
      } catch {}
    return found;
  };

  // Project helpers.
  kit.createProject = async (title, { grant = true, cwd = dirs.workspace } = {}) => {
    const project = await kit.rpc({
      action: "create",
      requestId: randomUUID(),
      name: title,
      cwd,
      objective: `Disposable ${name} fixture`,
      model: "fake/fake-model",
    });
    const id = project.id,
      settings = await kit.rpc({ action: "settings-snapshot", id });
    await kit.rpc({
      action: "settings-update",
      id,
      confirm: id,
      expectedRevision: settings.revision,
      changes: { models: { worker: "fake/fake-model", scout: "fake/fake-model", reviewer: "fake/fake-model" } },
    });
    if (grant) {
      const first = await kit.rpc({ action: "owner-setup-snapshot", id });
      await kit.rpc({ action: "workspace-quick-grant", id, confirm: id, expectedRevision: first.workspaceRevision });
    }
    return id;
  };
  kit.jobs = async (id) => (await kit.rpc({ action: "jobs-snapshot", id })).jobs;
  kit.settle = (id) =>
    kit.eventually(
      async () => {
        const view = await kit.rpc({ action: "show", id });
        return !view.chats.some((c) => c.busy) && !(await kit.jobs(id)).some((job) => job.status === "running");
      },
      "project did not go idle",
      1200,
    );
  kit.ask = async (id, text) => {
    const before = result.calls.length;
    await kit.rpc({ action: "message", id, text });
    // The turn must have started (a model call arrived or the chat is busy) before idle means done; bounded so a call-free reply still settles.
    await waitFor(
      async () => result.calls.length > before || (await kit.rpc({ action: "show", id })).chats.some((c) => c.busy),
      "turn start",
      { timeout: 1500, interval: 20 },
    ).catch(() => {});
    await kit.settle(id);
  };
  kit.updateSettings = async (id, changes) => {
    const settings = await kit.rpc({ action: "settings-snapshot", id });
    return kit.rpc({ action: "settings-update", id, confirm: id, expectedRevision: settings.revision, changes });
  };

  // Chrome over a pipe (CDP).
  let chrome,
    cdpEnded = false,
    cdpId = 0,
    buffer = "";
  const pending = new Map();
  const frames = [];
  const send = (method, params = {}, sessionId) =>
    new Promise((resolve, reject) => {
      const key = ++cdpId;
      const timer = setTimeout(() => {
        pending.delete(key);
        reject(Error(`CDP timeout: ${method}`));
      }, 15000);
      pending.set(key, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      chrome.stdio[3].write(JSON.stringify({ id: key, method, params, ...(sessionId ? { sessionId } : {}) }) + "\0");
    });
  kit.openPage = async (url, { video = "all", trustedSpki } = {}) => {
    const clog = createWriteStream(join(artifacts, "chrome.log"), { flags: "a", mode: 0o600 });
    chrome = spawn(
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      [
        "--headless",
        "--disable-gpu",
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-background-networking",
        `--user-data-dir=${join(root, "chrome-profile")}`,
        ...(trustedSpki ? [`--ignore-certificate-errors-spki-list=${trustedSpki}`] : []),
        "--remote-debugging-pipe",
        "about:blank",
      ],
      { stdio: ["ignore", "pipe", "pipe", "pipe", "pipe"] },
    );
    chrome.stdout.pipe(clog);
    chrome.stderr.pipe(clog);
    chrome.once("exit", () => {
      cdpEnded = true;
    });
    chrome.stdio[4].on("data", (part) => {
      buffer += part.toString();
      let end;
      while ((end = buffer.indexOf("\0")) >= 0) {
        const text = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        if (!text) continue;
        const msg = JSON.parse(text);
        if (msg.id) {
          const p = pending.get(msg.id);
          if (p) {
            pending.delete(msg.id);
            msg.error ? p.reject(Error(JSON.stringify(msg.error))) : p.resolve(msg.result);
          }
        } else if (msg.method === "Page.screencastFrame") {
          const file = join(artifacts, "frames", `${String(frames.length).padStart(5, "0")}.jpg`);
          writeFileSync(file, Buffer.from(msg.params.data, "base64"));
          frames.push({ file, at: msg.params.metadata.timestamp });
          send("Page.screencastFrameAck", { sessionId: msg.params.sessionId }, msg.sessionId).catch(() => {});
        } else if (msg.method === "Runtime.exceptionThrown")
          result.errors.push(redact(msg.params.exceptionDetails.exception?.description ?? msg.params.exceptionDetails.text));
        else if (msg.method === "Log.entryAdded" && msg.params.entry.level === "error") result.errors.push(redact(msg.params.entry.text));
        else if (msg.method === "Network.responseReceived" && msg.params.response.status >= 400) {
          const u = new URL(msg.params.response.url);
          result.httpErrors.push({ url: u.origin + u.pathname, status: msg.params.response.status });
        }
      }
    });
    return newTab(url, video);
  };
  async function newTab(url, video) {
    const { targetId } = await send("Target.createTarget", { url: "about:blank" });
    const { sessionId: s } = await send("Target.attachToTarget", { targetId, flatten: true });
    for (const method of ["Runtime.enable", "Log.enable", "Network.enable", "Page.enable"]) await send(method, {}, s);
    await send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false }, s);
    // Started on the blank page: during a navigation Chrome refuses it as not attached to an active page.
    if (videoEnabled()) mkdirSync(join(artifacts, "frames"), { recursive: true });
    if (videoEnabled() && video === "all") await send("Page.startScreencast", { format: "jpeg", quality: 70 }, s);
    await send("Page.navigate", { url }, s);
    const page = {
      newTab: (url) => newTab(url, video),
      close: () => send("Target.closeTarget", { targetId }),
      evaluate: async (expression) => {
        const r = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }, s);
        if (r.exceptionDetails) throw Error(r.exceptionDetails.text + " " + (r.exceptionDetails.exception?.description ?? ""));
        return r.result.value;
      },
      shot: async (label, { force = false } = {}) => {
        if (!force && !shotsEnabled()) return;
        const image = await send("Page.captureScreenshot", { format: "png", captureBeyondViewport: true }, s);
        writeFileSync(join(artifacts, `${label}.png`), Buffer.from(image.data, "base64"), { mode: 0o600 });
      },
      navigate: (next) => send("Page.navigate", { url: next }, s),
      reload: () => send("Page.reload", {}, s),
      viewport: (width, height, mobile = false) =>
        send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: mobile ? 2 : 1, mobile }, s),
      screencast: async (on) => {
        if (videoEnabled() && video === "segment")
          await send(on ? "Page.startScreencast" : "Page.stopScreencast", on ? { format: "jpeg", quality: 70 } : {}, s);
      },
      /** Raw CDP call on this page (trusted input: Input.insertText, Input.dispatchKeyEvent). */
      cdp: (method, params = {}) => send(method, params, s),
    };
    page.waitFor = async (expression, label, tries = 240) => {
      for (let i = 0; i < tries * 2.5; i++) {
        if (
          await page.evaluate(expression).catch((error) => {
            if (i > 100) throw error;
            return false;
          })
        )
          return;
        await delay(100);
      }
      throw Error(`Timed out waiting for ${label}`);
    };
    return page;
  }
  /** The inbox at `/` with a project selected (optionally one of its chats), in the owned host's browser UI. */
  kit.webUrl = async (id, chatId) => {
    const web = await kit.rpc({ action: "web" });
    const url = new URL(web.url);
    url.searchParams.set("project", id);
    if (chatId && chatId !== "main") url.searchParams.set("chat", chatId);
    return url.toString();
  };

  kit.run = async (body) => {
    kit.startHost();
    try {
      await kit.waitHost();
      await body(kit);
      result.errors = result.errors.filter((e) => !/Failed to load resource/.test(e));
      result.httpErrors = result.httpErrors.filter((e) => !e.url.endsWith("/api"));
      kit.check("no browser errors", !result.errors.length && !result.httpErrors.length, result.errors.concat(result.httpErrors));
      result.status = "passed";
    } catch (error) {
      result.status = "failed";
      result.failure = redact(error?.stack ?? error);
    } finally {
      if (chrome && !cdpEnded) {
        try {
          await send("Browser.close");
        } catch {}
        for (let i = 0; i < 50 && !cdpEnded; i++) await delay(20);
        if (!cdpEnded) chrome.kill("SIGTERM");
      }
      // Chrome's updater inherits its output pipes and can outlive it; open pipes would keep this script alive until the runner's timeout.
      for (const stream of chrome?.stdio ?? []) stream?.destroy();
      if (frames.length > 1) encodeVideo(frames, artifacts);
      await kit.stopHost().catch(() => host?.kill("SIGKILL"));
      model.closeAllConnections();
      model.close();
      kit.save();
    }
    console.log(
      JSON.stringify({ status: result.status, checks: result.checks.length, failure: result.failure, artifact: artifacts }, null, 2),
    );
    if (result.status !== "passed") process.exitCode = 1;
  };
  return kit;
}

/** Screencast frames to `video.mp4`: each frame lasts until the next one, as the page changed; sizes differ across viewports, so they are padded. */
function encodeVideo(frames, artifacts) {
  const list = frames.map((frame, index) => {
    const next = frames[index + 1]?.at ?? frame.at + 1;
    return `file '${frame.file}'\nduration ${Math.min(Math.max(next - frame.at, 0.04), 3).toFixed(3)}`;
  });
  const listFile = join(artifacts, "frames", "list.txt");
  writeFileSync(listFile, `${list.join("\n")}\nfile '${frames.at(-1).file}'\n`);
  try {
    execFileSync(
      "ffmpeg",
      [
        ...["-y", "-loglevel", "error", "-f", "concat", "-safe", "0", "-i", listFile],
        ...["-vf", "scale=1440:1000:force_original_aspect_ratio=decrease,pad=1440:1000:(ow-iw)/2:(oh-ih)/2,format=yuv420p"],
        ...["-r", "25", "-c:v", "libx264", join(artifacts, "video.mp4")],
      ],
      { stdio: "inherit" },
    );
  } catch (error) {
    console.error(`video not written: ${error.message}`);
  }
}
