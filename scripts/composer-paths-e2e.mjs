// Browser E2E: a file URL dropped or pasted into the composer becomes a plain path at the caret; a File (picker, drop, paste) becomes an upload chip
// that goes with the message. Chrome cannot be handed a real Finder drag, so every transfer here is a synthetic DataTransfer; what Finder really supplies is a manual check.
// Failure cases: composer-paths-failures.md (P: paths, A: attachments). Artifact: artifacts/composer-paths-<time>/ (screenshots with E2E_SHOTS=1, video with E2E_VIDEO=1).
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { deflateSync } from "node:zlib";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { call, createKit, say } from "./lib/e2e-kit.mjs";

const model = { reads: [] };
const kit = await createKit("composer-paths", {
  handler: ({ user, results }) => {
    // READ-ATTACH: the coordinator reads the first attachment named in its message block, the way a real one would.
    const ref = /artifact:([0-9a-f-]{36})\/(attachments\/[^\n]+)$/m.exec(user);
    if (/READ-ATTACH/.test(user) && ref && !results.length) return call("projects_artifact_read", { threadId: ref[1], path: ref[2] });
    if (results.length) model.reads.push(results[0]);
    return say(`ACK ${user.slice(0, 80)}`);
  },
});
const { check, rpc } = kit;
kit.initRepo();

const folder = join(mkdtempSync(join(tmpdir(), "composer-paths-")), "Мои файлы #1");
mkdirSync(folder, { recursive: true });
const target = join(folder, "отчёт 100%.txt");
writeFileSync(target, "private contents never read by the page");
const targetUrl = pathToFileURL(target).href;

const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc = (bytes) => ~bytes.reduce((c, b) => crcTable[(c ^ b) & 255] ^ (c >>> 8), 0xffffffff) >>> 0;
function png(width, height) {
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]),
      head = Buffer.alloc(4),
      tail = Buffer.alloc(4);
    head.writeUInt32BE(data.length);
    tail.writeUInt32BE(crc(body));
    return Buffer.concat([head, body, tail]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8);
  const rows = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++)
      rows.set([40 + (x * 180) / width, 90 + (y * 120) / height, 220 - (x * 100) / width], y * (width * 3 + 1) + 1 + x * 3);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(rows)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

