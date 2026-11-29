// The host `ui` document (theme, font, animations, hotkeys, panels, status line and its items) through `ui-get` / `ui-set`, followed on host topic `ui`.
// Display settings live on the local host, the one serving this page, and never follow the open chat; `toolSummaries` belongs to the open
// chat's host. localStorage keeps the last local copy only as the pre-paint cache (theme.js) and for a page that cannot reach the host.
import { setOverrides } from "./hotkeys.js";
import { emit, fail, on, state } from "./state.js";

/** `local` serves this page; `host()` is the open chat's host. */
export function mountUi(local, host) {
  const DEFAULT_UI = {
    theme: "claude",
    font: "jetbrains-mono",
    chatTextSize: "default",
    chatTextPercent: 100,
    animations: "subtle",
    hotkeys: {},
    panels: { list: true, context: true, hostAgent: false },
    statusLine: true,
    showThinking: true,
    toolSummaries: { enabled: false, model: null },
    statusItems: ["activity", "model", "thinking", "context", "cost", "limits", "spacer", "machine", "connection", "hints"].map((id) => ({
      id,
      enabled: true,
    })),
  };

  function cached() {
    try {
      return JSON.parse(localStorage.getItem(window.piUi2Boot.cacheKey()) || "null");
    } catch {
      return null;
    }
  }
  function normalize(ui) {
    return {
      ...DEFAULT_UI,
      ...(ui ?? {}),
      panels: { ...DEFAULT_UI.panels, ...(ui?.panels ?? {}) },
      hotkeys: { ...(ui?.hotkeys ?? {}) },
      toolSummaries: { ...DEFAULT_UI.toolSummaries, ...(ui?.toolSummaries ?? {}) },
      // A cache from before the field, or from an older host, draws today's bar.
      statusItems: Array.isArray(ui?.statusItems) ? ui.statusItems : DEFAULT_UI.statusItems,
    };
  }
  /** A remote host's answer is data: anything but a flag and a `provider/model` string is dropped. */
  function remoteSummaries(ui) {
    const { enabled, model } = ui?.toolSummaries ?? {};
    return {
      enabled: enabled === true,
      model: typeof model === "string" && model.length <= 200 && /^[^/]+\/.+$/.test(model) ? model : null,
    };
  }
  const away = () => host() !== local;
  let display = null, // this machine's document
    summaries = null; // the open chat's host's tool summaries while it is another host; null before they are read
  let chatDisplay = "";

  /** Paints what the page shows: this machine's display settings, and the open chat's host's tool summaries. */
  function apply({ repaint }) {
    if (!display) return;
    const ui = { ...display, toolSummaries: away() ? (summaries ?? DEFAULT_UI.toolSummaries) : display.toolSummaries };
    state.ui = ui;
    if (repaint) {
      try {
        localStorage.setItem(window.piUi2Boot.cacheKey(), JSON.stringify(display)); // also the pre-paint cache read by theme.js
      } catch {}
      window.piUi2Boot.apply(display);
      const app = document.querySelector("#app");
      app.dataset.list = ui.panels.list ? "1" : "0";
      app.dataset.context = ui.panels.context ? "1" : "0";
      app.dataset.statusline = ui.statusLine ? "1" : "0";
      setOverrides(ui.hotkeys);
    }
    emit("ui", ui);
    const shown = JSON.stringify([ui.showThinking, ui.toolSummaries]);
    if (shown !== chatDisplay) {
      chatDisplay = shown;
      emit("chat-display", ui); // transcripts redraw; turning summaries on needs a read, since the host hides them while off
    }
  }

  /** Reads the settings a host notice is about: this machine's document, or the open chat's host's tool summaries. A notice that arrives
   * while this page still has writes queued is left to the last write's answer, which carries the host's full settings. */
  async function loadUi(source = local) {
    if (source === local) {
      if (!queued) await readDisplay();
    } else if (source === host()) await readSummaries();
  }
  let displayReads = 0; // a read that a newer read or a write has overtaken must not land
  async function readDisplay() {
    const mine = ++displayReads;
    const result = await local.call("ui-get").catch((error) => {
      fail(error);
      return null;
    });
    if (mine !== displayReads) return;
    if (result) {
      state.uiRevision = result.revision;
      display = normalize(result.ui);
      apply({ repaint: true });
    } else if (!display) {
      display = normalize(cached());
      apply({ repaint: true });
    }
  }
  let reads = 0; // only the newest read lands: A → B → A must not end on the first read of A
  async function readSummaries() {
    const target = host(),
      mine = ++reads;
    if (target === local) {
      summaries = null;
      return apply({ repaint: false });
    }
    const result = await target.call("ui-get").catch((error) => {
      fail(error);
      return null;
    });
    if (!result || target !== host() || mine !== reads) return;
    summaries = remoteSummaries(result.ui);
    apply({ repaint: false });
  }
  let writing = Promise.resolve(),
    queued = 0,
    summaryWriting = Promise.resolve();
  /** Applies the patch at once, then writes it: display settings to this machine, tool summaries to the open chat's host. A stale
   * revision re-reads and retries once. Resolves true when the host kept it. While later writes wait, the page keeps its own copy: the
   * host's answer predates them and would undo them. */
  function setUi(patch) {
    const { toolSummaries, ...rest } = patch;
    const remote = toolSummaries && away() ? host() : null;
    display = normalize({
      ...display,
      ...rest,
      panels: { ...display.panels, ...(rest.panels ?? {}) },
      toolSummaries: { ...display.toolSummaries, ...(remote ? {} : (toolSummaries ?? {})) },
    });
    if (remote) summaries = { ...(summaries ?? DEFAULT_UI.toolSummaries), ...toolSummaries };
    apply({ repaint: true });
    const written = [];
    if (Object.keys(rest).length || (toolSummaries && !remote)) written.push(writeDisplay(remote ? rest : patch));
    if (remote) written.push(writeSummaries(remote, toolSummaries));
    return Promise.all(written).then((results) => results.every(Boolean));
  }
  function writeDisplay(patch) {
    queued++;
    displayReads++;
    const done = writing.then(async () => {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const result = await local.call("ui-set", { revision: state.uiRevision, patch });
          state.uiRevision = result.revision;
          if (queued === 1) {
            display = normalize(result.ui);
            apply({ repaint: true });
          }
          return true;
        } catch (error) {
          if (attempt || !/revision/i.test(error.message)) {
            fail(error);
            await readDisplay(); // show what the host kept, not the refused change
            return false;
          }
          state.uiRevision = (await local.call("ui-get")).revision;
        }
      }
    });
    writing = done.catch(() => false).finally(() => queued--);
    return done;
  }
  /** Tool summaries are written to the host that was open when they changed, whichever host is open when the write runs. */
  function writeSummaries(target, patch) {
    const done = summaryWriting.then(async () => {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const { revision } = await target.call("ui-get");
          const result = await target.call("ui-set", { revision, patch: { toolSummaries: patch } });
          if (target === host()) {
            summaries = remoteSummaries(result.ui);
            apply({ repaint: false });
          }
          return true;
        } catch (error) {
          if (attempt || !/revision/i.test(error.message)) {
            fail(error);
            if (target === host()) await readSummaries();
            return false;
          }
        }
      }
    });
    summaryWriting = done.catch(() => false);
    return done;
  }
  on("host", () => {
    summaries = null;
    apply({ repaint: false });
    void readSummaries();
  });
  // System theme follows the OS while the page is open.
  window.piUi2Boot.dark.addEventListener("change", () => state.ui && window.piUi2Boot.apply(state.ui));
  window.piUi2Boot.reduced.addEventListener("change", () => state.ui && window.piUi2Boot.apply(state.ui));

  return { DEFAULT_UI, loadUi, setUi };
}
