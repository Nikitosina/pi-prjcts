import { localHost, pairingEntry } from "./api.js";
import { forgetGroup, groups, openHost } from "./hosts.js";
import { emit, fail } from "./state.js";

const inbox = () => location.hostname === "127.0.0.1";
/** Remote hosts saved in the local home; none outside the local inbox (the relay PWA serves one host). */
export async function savedHosts() {
  if (!inbox()) return [];
  return localHost.call("inbox-hosts").catch((error) => (console.warn(error), []));
}
/** The open chat's host in the header of Settings or the Host agent (`view`). Picking another host opens its first project in place. */
export async function hostSwitcher(container, view) {
  if (!inbox()) return;
  const entries = await localHost.call("inbox-hosts");
  if (!entries.length || !container.isConnected) return;
  const picker = document.createElement("select");
  picker.className = "host-picker";
  picker.setAttribute("aria-label", "Host");
  picker.append(new Option("This machine", ""));
  for (const entry of entries) picker.append(new Option(entry.name, entry.hostId));
  picker.value = openHost().hostId ?? "";
  picker.onchange = () => {
    const group = groups.find((item) => (item.entry?.hostId ?? "") === picker.value);
    if (group) emit("open-host", { group, view });
  };
  container.hidden = false;
  container.replaceChildren(picker);
}
/** Every host picker shows the open chat's host again: after a switch, or a switch that did not happen. */
export function paintHostPickers() {
  for (const picker of document.querySelectorAll("select.host-picker")) picker.value = openHost().hostId ?? "";
}

let menu = null;
export const hostMenuOpen = () => !!menu;
export function closeHostMenu() {
  menu?.remove();
  menu = null;
  removeEventListener("pointerdown", outside, true);
}
function outside(event) {
  if (!menu?.contains(event.target) && !event.target.closest?.("[data-host-menu]")) closeHostMenu();
}
/** A host group's menu in the sidebar: its Settings and Host agent, and Forget host for a remote host. */
export function openHostMenu({ group, button }) {
  const again = menu?.dataset.for === group.key;
  closeHostMenu();
  if (again) return;
  menu = document.createElement("div");
  menu.className = "host-menu";
  menu.setAttribute("role", "menu");
  menu.setAttribute("aria-label", `${group.name} actions`);
  menu.dataset.for = group.key;
  const item = (label, run, danger = false) => {
    const node = document.createElement("button");
    node.type = "button";
    node.setAttribute("role", "menuitem");
    node.textContent = label;
    if (danger) node.className = "danger";
    node.onclick = run;
    menu.append(node);
  };
  item(`New project on ${group.name}`, () => {
    closeHostMenu();
    emit("new-project", { group });
  });
  for (const [label, view] of [
    ["Settings", "settings"],
    ["Host agent", "agent"],
  ])
    item(label, () => {
      closeHostMenu();
      emit("open-host", { group, view });
    });
  if (group.entry)
    item(
      "Forget host…",
      async () => {
        closeHostMenu();
        if (!confirm(`Forget ${group.name} on this machine?`)) return;
        try {
          await forgetGroup(group); // a selected project of that host gives way to the first one still listed (app.js)
        } catch (error) {
          fail(error);
        }
      },
      true,
    );
  document.body.append(menu);
  const rect = button.getBoundingClientRect();
  menu.style.top = `${Math.min(innerHeight - menu.offsetHeight - 8, rect.bottom + 4)}px`;
  menu.style.left = `${Math.max(8, Math.min(innerWidth - menu.offsetWidth - 8, rect.right - menu.offsetWidth))}px`;
  addEventListener("pointerdown", outside, true);
  menu.querySelector("button").focus();
}
export function addHostControl(container) {
  if (!inbox()) return;
  const form = document.createElement("form");
  const input = document.createElement("input");
  input.type = "password";
  input.autocomplete = "off";
  input.placeholder = "Paste pairing link";
  input.setAttribute("aria-label", "Host pairing link");
  input.required = true;
  const button = document.createElement("button");
  button.dataset.addHost = "";
  button.textContent = "Add host";
  const error = document.createElement("p");
  error.setAttribute("role", "alert");
  form.append(input, button, error);
  container.append(form);
  form.onsubmit = async (event) => {
    event.preventDefault();
    const link = input.value;
    input.value = "";
    // The new local document receives the updated CSP. Its opener hands over the code in memory, never via a URL or storage.
    const child = window.open("about:blank", "_blank", "popup,width=460,height=240");
    if (!child) {
      error.textContent = "Allow the local pairing window and try again.";
      return;
    }
    try {
      const { entry, pair } = await pairingEntry(link);
      button.disabled = true;
      error.textContent = "";
      await navigator.locks.request(`pair:${entry.hostId}`, async () => {
        if ((await localHost.call("inbox-hosts")).some((host) => host.hostId === entry.hostId))
          throw Error("Already paired. Forget this host before pairing again.");
        const page = await localHost.authorizedFetch("/inbox/pair-window", { method: "POST", body: entry.relayOrigin });
        if (!page.ok) throw Error("Could not open pairing window.");
        const path = await page.text();
        const identity = await new Promise((resolve, reject) => {
          const timeout = setTimeout(() => finish(), 30000);
          function finish(identity) {
            clearTimeout(timeout);
            removeEventListener("message", receive);
            if (identity) resolve(identity);
            else reject(Error("Pairing failed. Use a fresh pairing link."));
          }
          function receive(e) {
            if (e.origin !== location.origin || e.source !== child) return;
            if (e.data === "ready") child.postMessage({ entry, pair }, location.origin);
            else finish(e.data?.identity);
          }
          addEventListener("message", receive);
          child.location.replace(path);
        });
        const { saveDevice, forgetDevice } = await import("./remote-client.js");
        await saveDevice(entry.hostId, identity);
        try {
          await localHost.call("inbox-host-add", entry);
        } catch (error) {
          // The write may have landed. Never replay it or discard the only key for a committed pairing.
          const hosts = await localHost.call("inbox-hosts").catch(() => null);
          if (!hosts) throw Error("Result unknown, check after reconnecting.");
          if (!hosts.some((host) => host.hostId === entry.hostId && host.relayOrigin === entry.relayOrigin)) {
            await forgetDevice(entry.hostId);
            throw error;
          }
        }
      });
      const url = new URL(location.href);
      url.searchParams.delete("panel");
      location.assign(url);
    } catch (problem) {
      error.textContent = problem.message;
    } finally {
      button.disabled = false;
      child.close();
    }
  };
}
