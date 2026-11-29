// Files on an owner message. The composer keeps a tray of attachments per draft (chat); each is stored in the chat's artifacts folder, and a sent
// message names its files in a text block the host adds (`attachmentMessage` in src/chat-attachments.ts), which the transcript turns back into
// thumbnails and chips. Files are only ever read by the upload itself.
import { esc, size } from "./format.js";

export const MAX_FILES = 10;
export const MAX_BYTES = 20 * 1024 * 1024;
const SUPPORTED = "text, code, Markdown, PDF, PNG, JPEG, WebP";
const SUPPORT_NOTE = `Supported: ${SUPPORTED}, up to 20 MiB each.`;
const ATTACHMENT_HEADER = "[Attached files: ";

const KIND_LABEL = { text: "Text", pdf: "PDF", image: "Image", missing: "Deleted", file: "File" };
const ICONS = {
  text: '<path d="M4 1.5h5.5L13 5v9.5H4z"/><path d="M9.5 1.5V5H13M6.5 8h4M6.5 10.5h4M6.5 13h2.5"/>',
  pdf: '<path d="M4 1.5h5.5L13 5v9.5H4z"/><path d="M9.5 1.5V5H13"/><path d="M6 12.5V9h1.2a1 1 0 0 1 0 2H6"/>',
  image: '<rect x="2" y="3" width="12" height="10" rx="1.5"/><circle cx="5.5" cy="6.5" r="1"/><path d="m2.5 12 3.5-3.5 2.5 2.5 2-2 3 3"/>',
  file: '<path d="M4 1.5h5.5L13 5v9.5H4z"/><path d="M9.5 1.5V5H13"/>',
};
const svg = (name, extra = "") =>
  `<svg class="attach-icon${extra}" viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name] ?? ICONS.file}</svg>`;

const IMAGE_TYPES = /^image\/(png|jpeg|webp)$/;
const UNSUPPORTED_TYPES =
  /^(video|audio|font)\/|^image\/(?!png$|jpeg$|webp$|svg)|^application\/(zip|gzip|x-(tar|7z-compressed|rar-compressed|apple-diskimage)|vnd\.(ms-|openxmlformats-officedocument)|msword|java-archive)/;

/** What the owner is told about a file before it is uploaded; null when the host should look at the bytes. */
export function refusalFor(file, count) {
  if (count >= MAX_FILES) return `A message takes at most ${MAX_FILES} files; ${file.name} was not added. ${SUPPORT_NOTE}`;
  if (file.size === 0) return `${file.name} is empty. ${SUPPORT_NOTE}`;
  if (file.size > MAX_BYTES) return `${file.name} is ${size(file.size)}, over the 20 MiB limit. ${SUPPORT_NOTE}`;
  if (UNSUPPORTED_TYPES.test(file.type)) return `${file.name} (${file.type}) is not supported. ${SUPPORT_NOTE}`;
  return null;
}
/** The host's own reason for a refused upload, as the tray shows it. */
function refusalFromHost(file, error) {
  const message = error?.message ?? "";
  if (/^Unsupported file type/.test(message)) return `${file.name} is not supported. ${SUPPORT_NOTE}`;
  if (/20 MiB|exceeds/.test(message)) return `${file.name} is over the 20 MiB limit. ${SUPPORT_NOTE}`;
  return `${file.name} could not be attached: ${message || "upload failed"}. ${SUPPORT_NOTE}`;
}
const guessKind = (file) => (IMAGE_TYPES.test(file.type) ? "image" : file.type === "application/pdf" ? "pdf" : "text");

const SENT_LINE =
  /^- (?:Image (\d+) · )?(text|pdf|image) · (\d+) bytes(?: · reduced copy attached)? · artifact:([0-9a-f-]{36}\/attachments\/([0-9a-f-]{36})\/(.+))$/;
const DELETED_LINE = /^- deleted attachment ([0-9a-f-]{36})$/;
/** An owner message's text without the attachment block the host appended, and the files that block names (`ref` is the artifact key `<chat>/attachments/<id>/<name>`). */
export function parseAttachments(text) {
  const at = text.lastIndexOf(`\n\n${ATTACHMENT_HEADER}`),
    end = at < 0 ? -1 : text.indexOf("]\n", at);
  if (end < 0) return { text, files: [] };
  const files = [];
  for (const line of text.slice(end + 2).split("\n")) {
    const sent = SENT_LINE.exec(line),
      deleted = DELETED_LINE.exec(line);
    if (sent) files.push({ id: sent[5], filename: sent[6], kind: sent[2], size: Number(sent[3]), ref: sent[4] });
    else if (deleted) files.push({ id: deleted[1], filename: "deleted attachment", kind: "missing", size: 0 });
    else return { text, files: [] };
  }
  return { text: text.slice(0, at), files };
}