await kit.run(async () => {
  const id = await kit.createProject("Paths");
  const page = await kit.openPage(await kit.webUrl(id), { video: "segment" });
  const ev = page.evaluate;
  await page.waitFor(`document.body.dataset.ready === "1" && !!document.querySelector('#composer-input')`, "composer");
  const baseHelpers = `(() => {
    window.__reads = [];
    for (const name of ["text", "arrayBuffer", "stream", "slice"]) {
      const original = Blob.prototype[name];
      Blob.prototype[name] = function (...args) { if (this instanceof File) window.__reads.push(name); return original.apply(this, args); };
    }
      for (const name of ["readAsText", "readAsArrayBuffer", "readAsDataURL", "readAsBinaryString"]) {
      const original = FileReader.prototype[name];
      FileReader.prototype[name] = function (...args) { window.__reads.push(name); return original.apply(this, args); };
    }
    window.__send = (kind, data, name) => {
      const box = document.querySelector('#composer-input');
      const dt = new DataTransfer();
      for (const [type, value] of Object.entries(data)) dt.setData(type, value);
      if (name) dt.items.add(new File(["secret"], name, { type: "text/plain" }));
      const event = kind === "paste" ? new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true })
        : new DragEvent(kind, { dataTransfer: dt, bubbles: true, cancelable: true });
      box.dispatchEvent(event);
      return { prevented: event.defaultPrevented, value: box.value, start: box.selectionStart, end: box.selectionEnd };
    };
    window.__draft = (value, start, end = start) => {
      const box = document.querySelector('#composer-input');
      box.focus(); box.value = value; box.dispatchEvent(new Event('input')); box.setSelectionRange(start, end);
    };
    window.__remove = (index) => document.querySelectorAll('#attach-tray .attach-remove')[index].click();
    window.__toast = () => [...document.querySelectorAll('#toasts .toast')].map((n) => n.innerText).join('|');
  })()`;
  await ev(baseHelpers);
  const messagesBefore = (await rpc({ action: "show", id })).messages.length;

  await ev(`__draft("before  after", 7)`);
  const dropped = await ev(`__send("drop", { "text/uri-list": ${JSON.stringify(targetUrl)} })`);
  check("P1/P2/P7 drop inserts the decoded plain path at the caret", dropped.value === `before ${target} after`, dropped);
  check("P7 caret ends after the inserted path", dropped.start === 7 + target.length && dropped.end === dropped.start, dropped);
  check("P4 the drop is handled (no navigation to the file)", dropped.prevented);
  await page.shot("01-drop-path");

  await ev(`__draft("keep this draft", 4, 9)`);
  const pasted = await ev(`__send("paste", { "text/uri-list": ${JSON.stringify(targetUrl)}, "text/plain": "отчёт 100%.txt" })`);
  check("P5/P7 paste replaces the selection with the path, not the basename", pasted.value === `keep${target} draft`, pasted);

  await ev(`__draft("two files: ", 11)`);
  const many = await ev(`__send("drop", { "text/uri-list": ${JSON.stringify(`${targetUrl}\r\nfile:///tmp/second%20file.txt\r\n`)} })`);
  check("P11 several files go on their own lines", many.value === `two files: ${target}\n/tmp/second file.txt`, many);

  await ev(`__draft("draft stays", 5)`);
  const attached = await ev(`__send("drop", { "text/uri-list": ${JSON.stringify(targetUrl)} }, "отчёт 100%.txt")`);
  check(
    "A1 a File (even next to a file URL) leaves the draft and caret alone and is not a path",
    attached.value === "draft stays" && attached.start === 5 && attached.prevented,
    attached,
  );
  check("A1 the old Copy as Pathname note is gone", !/Copy as Pathname/.test(await ev(`__toast()`)));
  await page.waitFor(
    `document.querySelectorAll('#attach-tray .attach-chip[data-state="ready"]').length === 1`,
    "A1 dropped File is a ready chip",
  );
  await ev(`__remove(0)`);
  await ev(`__draft("paste stays", 4)`);
  const nameOnly = await ev(`__send("paste", { "text/plain": "отчёт 100%.txt" }, "отчёт 100%.txt")`);
  check("A5 a pasted file inserts no basename", nameOnly.value === "paste stays" && nameOnly.prevented, nameOnly);
  await page.waitFor(`document.querySelectorAll('#attach-tray .attach-chip[data-state="ready"]').length === 1`, "A5 pasted File is a chip");
  await ev(`__remove(0)`);
  // A5: a clipboard that carries a File and its path or file URL as text attaches the File; the path is not typed.
  await ev(`__draft("paste stays", 4)`);
  const urlText = await ev(`__send("paste", { "text/plain": "file:///tmp/dup%20x.txt\\n/tmp/dup x.txt" }, "dup x.txt")`);
  check("A5 a file pasted with its path as text inserts no path", urlText.value === "paste stays" && urlText.prevented, urlText);
  const chipCount = (state) => `document.querySelectorAll('#attach-tray .attach-chip${state ? `[data-state="${state}"]` : ""}').length`;
  await page.waitFor(`${chipCount("ready")} === 1`, "A5 the file pasted with its path is a chip");
  const winPath = await ev(`__send("paste", { "text/plain": "C:\\\\tmp\\\\plan%20A.pdf" }, "plan%20A.pdf")`);
  check("A18 a Windows path or a literal %20 name still attaches the File", winPath.prevented && winPath.value === "paste stays", winPath);
  await page.waitFor(`${chipCount("ready")} === 2`, "A18 the second file is a chip");
  await ev(`__remove(1)`);
  // A6: the same file picked twice is one attachment, so the message never carries a repeated id.
  await ev(`__send("paste", {}, "dup x.txt")`);
  await page.waitFor(`${chipCount("uploading")} === 0`, "A6 the second copy settled");
  check("A6 the same file twice is one chip", (await ev(chipCount())) === 1, await ev(chipCount()));
  await ev(`__remove(0)`);

  await ev(`__draft("plain ", 6)`);
  const plain = await ev(`__send("paste", { "text/plain": ${JSON.stringify(target)} })`);
  check("P6 plain-text paste is left to the browser", !plain.prevented && plain.value === "plain ", plain);

  const link = await ev(`__send("drop", { "text/uri-list": "https://example.com/a" })`);
  check("P3 a web link is not turned into a path", !link.prevented && !link.value.includes("example.com"), link);

  await ev(`__draft("x".repeat(23990), 23990)`);
  const long = await ev(`__send("drop", { "text/uri-list": ${JSON.stringify(targetUrl)} })`);
  check("P12 an over-long insertion is refused, not cut", long.value.length === 23990, long.value.length);

  check("P9 no file contents were read", (await ev(`window.__reads`)).length === 0, await ev(`window.__reads`));
  check("P8 nothing was sent", (await rpc({ action: "show", id })).messages.length === messagesBefore);
  check(
    "P10 the Host agent composer ignores drops",
    await ev(`(() => { const box = document.querySelector('#ha-composer textarea'); if (!box) return true;
    const dt = new DataTransfer(); dt.setData('text/uri-list', ${JSON.stringify(targetUrl)});
    box.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true })); return box.value === ''; })()`),
  );

  // ------------------------------------------------------------------------------------------------------------ attachments
  const pngBase64 = png(96, 64).toString("base64");
  await ev(`__draft("", 0); document.querySelector("#toasts").replaceChildren()`);
  const journeyHelpers = `(() => {
    const bytes = (base64) => Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
    const file = (name, type, content) => new File([typeof content === "string" && type === "image/png" ? bytes(content) : content], name, { type });
    window.__file = file;
    window.__png = ${JSON.stringify(pngBase64)};
    window.__png2 = ${JSON.stringify(png(97, 64).toString("base64"))};
    window.__png3 = ${JSON.stringify(png(98, 64).toString("base64"))};
    window.__files = (specs) => { const dt = new DataTransfer(); for (const [n, t, c] of specs) dt.items.add(file(n, t, c)); return dt; };
    window.__zone = () => { const zone = document.querySelector('#chat-view .drop-zone'); return !!zone && zone.dataset.active === "1" && getComputedStyle(zone).visibility !== "hidden"; };
    window.__over = (kind, types, target = '#chat-view') => {
      const dt = new DataTransfer();
      for (const [type, value] of Object.entries(types)) type === "Files" ? dt.items.add(new File(["x"], "x.txt", { type: "text/plain" })) : dt.setData(type, value);
      const event = new DragEvent(kind, { dataTransfer: dt, bubbles: true, cancelable: true });
      document.querySelector(target).dispatchEvent(event);
      return event.defaultPrevented;
    };
    window.__dropFiles = (specs, target = '#composer') => {
      const event = new DragEvent("drop", { dataTransfer: __files(specs), bubbles: true, cancelable: true });
      document.querySelector(target).dispatchEvent(event);
      return event.defaultPrevented;
    };
    window.__chips = () => [...document.querySelectorAll('#attach-tray .attach-chip')].map((n) => ({
      state: n.dataset.state, name: n.querySelector('.attach-name')?.textContent, meta: n.querySelector('.attach-meta')?.textContent,
      thumb: !!n.querySelector('img.attach-thumb'), badge: n.querySelector('.num-badge')?.getAttribute('aria-label') ?? '', remove: n.querySelector('.attach-remove')?.getAttribute('aria-label'), error: n.querySelector('.attach-error')?.textContent ?? '' }));
    window.__sendState = () => ({ blocked: document.querySelector('#composer .send').getAttribute('aria-disabled') === 'true', note: document.querySelector('#attach-note')?.innerText ?? '' });
    const send = XMLHttpRequest.prototype.send;
    window.__held = [];
    XMLHttpRequest.prototype.send = function (body) {
      if (!window.__holdUploads) return send.call(this, body);
      window.__held.push(() => send.call(this, body));
      this.upload.dispatchEvent(new ProgressEvent("progress", { lengthComputable: true, loaded: 4200, total: 10000 }));
    };
    window.__releaseUploads = () => { window.__holdUploads = false; for (const run of window.__held.splice(0)) run(); };
  })()`;
  await ev(journeyHelpers);

  // A2: the paperclip is a focusable button that opens a multi-file picker.
  const clip = await ev(`(() => {
    const button = document.querySelector('#attach-btn'), input = document.querySelector('#attach-input');
    let opened = 0;
    input.addEventListener('click', (event) => { opened++; event.preventDefault(); }, { once: true });
    button.focus();
    const focused = document.activeElement === button;
    button.click();
    return { tag: button?.tagName, type: button?.type, label: button?.getAttribute('aria-label'), focused, multiple: input?.multiple, opened, file: input?.type };
  })()`);
  check(
    "A2 the paperclip is a focusable button that opens a multiple-file picker",
    clip.tag === "BUTTON" && clip.type === "button" && clip.focused && clip.multiple && clip.opened === 1 && /attach/i.test(clip.label),
    clip,
  );
  await page.shot("10-composer-empty");

  // Proof video only (E2E_VIDEO=1): the pauses let a viewer follow the drag.
  const beat = (ms = 1100) => (process.env.E2E_VIDEO === "1" ? kit.delay(ms) : undefined);
  await page.screencast(true);
  // A3: a drag of files lights the drop zone; text does not; it goes away on leave and on drop.
  await ev(`__over("dragenter", { "text/plain": "just words" })`);
  check("A3 a drag of plain text shows no drop zone", !(await ev(`__zone()`)));
  await ev(`__over("dragenter", { Files: "" })`);
  await ev(`__over("dragover", { Files: "" })`);
  check(
    "A3 a drag of files shows the drop zone and says what it takes",
    (await ev(`__zone()`)) && /20 MiB/.test(await ev(`document.querySelector('#chat-view .drop-zone').innerText`)),
  );
  await page.shot("11-drop-zone");
  await beat(1600);
  await ev(`__over("dragleave", { Files: "" })`);
  await beat(500);
  await page.waitFor(`!__zone()`, "A3 the zone goes away when the drag leaves");
  check("A3 the zone goes away when the drag leaves", true);
  await ev(`__over("dragenter", { Files: "" })`);
  const prevented = await ev(`__dropFiles([["note.md", "text/markdown", "# Notes\\nhello"]], '#chat-view .drop-zone')`);
  check("A3/A4 the drop on the zone is handled and the zone closes", prevented && !(await ev(`__zone()`)), prevented);
  await page.waitFor(
    `document.querySelectorAll('#attach-tray .attach-chip[data-state="ready"]').length === 1`,
    "A4 chip after a zone drop",
  );
  await ev(`__remove(0)`);

  // A6/A8: several files, an upload in flight blocks the send with a reason, the draft text stays.
  await ev(`__draft("please read these", 17)`);
  await ev(`window.__holdUploads = true`);
  await ev(
    `__dropFiles([["a plan.md", "text/markdown", "# Plan\\n- one"], ["shot.png", "image/png", __png], ["spec.txt", "text/plain", "spec text"]])`,
  );
  await page.waitFor(`__chips().length === 3`, "A6 three chips");
  const busy = await ev(`__chips()`);
  check(
    "A6 chips carry name, kind and size, a thumbnail for the image, and a remove button",
    busy.every((c) => c.state === "uploading" && c.remove?.startsWith("Remove ") && c.meta) &&
      busy[0].name === "a plan.md" &&
      /Markdown|Text/i.test(busy[0].meta) &&
      busy[1].thumb &&
      !busy[0].thumb,
    busy,
  );
  check(
    "A8 the send is blocked while uploads run, with the reason on screen",
    (await ev(`__sendState().blocked`)) && /Uploading/.test(await ev(`__sendState().note`)),
    await ev(`__sendState()`),
  );
  await page.shot("12-uploading");
  await beat(1800);
  const blockedBefore = (await rpc({ action: "show", id })).messages.length;
  await ev(
    `document.querySelector('#composer-input').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))`,
  );
  await kit.delay(250);
  check(
    "A8 Enter does not send while uploading",
    (await rpc({ action: "show", id })).messages.length === blockedBefore &&
      (await ev(`document.querySelector('#composer-input').value`)) === "please read these",
  );
  await ev(`__releaseUploads()`);
  await page.waitFor(`__chips().every((c) => c.state === "ready")`, "A8 uploads finish");
  check("A8 the send is open again once uploads finished", !(await ev(`__sendState().blocked`)), await ev(`__sendState()`));
  await beat(1500);

  // A7: refusals are inline, named, keep the text, and do not hold back the good file of the same drop.
  const before = kit.attachmentFiles(id).length;
  await ev(
    `__dropFiles([["big.txt", "text/plain", new Uint8Array(21 * 1048576)], ["blob.bin", "", new Uint8Array([0, 1, 2, 255, 254, 0, 7])], ["ok.json", "application/json", '{"ok":true}']])`,
  );
  await page.waitFor(
    `__chips().filter((c) => c.state === "error").length === 2 && __chips().filter((c) => c.state === "ready").length === 4`,
    "A7 two refusals, one more file",
  );
  const refused = await ev(`__chips().filter((c) => c.state === "error")`);
  check(
    "A7 each refusal names the file, the reason, the supported types and the limit",
    refused.every((c) => /PDF, PNG, JPEG, WebP/.test(c.error) && /20 MiB/.test(c.error)) &&
      /big\.txt/.test(refused[0].error + refused[0].name) &&
      /not supported|binary/i.test(refused[1].error),
    refused,
  );
  check(
    "A7 the draft text survived and the oversized file never reached the host",
    (await ev(`document.querySelector('#composer-input').value`)) === "please read these" && kit.attachmentFiles(id).length === before + 1,
  );
  await page.shot("13-refused");
  await beat(2200);
  await page.screencast(false);
  await ev(`document.querySelectorAll('#attach-tray .attach-chip[data-state="error"] .attach-remove').forEach((b) => b.click())`);
  await ev(`__remove(3)`);
  check("A6 removing chips by their buttons leaves the others", (await ev(`__chips()`)).length === 3);
  // A6: a chip is removed from the keyboard, and focus stays in the tray.
  await ev(`[...document.querySelectorAll('#attach-tray .attach-remove')].at(-1).focus()`);
  const press = (type) => page.cdp("Input.dispatchKeyEvent", { type, key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" });
  await press("keyDown");
  await press("keyUp");
  await page.waitFor(`__chips().length === 2`, "A6 Enter on a remove button removes the chip");
  check(
    "A6 focus stays on a remove button of the tray",
    await ev(`document.activeElement === [...document.querySelectorAll('#attach-tray .attach-remove')].at(-1)`),
  );
  await ev(`__dropFiles([["again.txt", "text/plain", "again"]])`);
  await page.waitFor(`__chips().length === 3 && __chips().every((c) => c.state === "ready")`, "A6 third chip back");

  // A5: a pasted screenshot becomes a chip with a thumbnail; the textarea keeps its text.
  await ev(`__remove(2)`);
  await page.waitFor(`__chips().length === 2`, "A5 two chips left");
  const pasted2 =
    await ev(`(() => { const dt = new DataTransfer(); dt.items.add(__file("Screenshot 2026.png", "image/png", __png)); const box = document.querySelector('#composer-input');
    const event = new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }); box.dispatchEvent(event); return { prevented: event.defaultPrevented, value: box.value }; })()`);
  check("A5 a pasted image is attached and nothing is typed", pasted2.prevented && pasted2.value === "please read these", pasted2);
  await page.waitFor(`__chips().length === 3 && __chips().every((c) => c.state === "ready")`, "A5 pasted chip ready");
  const afterPaste = await ev(`__chips()`);
  check("A5 the pasted image shows a thumbnail", afterPaste[2].thumb && afterPaste[2].name === "Screenshot 2026.png", afterPaste);
  await ev(`__remove(2)`);
  await page.waitFor(`__chips().length === 2`, "A6 two files left");
  const plainPaste = await ev(`__send("paste", { "text/plain": "some words" })`);
  check("A5 pasting words keeps the browser's own way", !plainPaste.prevented);

  // A13: unsent files stay with their chat.
  const chatTwo = (await rpc({ action: "chat-create", id, title: "Other" })).id;
  await page.waitFor(`!!document.querySelector('[data-project-id="${id}"][data-chat="${chatTwo}"]')`, "A13 the new chat is in the tree");
  await ev(`document.querySelector('[data-project-id="${id}"][data-chat="${chatTwo}"]').click()`);
  await page.waitFor(
    `document.querySelectorAll('#attach-tray .attach-chip').length === 0 && document.querySelector('#composer-input').value === ""`,
    "A13 the other chat has its own empty composer",
  );
  await ev(`document.querySelector('[data-project-id="${id}"][data-chat="main"]').click()`);
  await page.waitFor(
    `__chips().length === 2 && document.querySelector('#composer-input').value === "please read these"`,
    "A13 the files and text are back",
  );
  check("A13 attached but unsent files came back with the chat", true);

  // Send: text and files go in one message; the transcript shows chips and a thumbnail instead of the raw block.
  await ev(`__draft("please read these", 17)`);
  await ev(`document.querySelector('#composer').requestSubmit()`);
  await page.waitFor(
    `document.querySelectorAll('#feed .msg.owner .file-chip').length >= 1 && [...document.querySelectorAll('#feed .msg.owner')].some((m) => m.querySelector('.file-chip'))`,
    "sent message shows file chips",
  );
  await page.waitFor(
    `document.querySelector('#feed .msg.owner [data-media] img, #feed .msg.owner img.upload-thumb')`,
    "A10 thumbnail loads",
  );
  const sent = (await rpc({ action: "show", id })).messages.filter((m) => m.role === "user" || m.origin === "owner").at(-1);
  const sentDom =
    await ev(`(() => { const m = [...document.querySelectorAll('#feed .msg.owner')].filter((n) => n.querySelector('.file-chip, .upload-thumb')).at(-1);
    return { text: m.querySelector('.msg-body').innerText, chips: [...m.querySelectorAll('.file-chip')].map((n) => n.innerText), thumbs: m.querySelectorAll('.upload-thumb').length }; })()`);
  check(
    "A10 the bubble shows the typed text and not the raw attachment block",
    sentDom.text.trim() === "please read these" && !/Attached files/.test(sentDom.text),
    sentDom,
  );
  check(
    "A10 each file is a chip with its name",
    sentDom.chips.some((t) => t.includes("a plan.md")) && sentDom.chips.length + sentDom.thumbs === 2,
    sentDom,
  );
  check(
    "A9/S2 the host holds both files in the message, each named by its artifact ref",
    JSON.stringify(sent).includes("a plan.md") && JSON.stringify(sent).includes("artifact:"),
    sent,
  );
  const onDisk = kit.attachmentFiles(id);
  check(
    "S1/S3 the files sit in one chat's artifacts folder, and the project has no uploads, hits or Knowledge entries for them",
    onDisk.length >= 2 &&
      new Set(onDisk.map((file) => file.scope)).size === 1 &&
      (await rpc({ action: "upload-list", id })).length === 0 &&
      !JSON.stringify(await rpc({ action: "search", id, query: "plan" })).includes('"source":"upload"'),
    { onDisk, uploads: await rpc({ action: "upload-list", id }) },
  );
  check(
    "A9 the composer is empty after the send",
    await ev(`__chips().length === 0 && document.querySelector('#composer-input').value === ""`),
  );
  const open = await ev(
    `(() => { const img = document.querySelector('#feed .msg.owner .upload-thumb img, #feed .msg.owner .upload-thumb .media-img'); img.closest('button').click(); return true; })()`,
  );
  await page.waitFor(`document.querySelector('#lightbox').open`, "A10 the thumbnail opens the full image");
  await page.shot("14-lightbox");
  await ev(`document.querySelector('[data-lightbox-close]').click()`);
  await page.waitFor(`!document.querySelector('#lightbox').open`, "lightbox closes");
  const download =
    await ev(`(async () => { const chip = [...document.querySelectorAll('#feed .msg.owner .file-chip')].at(-1); const made = [];
    const real = HTMLAnchorElement.prototype.click; HTMLAnchorElement.prototype.click = function () { made.push({ download: this.download, href: this.href.slice(0, 5) }); };
    chip.click(); for (let i = 0; i < 40 && !made.length; i++) await new Promise((r) => setTimeout(r, 50)); HTMLAnchorElement.prototype.click = real; return made; })()`);
  check(
    "A10/S11 a file chip downloads the attachment from the artifact route under its own name",
    download[0]?.download === "a plan.md" && download[0].href === "blob:",
    download,
  );
  await page.shot("15-sent");

  // A9: attachments alone are a message; A11: a lost answer leaves a pending bubble whose Retry carries the same files.
  await ev(
    `window.fetch = ((real) => async (url, init) => { if (url === "/api" && init?.body && JSON.parse(init.body).action === "message" && window.__dropNext) { window.__dropNext = false; throw new TypeError("network down"); } return real(url, init); })(window.fetch)`,
  );
  await ev(`__dropFiles([["only.txt", "text/plain", "only a file"]])`);
  await page.waitFor(`__chips().length === 1 && __chips()[0].state === "ready"`, "A9 chip ready");
  await ev(`window.__dropNext = true`);
  await ev(`document.querySelector('#composer').requestSubmit()`);
  await page.waitFor(`!!document.querySelector('[data-pending-retry]')`, "A11 an unconfirmed bubble with Retry");
  check("A11 the pending bubble shows the file", /only\.txt/.test(await ev(`document.querySelector('.msg.pending').innerText`)));
  const handle = await ev(
    `Object.keys(localStorage).filter((k) => k.startsWith("pi-pending-send:")).map((k) => JSON.parse(localStorage.getItem(k)))`,
  );
  check(
    "A11 the stored handle keeps the attachment ids and the file list",
    handle.length === 1 && handle[0].attachments?.length === 1 && handle[0].files?.[0]?.filename === "only.txt",
    handle,
  );
  await page.reload();
  await page.waitFor(
    `document.body.dataset.ready === "1" && !!document.querySelector('[data-pending-retry]')`,
    "A11 handle survives a reload",
  );
  await ev(baseHelpers);
  await ev(journeyHelpers);
  check(
    "A11 after a reload the pending bubble still shows the file",
    /only\.txt/.test(await ev(`document.querySelector('.msg.pending').innerText`)),
  );
  await ev(`document.querySelector('[data-pending-retry]').click()`);
  await page.waitFor(
    `!document.querySelector('.msg.pending') && [...document.querySelectorAll('#feed .msg.owner .file-chip')].some((n) => n.innerText.includes('only.txt'))`,
    "A11 Retry delivers the message with its file",
  );
  const retried =
    JSON.stringify((await rpc({ action: "show", id })).messages.at(-2) ?? "") +
    JSON.stringify((await rpc({ action: "show", id })).messages.at(-1) ?? "");
  check(
    "A9/A11 an attachment-only message reached the host once, with its file",
    (retried.match(/only\.txt/g) ?? []).length >= 1 &&
      (await rpc({ action: "show", id })).messages.filter((m) => JSON.stringify(m).includes("only.txt")).length === 1,
  );

  // N/S7/S2: numbered images, a removed chip's file is deleted and the rest renumber, the sent message and the coordinator's read.
  await ev(
    `__dropFiles([["one.png", "image/png", __png], ["two.png", "image/png", __png2], ["three.png", "image/png", __png3], ["brief.md", "text/markdown", "# Brief"]])`,
  );
  await page.waitFor(`__chips().length === 4 && __chips().every((c) => c.state === "ready")`, "N chips ready");
  check(
    "N3 several images carry badges Image 1..3 in attach order and the file none",
    JSON.stringify((await ev(`__chips()`)).map((c) => c.badge)) === JSON.stringify(["Image 1", "Image 2", "Image 3", ""]),
    await ev(`__chips()`),
  );
  const heldBefore = kit.attachmentFiles(id).length;
  await ev(`__remove(1)`);
  await page.waitFor(`__chips().length === 3`, "N4 a chip removed");
  check(
    "N4 removing the second image renumbers the third live",
    JSON.stringify((await ev(`__chips()`)).map((c) => [c.name, c.badge])) ===
      JSON.stringify([
        ["one.png", "Image 1"],
        ["three.png", "Image 2"],
        ["brief.md", ""],
      ]),
    await ev(`__chips()`),
  );
  await kit.eventually(() => kit.attachmentFiles(id).length === heldBefore - 1, "S7 the removed chip's file is gone from artifacts");
  check(
    "S7 the removed file is gone and the others stay",
    !kit.attachmentFiles(id).some((f) => f.name === "two.png") && kit.attachmentFiles(id).some((f) => f.name === "three.png"),
  );
  await ev(`__dropFiles([["two.png", "image/png", __png2]])`);
  await page.waitFor(`__chips().length === 4 && __chips().every((c) => c.state === "ready")`, "N two.png back");
  await ev(`__draft("READ-ATTACH compare the first image with the second and fix the bug", 10)`);
  await page.shot("30-numbered-chips");
  await ev(`document.documentElement.dataset.theme = "light"`);
  await kit.delay(300);
  await page.shot("31-numbered-chips-light");
  await ev(`document.documentElement.dataset.theme = "claude"`);
  await ev(`document.querySelector('#composer').requestSubmit()`);
  await page.waitFor(`document.querySelectorAll('#feed .msg.owner .num-badge').length >= 3`, "N3 numbered thumbnails in the sent message");
  const badges = await ev(
    `[...document.querySelectorAll('#feed .msg.owner')].at(-1) && [...[...document.querySelectorAll('#feed .msg.owner')].filter((m) => m.querySelector('.num-badge')).at(-1).querySelectorAll('.num-badge')].map((b) => b.getAttribute('aria-label'))`,
  );
  check(
    "N3 the sent message shows Image 1..3 badges",
    JSON.stringify(badges) === JSON.stringify(["Image 1", "Image 2", "Image 3"]),
    badges,
  );
  await page.waitFor(
    `document.querySelectorAll('#feed .msg.owner .thumb-num .media-img').length >= 4 && !document.querySelector('.msg.pending')`,
    "N thumbnails load from the artifact route",
  );
  await kit.delay(600);
  await page.shot("32-numbered-sent");
  const block = JSON.stringify((await rpc({ action: "show", id })).messages.filter((m) => m.origin === "owner").at(-1));
  check(
    "N1 the block labels the images in attach order and leaves the file unnumbered",
    /Image 1 · image[^"]*one\.png/.test(block) &&
      /Image 2 · image[^"]*three\.png/.test(block) &&
      /Image 3 · image[^"]*two\.png/.test(block) &&
      /- text · \d+ bytes · artifact:[^"]*brief\.md/.test(block),
    block,
  );
  await page.waitFor(`document.querySelector('#feed').innerText.includes("ACK READ-ATTACH")`, "the coordinator answered");
  check(
    "S2/N5 the coordinator read the attachment with projects_artifact_read from its chat's folder",
    model.reads.some((r) => /attachments\//.test(r) && /"ref":"artifact:/.test(r) && !/Unknown thread/.test(r)),
    model.reads,
  );
  await page.viewport(390, 800, true);
  await kit.delay(500);
  await page.shot("33-numbered-sent-narrow");
  check("N4 the sent badges fit at 390 px", await ev(`document.documentElement.scrollWidth <= innerWidth`));
  await page.viewport(1280, 900, false);
  await kit.delay(300);

  // R3: a chip removed while its upload is in flight loses the file once the reply is in; a failed delete tells the owner.
  await ev(`__chips().length && Array.from({ length: __chips().length }, () => __remove(0))`);
  await page.waitFor(`__chips().length === 0`, "R3 tray empty");
  await ev(`(() => {
    window.__deletes = [];
    window.__heldReplies = [];
    const f = window.fetch;
    window.fetch = (url, init) => {
      if (String(init?.body).includes("attachment-delete")) window.__deletes.push(JSON.parse(init.body).attachmentId);
      return window.__failDelete && String(init?.body).includes("attachment-delete") ? Promise.reject(new Error("boom")) : f(url, init);
    };
    const send = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.send = function (body) {
      const onload = this.onload,
        n = (window.__sendN = (window.__sendN ?? 0) + 1);
      this.onload = (event) =>
        window.__holdReplies ? window.__heldReplies.push({ n, run: () => onload.call(this, event) }) : onload.call(this, event);
      return send.call(this, body);
    };
  })()`);
  await ev(`window.__holdReplies = true`);
  await ev(`__dropFiles([["late.txt", "text/plain", "late bytes"]])`);
  await kit.eventually(
    () => kit.attachmentFiles(id).some((f) => f.name === "late.txt"),
    "R3 the host stored the file while its reply is held",
  );
  await page.waitFor(`window.__heldReplies.length === 1`, "R3 the reply is held");
  const stored = kit.attachmentFiles(id).find((f) => f.name === "late.txt");
  check(
    "R3 the file exists and the chip is still uploading",
    (await ev(`__chips().length === 1 && __chips()[0].state === "uploading"`)) && (await ev(`window.__heldReplies.length`)) === 1,
    await ev(`__chips()`),
  );
  await ev(`__remove(0)`);
  await ev(`window.__holdReplies = false; window.__heldReplies.splice(0).forEach(({ run }) => run())`);
  await kit.eventually(
    () => !kit.attachmentFiles(id).some((f) => f.name === "late.txt"),
    "R3 the removed, uploading chip's file is deleted",
  );
  const deletes = await ev(`window.__deletes`);
  check(
    "R3 exactly one delete went out, for the id the reply returned",
    deletes.length === 1 && deletes[0] === stored.id && !kit.attachmentFiles(id).some((f) => f.name === "late.txt"),
    deletes,
  );
  // T2: the same file picked twice at once shares one host id; removing the first chip must not delete the file the second one reports ready.
  await ev(`window.__deletes.length = 0; window.__holdReplies = true`);
  await ev(`__dropFiles([["twin.txt", "text/plain", "twin bytes"]])`);
  await ev(`__dropFiles([["twin.txt", "text/plain", "twin bytes"]])`);
  await page.waitFor(`__chips().length === 2 && window.__heldReplies.length === 2`, "T2 two uploads held");
  await ev(`__remove(0)`);
  await ev(`window.__heldReplies.sort((a, b) => a.n - b.n); window.__heldReplies.shift().run()`);
  await kit.delay(600);
  check(
    "T2 the removed chip's cleanup waits while the survivor still uploads",
    (await ev(`window.__deletes.length`)) === 0 && kit.attachmentFiles(id).some((f) => f.name === "twin.txt"),
    await ev(`window.__deletes`),
  );
  await ev(`__dropFiles([["twin.txt", "text/plain", "twin bytes"]])`);
  await page.waitFor(`window.__heldReplies.length === 2`, "T2 a third twin is stored and held while the cleanup waits");
  await ev(`window.__heldReplies.sort((a, b) => a.n - b.n); window.__heldReplies.shift().run()`);
  await kit.delay(600);
  await ev(`window.__holdReplies = false; window.__heldReplies.splice(0).forEach(({ run }) => run())`);
  await page.waitFor(`__chips().length === 1 && __chips()[0].state === "ready"`, "T2 the survivor is ready");
  await kit.delay(500);
  check(
    "T2 the surviving twin keeps its file and no delete went out",
    kit.attachmentFiles(id).some((f) => f.name === "twin.txt") && (await ev(`window.__deletes.length`)) === 0,
    await ev(`window.__deletes`),
  );
  await ev(`__remove(0)`);
  await kit.eventually(() => !kit.attachmentFiles(id).some((f) => f.name === "twin.txt"), "T2 removing the last twin deletes the file");
  await ev(`__dropFiles([["keep.txt", "text/plain", "keep bytes"]])`);
  await page.waitFor(`__chips().length === 1 && __chips()[0].state === "ready"`, "R3 keep ready");
  await ev(`window.__failDelete = true; __remove(0)`);
  await page.waitFor(`/Could not remove keep\\.txt/.test(__toast())`, "R3 a failed delete shows a toast");
  await ev(`window.__failDelete = false`);
  check(
    "R3 the failed delete is visible and the file is still there",
    kit.attachmentFiles(id).some((f) => f.name === "keep.txt"),
  );

  // A12: the Host agent has no project: no paperclip, and a drop explains itself.
  check(
    "A12 the Host agent composer has no paperclip",
    await ev(`!document.querySelector('#ha-composer #attach-btn, #ha-composer [data-attach]')`),
  );
  const haDrop =
    await ev(`(() => { const form = document.querySelector('#ha-composer'); const dt = new DataTransfer(); dt.items.add(__file("a.txt", "text/plain", "a"));
    const event = new DragEvent("drop", { dataTransfer: dt, bubbles: true, cancelable: true }); form.dispatchEvent(event); return event.defaultPrevented; })()`);
  check(
    "A12 a drop on the Host agent is handled and explained",
    haDrop && /Host agent/i.test(await ev(`__toast()`)) && /project/i.test(await ev(`__toast()`)),
    await ev(`__toast()`),
  );

  // Dark/light and a phone width, with a chip row on screen.
  const stage = async () => {
    await ev(
      `__dropFiles([["a plan.md", "text/markdown", "# Plan"], ["shot.png", "image/png", __png], ["shot2.png", "image/png", __png2]])`,
    );
    await page.waitFor(`__chips().length === 3 && __chips().every((c) => c.state === "ready")`, "chips for the shots");
    await ev(`__draft("Please compare these two", 25); document.querySelector("#toasts").replaceChildren()`);
  };
  await stage();
  await page.shot("20-dark-chips");
  await ev(`document.documentElement.dataset.theme = "light"`);
  await kit.delay(400);
  await page.shot("21-light-chips");
  await page.viewport(390, 800, true);
  await page.reload();
  await page.waitFor(
    `document.body.dataset.ready === "1" && !!document.querySelector('#composer-input') && !document.querySelector('#composer-input').disabled`,
    "narrow page",
  );
  await ev(baseHelpers);
  await ev(journeyHelpers);
  await stage();
  await kit.delay(400);
  await page.shot("22-dark-narrow");
  check(
    "A6 nothing overflows sideways at 390 px",
    await ev(`document.documentElement.scrollWidth <= innerWidth`),
    await ev(`[document.documentElement.scrollWidth, innerWidth]`),
  );
  await ev(`document.documentElement.dataset.theme = "light"`);
  await kit.delay(400);
  await page.shot("23-light-narrow");
  check("A15 no file contents were read by the page", (await ev(`window.__reads`)).length === 0, await ev(`window.__reads`));
  const refusals = kit.result.httpErrors.filter((e) => e.url.endsWith("/upload"));
  check("A7 the host refused exactly the one unsupported file", refusals.length === 1 && refusals[0].status === 400, refusals);
  kit.result.httpErrors = kit.result.httpErrors.filter((e) => !refusals.includes(e));
});
