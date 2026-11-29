// Runs before first paint (a blocking classic script; the CSP forbids inline scripts). Applies the last known theme, font, chat text size and animation
// level from this browser's cache of the host `ui` document. The host document stays the source.
(() => {
  const root = document.documentElement,
    dark = matchMedia("(prefers-color-scheme: dark)"),
    reduced = matchMedia("(prefers-reduced-motion: reduce)");
  // Relay hosts share one origin (`/h/<hostId>/`), so each keeps its own copy; the loopback page keeps the plain key.
  const cacheKey = () => {
    const relayHost = /^\/h\/([A-Za-z0-9_-]{43})\/$/.exec(location.pathname)?.[1];
    return relayHost ? `pi-relay:${relayHost}:pi-ui2-ui` : "pi-ui2-ui";
  };
  let cached = {};
  try {
    cached = JSON.parse(localStorage.getItem(cacheKey()) || "{}") || {};
  } catch {}
  const apply = (ui) => {
    const theme = ["claude", "midnight", "light", "system"].includes(ui.theme) ? ui.theme : "claude";
    root.dataset.themePref = theme;
    root.dataset.theme = theme === "system" ? (dark.matches ? "claude" : "light") : theme;
    root.dataset.font = ["jetbrains-mono", "system-sans", "system-mono"].includes(ui.font) ? ui.font : "jetbrains-mono";
    const percent =
      Number.isInteger(ui.chatTextPercent) && ui.chatTextPercent >= 50 && ui.chatTextPercent <= 200 ? ui.chatTextPercent : 100;
    root.dataset.chatSize = ["small", "default", "large", "custom"].includes(ui.chatTextSize) ? ui.chatTextSize : "default";
    if (root.dataset.chatSize === "custom") root.style.setProperty("--chat-scale", String(percent / 100));
    else root.style.removeProperty("--chat-scale");
    const level = ["off", "subtle", "full"].includes(ui.animations) ? ui.animations : "subtle";
    root.dataset.motion = reduced.matches ? "off" : level;
  };
  apply(cached);
  window.piUi2Boot = { apply, cacheKey, dark, reduced };
})();