/** The badge that ties a picture to "Image N" in the owner's words; only when a message has several images. */
const badge = (number) =>
  number ? `<span class="num-badge" role="img" aria-label="Image ${number}" title="Image ${number}">${number}</span>` : "";
/** The number of each image among the images of a list, or none while there is only one. */
export function imageNumbers(files) {
  const images = files.filter((file) => file.kind === "image");
  return new Map(images.length > 1 ? images.map((file, index) => [file, index + 1]) : []);
}

/** Thumbnails of image attachments and chips for the other files of a sent (or pending) message. `media.js` fills the slots and opens the chips. */
export function sentFilesHtml(files) {
  if (!files?.length) return "";
  const numbers = imageNumbers(files),
    thumbs = files.filter((file) => file.kind === "image"),
    chips = files.filter((file) => file.kind !== "image");
  const meta = (file) => [KIND_LABEL[file.kind] ?? "File", file.size ? size(file.size) : ""].filter(Boolean).join(" · ");
  return `<div class="sent-files">${
    thumbs.length
      ? `<div class="media-row">${thumbs
          .map(
            (file) =>
              `<span class="thumb-num">${badge(numbers.get(file))}<span class="media upload-thumb" data-media data-artifact="${esc(file.ref)}" data-label="${esc(numbers.has(file) ? `Image ${numbers.get(file)}: ${file.filename}` : file.filename)}" data-state="idle"><span class="media-note">${svg("image")} ${esc(file.filename)}</span></span></span>`,
          )
          .join("")}</div>`
      : ""
  }${
    chips.length
      ? `<div class="file-row">${chips
          .map((file) =>
            file.kind === "missing"
              ? `<span class="file-chip missing" title="This attachment was deleted">${svg("file")}<span class="attach-text"><span class="attach-name">Deleted attachment</span></span></span>`
              : `<button type="button" class="file-chip" data-artifact-open="${esc(file.ref)}" title="Download ${esc(file.filename)}">${svg(file.kind)}<span class="attach-text"><span class="attach-name">${esc(file.filename)}</span><span class="attach-meta">${esc(meta(file))}</span></span></button>`,
          )
          .join("")}</div>`
      : ""
  }</div>`;
}

/**
 * The composer's tray: one list of uploads per draft key, kept for the page's lifetime. An upload belongs to the chat it was started in, so one
 * that finishes after a chat switch lands there. `scope()` names the draft key and project now; the host client routes the upload by project.
 */
