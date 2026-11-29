import { closeSync, readSync } from "node:fs";
import { basename } from "node:path";
import { codeRanges } from "./markdown-code.ts";
import { ArtifactError, openArtifact } from "./artifacts.ts";

export const TELEGRAM_FILE_LIMIT = 50_000_000;
export type AttachmentRefusal = "unauthorized" | "invalid" | "not-found" | "not-a-file" | "empty" | "too-large" | "unreadable";
/** What the owner reads in place of an attachment that was not sent; never names a path. */
export const REFUSAL_TEXT: Record<AttachmentRefusal, string> = {
  unauthorized: "it is not part of this project",
  invalid: "the link is invalid",
  "not-found": "file not found",
  "not-a-file": "it is not a regular file (a folder?)",
  empty: "the file is empty",
  "too-large": "over Telegram's 50 MB limit",
  unreadable: "the file cannot be read",
};
export class AttachmentError extends Error {
  readonly reason: AttachmentRefusal;
  constructor(reason: AttachmentRefusal) {
    super(REFUSAL_TEXT[reason]);
    this.reason = reason;
  }
}
export type MediaRef = { ref: string; caption: string };
export type TelegramPart =
  /** `text` is Telegram HTML; `rich` is the same content as rich Markdown, tried first until Telegram rejects it. */
  | { kind: "text"; text: string; rich?: string }
  | { kind: "media"; ref: string; caption: string }
  | { kind: "album"; refs: string[]; caption: string };

const CAPTION_CHARS = 1000;
/** A label is a caption, not content: past this it is cut, so escaping it can never outgrow a message. */
const clipCaption = (caption: string) => {
  const chars = Array.from(caption);
  return chars.length > CAPTION_CHARS ? `${chars.slice(0, CAPTION_CHARS).join("")}…` : caption;
};

// Code examples stay text; only artifact links attach files. Image syntax is consumed even for unsafe URLs.
export function extractTelegramMedia(markdown: string): { markdown: string; media: MediaRef[] } {
  const media: MediaRef[] = [];
  markdown = markdown.replace(/[\uE000\uE001]/g, "");
  let text = "",
    cursor = 0;
  const code = codeRanges(markdown),
    links = /(!?)\[([^\]\n]*)\]\(/g;
  for (let match = links.exec(markdown); match; match = links.exec(markdown)) {
    if (code.some(([from, to]) => match!.index >= from && match!.index < to)) {
      // The bracket belongs to code: a real link may open right after it.
      links.lastIndex = match.index + 1;
      continue;
    }
    if (match.index < cursor) continue;
    const start = match.index + match[0].length;
    let end = start,
      depth = 1;
    for (; end < markdown.length && markdown[end] !== "\n"; end++) {
      if (markdown[end] === "(") depth++;
      if (markdown[end] === ")" && --depth === 0) break;
    }
    if (depth !== 0) continue;
    const ref = markdown.slice(start, end);
    if (!match[1] && !ref.startsWith("artifact:")) continue;
    const index = media.push({ ref, caption: clipCaption(match[2]) }) - 1;
    text += markdown.slice(cursor, match.index) + `\uE000${index}\uE001`;
    cursor = end + 1;
  }
  text += markdown.slice(cursor);
  return { markdown: text, media };
}

function mediaMetadata(opened: ReturnType<typeof openArtifact>, path: string) {
  if (opened.size === 0) throw new AttachmentError("empty");
  if (opened.size > TELEGRAM_FILE_LIMIT) throw new AttachmentError("too-large");
  const photo = opened.size <= 10_000_000 && (opened.mime === "image/png" || opened.mime === "image/jpeg");
  const method = photo ? "sendPhoto" : opened.mime === "video/mp4" ? "sendVideo" : "sendDocument";
  return { size: opened.size, mime: opened.mime, filename: basename(path), method };
}

function openTelegramMedia(controlRoot: string, ref: string) {
  const match = /^artifact:([a-f0-9-]{36})\/(.+)$/.exec(ref);
  if (!match) throw new AttachmentError("invalid");
  try {
    return openArtifact(controlRoot, match[1], match[2]);
  } catch (error) {
    if (!(error instanceof ArtifactError)) throw new AttachmentError("unreadable");
    throw new AttachmentError(error.code === "refused" ? "unreadable" : error.code);
  }
}

export function inspectTelegramMedia(controlRoot: string, ref: string) {
  const opened = openTelegramMedia(controlRoot, ref);
  try {
    return mediaMetadata(opened, opened.path);
  } finally {
    closeSync(opened.fd);
  }
}

export function loadTelegramMedia(controlRoot: string, ref: string) {
  const opened = openTelegramMedia(controlRoot, ref);
  try {
    const metadata = mediaMetadata(opened, opened.path);
    const bytes = Buffer.alloc(opened.size);
    let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(opened.fd, bytes, offset, bytes.length - offset, offset);
      if (!count) throw new Error("Attachment changed while reading");
      offset += count;
    }
    return { bytes, ...metadata };
  } finally {
    closeSync(opened.fd);
  }
}

export function telegramMediaForm(
  media: ReturnType<typeof loadTelegramMedia>,
  chatId: number,
  caption: string,
  document = false,
): { method: string; body: FormData } {
  const method = document ? "sendDocument" : media.method;
  const field = method === "sendPhoto" ? "photo" : method === "sendVideo" ? "video" : "document";
  const body = new FormData();
  body.set("chat_id", String(chatId));
  body.set("caption", caption);
  body.set("parse_mode", "HTML");
  if (method !== "sendDocument") body.set("show_caption_above_media", "true");
  body.set(field, new Blob([new Uint8Array(media.bytes)], { type: media.mime }), media.filename);
  return { method, body };
}

export function telegramAlbumForm(media: ReturnType<typeof loadTelegramMedia>[], chatId: number, caption: string, document = false) {
  const body = new FormData();
  body.set("chat_id", String(chatId));
  // TDLib requires the same caption position on every item, even those without caption text.
  body.set(
    "media",
    JSON.stringify(
      media.map((file, index) => {
        const name = `file${index}`;
        body.set(name, new Blob([new Uint8Array(file.bytes)], { type: file.mime }), file.filename);
        return {
          type: document ? "document" : file.method === "sendPhoto" ? "photo" : "video",
          media: `attach://${name}`,
          ...(!document ? { show_caption_above_media: true } : {}),
          ...(index === 0 ? { caption, parse_mode: "HTML" } : {}),
        };
      }),
    ),
  );
  return { method: "sendMediaGroup", body };
}