export function mountAttachments({ client, form, scope, changed, notify }) {
  const tray = form.querySelector("#attach-tray"),
    note = form.querySelector("#attach-note"),
    area = form.querySelector(".attach-area"),
    button = form.querySelector("#attach-btn"),
    picker = form.querySelector("#attach-input"),
    send = form.querySelector(".send");
  const trays = new Map(); // draft key → items, oldest first
  const nodes = new Map(); // item uid → its <li>, while its tray is shown
  let shown = null,
    uid = 0;

  const items = (key) => trays.get(key) ?? [];
  const uploading = (key) => items(key).filter((item) => item.state === "uploading");
  const attached = (key) => items(key).filter((item) => item.state !== "error");

  function chipHtml(item) {
    const number = numbers().get(item);
    const visual = item.preview
      ? `<img class="attach-thumb" src="${esc(item.preview)}" alt="">`
      : `<span class="attach-glyph">${svg(item.kind)}</span>`;
    const status =
      item.state === "uploading"
        ? `<span class="attach-status">${item.progress == null ? "Uploading…" : `${Math.round(item.progress * 100)}%`}</span>`
        : "";
    const meta = `${KIND_LABEL[item.kind] ?? "File"} · ${size(item.size)}`;
    return `${badge(number)}<span class="attach-visual">${visual}</span><span class="attach-text"><span class="attach-name" title="${esc(item.name)}">${esc(item.name)}</span><span class="attach-meta">${esc(meta)}</span>${status}</span><button type="button" class="attach-remove" aria-label="Remove ${esc(item.name)}" title="Remove">${'<svg viewBox="0 0 12 12" width="10" height="10" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true"><path d="m2 2 8 8M10 2l-8 8"/></svg>'}</button>${
      item.state === "uploading"
        ? `<span class="attach-bar" role="progressbar" aria-label="Uploading ${esc(item.name)}" ${item.progress == null ? "" : `aria-valuemin="0" aria-valuemax="100" aria-valuenow="${Math.round(item.progress * 100)}"`}><i></i></span>`
        : ""
    }${item.error ? `<span class="attach-error" role="alert">${esc(item.error)}</span>` : ""}`;
  }
  function paintBar(node, item) {
    const bar = node.querySelector(".attach-bar");
    if (!bar) return;
    bar.dataset.indeterminate = item.progress == null ? "1" : "0";
    if (item.progress != null) {
      bar.setAttribute("aria-valuemin", "0");
      bar.setAttribute("aria-valuemax", "100");
      bar.setAttribute("aria-valuenow", String(Math.round(item.progress * 100)));
    }
    bar.firstElementChild.style.width = item.progress == null ? "" : `${Math.round(item.progress * 100)}%`;
  }
  /** The images of the draft shown, numbered in attach order once there are several. */
  const numbers = () => imageNumbers(attached(shown));
  function render() {
    const list = items(shown);
    for (const [id, node] of nodes)
      if (!list.some((item) => item.uid === id)) {
        node.remove();
        nodes.delete(id);
      }
    for (const item of list) {
      let node = nodes.get(item.uid);
      const signature = `${item.state}|${item.error ?? ""}|${item.preview ?? ""}|${numbers().get(item) ?? ""}`;
      if (!node) {
        node = document.createElement("li");
        node.className = "attach-chip";
        node.dataset.uid = String(item.uid);
        tray.append(node);
        nodes.set(item.uid, node);
      }
      node.dataset.state = item.state;
      node.dataset.kind = item.kind;
      if (node.dataset.signature !== signature) {
        node.dataset.signature = signature;
        node.innerHTML = chipHtml(item);
        paintBar(node, item);
      }
    }
    area.hidden = !list.length;
    const waiting = uploading(shown).length;
    note.textContent = waiting
      ? `Uploading ${waiting === 1 ? "1 file" : `${waiting} files`}… Send unlocks when ${waiting === 1 ? "it finishes" : "they finish"}.`
      : "";
    note.hidden = !waiting;
    send.setAttribute("aria-disabled", waiting ? "true" : "false");
    send.title = waiting ? "Waiting for uploads to finish" : "";
    changed?.();
    form.dataset.attached = list.some((item) => item.state !== "error") ? "1" : "0";
  }
  const touch = (key) => key === shown && render();

  function settle(key, item, patch) {
    if (!items(key).includes(item)) return;
    Object.assign(item, patch);
    touch(key);
  }
  async function start(key, project, chat, item, file) {
    try {
      const record = await client.upload(project, file, {
        chat,
        signal: item.abort.signal,
        onProgress: (progress) => {
          if (!items(key).includes(item) || item.state !== "uploading") return;
          item.progress = progress;
          const node = key === shown && nodes.get(item.uid);
          if (!node) return;
          paintBar(node, item);
          const status = node.querySelector(".attach-status");
          if (status) status.textContent = `${Math.round(progress * 100)}%`;
        },
      });
      if (item.removed) {
        // Removed while uploading: the reply is the first time the id is known. The same file picked twice shares it, so the draft's other uploads settle first.
        for (let pending; (pending = items(key).filter((other) => other.state === "uploading")).length;)
          await Promise.all(pending.map((other) => other.settled));
        if (!items(key).some((other) => other.record?.id === record.id)) discard(item, record.id);
        return;
      }
      // The host keeps one upload per name and bytes, so the same file picked twice is the same attachment.
      if (items(key).some((other) => other !== item && other.record?.id === record.id)) {
        drop(key, item);
        return touch(key);
      }
      settle(key, item, { state: "ready", record, kind: record.kind, size: record.size, progress: 1 });
    } catch (error) {
      if (item.abort.signal.aborted) return;
      settle(key, item, { state: "error", error: refusalFromHost(file, error), progress: null });
    }
  }
  /** Starts the uploads of `files` into the draft shown now; a file the host would refuse anyway is refused here, without its bytes leaving the page. */
  function add(files) {
    const { key, project, chat } = scope();
    if (!project || !key) return;
    const list = trays.get(key) ?? [];
    trays.set(key, list);
    for (const file of files) {
      const refusal = refusalFor(file, attached(key).length);
      const item = {
        uid: ++uid,
        name: file.name || "pasted file",
        size: file.size,
        kind: guessKind(file),
        state: refusal ? "error" : "uploading",
        progress: null,
        error: refusal,
        preview: !refusal && IMAGE_TYPES.test(file.type) ? URL.createObjectURL(file) : null,
        abort: new AbortController(),
        project,
        chat,
      };
      list.push(item);
      if (!refusal) item.settled = start(key, project, chat, item, file);
    }
    touch(key);
    const last = tray.lastElementChild;
    last?.scrollIntoView({ block: "nearest" });
  }
  function discard(item, attachmentId) {
    client
      .call("attachment-delete", { id: item.project, chatId: item.chat, attachmentId })
      .catch((error) => notify(`Could not remove ${item.name} from this chat's files: ${error?.message ?? error}`));
  }
  function drop(key, item) {
    if (!item.removed) item.abort.abort();
    if (item.preview) URL.revokeObjectURL(item.preview);
    const list = items(key);
    list.splice(list.indexOf(item), 1);
  }
  function remove(id) {
    const key = shown,
      list = items(key),
      index = list.findIndex((item) => String(item.uid) === id);
    if (index < 0) return;
    const hadFocus = tray.contains(document.activeElement),
      removed = list[index];
    removed.removed = removed.state === "uploading";
    drop(key, removed);
    // The file was never sent, so it leaves the chat's artifacts too; the host keeps one a sent message already names.
    if (removed.record) discard(removed, removed.record.id);
    render();
    // Keyboard focus stays in the tray: the next chip's remove button, else the previous one, else the paperclip.
    if (hadFocus) (tray.querySelectorAll(".attach-remove")[Math.min(index, list.length - 1)] ?? button).focus();
  }

  button.addEventListener("click", () => picker.click());
  picker.addEventListener("change", () => {
    add([...picker.files]);
    picker.value = "";
  });
  tray.addEventListener("click", (event) => {
    const node = event.target.closest(".attach-remove")?.closest(".attach-chip");
    if (node) remove(node.dataset.uid);
  });

  return {
    add,
    /** Shows the tray of another draft. */
    show(key) {
      shown = key;
      for (const node of nodes.values()) node.remove();
      nodes.clear();
      render();
    },
    enable(on) {
      button.disabled = !on;
    },
    /** Whether the draft shown has an upload in flight; the reason is on screen then, and a nudge draws the eye to it. */
    blocked() {
      if (!uploading(shown).length) return false;
      note.classList.remove("nudge");
      void note.offsetWidth;
      note.classList.add("nudge");
      return true;
    },
    has: () => attached(shown).length > 0,
    /** Whether a draft's tray holds exactly the uploads with these ids: nothing still uploading, failed or extra. */
    holds(key, ids) {
      const list = items(key);
      return list.length === ids.length && list.every((item) => item.record && ids.includes(item.record.id));
    },
    /** Removes the uploads with these ids from a draft's tray. */
    clear(key, ids) {
      for (const item of [...items(key)]) if (item.record && ids.includes(item.record.id)) drop(key, item);
      touch(key);
    },
    /** The files the message carries; the tray empties (the uploads stay on the host). */
    take() {
      const key = shown,
        files = items(key)
          .filter((item) => item.record)
          .map((item) => ({
            id: item.record.id,
            filename: item.record.filename,
            kind: item.record.kind,
            size: item.record.size,
            ref: item.record.ref.replace(/^artifact:/, ""),
          }));
      for (const item of [...items(key)]) drop(key, item);
      trays.delete(key);
      render();
      return files;
    },
    /** A refused message's files come back to the draft they left, in the chat they were attached in. */
    restore(key, files, { project, chat }) {
      const list = trays.get(key) ?? [];
      trays.set(key, list);
      for (const file of files)
        if (!list.some((item) => item.record?.id === file.id))
          list.push({
            uid: ++uid,
            name: file.filename,
            size: file.size,
            kind: file.kind,
            state: "ready",
            record: file,
            progress: 1,
            preview: null,
            abort: new AbortController(),
            project,
            chat,
          });
      touch(key);
    },
  };
}
