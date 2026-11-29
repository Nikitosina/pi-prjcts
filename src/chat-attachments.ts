import { createHash, randomUUID } from "node:crypto";
import { closeSync, lstatSync, mkdirSync, readFile, renameSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { artifactRef, attachmentMetaPath, ensureArtifactDir, openArtifact, readAttachmentMeta, stableUuid } from "./artifacts.ts";
import { modelCopy } from "./binary-results.ts";
import { Id, parse } from "./state.ts";
import {
  detectUpload,
  uploadRecord,
  UPLOAD_MAX_BYTES,
  uploadModelCopy,
  validUploadName,
  type ImagePart,
  type UploadRecord,
} from "./uploads.ts";

/** Owner files attached in a chat's composer live in that chat's artifacts folder (`attachments/<id>/<file name>`), not among the project's uploads. */
const FOLDER = "attachments";
export type AttachmentKind = UploadRecord["kind"];
export type AttachmentRecord = {
  id: string;
  filename: string;
  kind: AttachmentKind;
  mime: string;
  size: number;
  /** `artifact:<chat scope>/attachments/<id>/<file name>`. */
  ref: string;
};
export type AttachedImage = { id: string; label?: string; part: ImagePart };

export const ATTACHMENT_HEADER = "[Attached files: ";
const relative = (id: string, filename: string) => `${FOLDER}/${id}/${filename}`;

/** `attachments` or `attachments/<id>` below the scope, every folder on the way a real directory (never a link); null when absent and not created. */
function realFolder(controlRoot: string, scope: string, id: string | undefined, create: boolean): string | null {
  let path = ensureArtifactDir(controlRoot, scope);
  for (const name of id ? [FOLDER, id] : [FOLDER]) {
    path = join(path, name);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat) {
      if (!create) return null;
      mkdirSync(path, { mode: 0o700 });
    } else if (!stat.isDirectory()) throw new Error("Attachment folder is not a real directory (symlink refused)");
  }
  return path;
}
/** Size of a regular file, null when absent; a link or special file is refused. */
function regularSize(path: string): number | null {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile()) throw new Error("Attachment is not a regular file (symlink refused)");
  return stat.size;
}
function place(folder: string, path: string, bytes: Buffer) {
  const stage = join(folder, `.stage-${randomUUID()}`);
  writeFileSync(stage, bytes, { mode: 0o600, flag: "wx" });
  renameSync(stage, path);
}

/** The ID names the file name and bytes, so the same file attached twice is one attachment. */
export function saveAttachment(controlRoot: string, scope: string, input: { filename: string; bytes: Buffer }): AttachmentRecord {
  const filename = validUploadName(input.filename),
    bytes = input.bytes;
  if (bytes.length === 0) throw new Error("Upload is empty");
  if (bytes.length > UPLOAD_MAX_BYTES) throw new Error("Upload exceeds the 20 MiB limit");
  const { kind, mime } = detectUpload(bytes),
    id = stableUuid(`${filename}\0${createHash("sha256").update(bytes).digest("hex")}`),
    record = { id, filename, kind, mime, size: bytes.length, ref: artifactRef(scope, relative(id, filename)) };
  const folder = realFolder(controlRoot, scope, undefined, true)!,
    idDir = realFolder(controlRoot, scope, id, true)!,
    path = join(idDir, filename),
    metaPath = join(folder, `${id}.meta`);
  if (regularSize(path) === null) place(folder, path, bytes);
  if (regularSize(metaPath) === null) place(folder, metaPath, Buffer.from(JSON.stringify({ filename, kind, mime })));
  return record;
}

type Located = { filename: string; kind: AttachmentKind; mime: string; size: number };
function locate(controlRoot: string, scope: string, id: string): Located | null {
  parse(Id, id);
  try {
    const idDir = realFolder(controlRoot, scope, id, false);
    const meta = idDir && readAttachmentMeta(join(controlRoot, "artifacts", scope), id);
    if (!idDir || !meta) return null;
    const size = regularSize(join(idDir, validUploadName(meta.filename)));
    return size === null ? null : { ...meta, size };
  } catch {
    return null;
  }
}

/** Whether the chat's folder holds this attachment. */
export const attachmentExists = (controlRoot: string, scope: string, id: string) => locate(controlRoot, scope, id) !== null;

/** Removes the file, its record and the id folder only; a link anywhere on the way refuses the delete. */
export function deleteAttachment(controlRoot: string, scope: string, id: string): void {
  parse(Id, id);
  const idDir = realFolder(controlRoot, scope, id, false);
  if (!idDir) return;
  const meta = readAttachmentMeta(join(controlRoot, "artifacts", scope), id);
  if (meta) {
    const file = join(idDir, validUploadName(meta.filename));
    if (regularSize(file) !== null) unlinkSync(file);
  }
  const metaPath = join(controlRoot, "artifacts", scope, attachmentMetaPath(id));
  if (regularSize(metaPath) !== null) unlinkSync(metaPath);
  rmdirSync(idDir);
}

type Described = {
  id: string;
  /** Absent when the file is gone. */
  filename?: string;
  kind?: AttachmentKind;
  mime?: string;
  size?: number;
  /** `artifact:` ref, or `upload <id>` for a project upload named by a job queued before attachments moved to artifacts. */
  ref?: string;
  legacy?: boolean;
  number?: number;
};

function describe(controlRoot: string, scope: string, ids: readonly string[]): Described[] {
  const items = ids.map((id): Described => {
    const found = locate(controlRoot, scope, id);
    if (found) return { id, ...found, ref: artifactRef(scope, relative(id, found.filename)) };
    try {
      const old = uploadRecord(controlRoot, id);
      return { id, filename: old.filename, kind: old.kind, mime: old.mime, size: old.size, ref: `upload ${id}`, legacy: true };
    } catch {
      return { id };
    }
  });
  const images = items.filter((item) => item.kind === "image" && !item.legacy);
  if (images.length > 1) images.forEach((item, index) => (item.number = index + 1));
  return items;
}

/** Reads one image file asynchronously and reduces it; only called for images that go to the model. */
async function copyOf(controlRoot: string, scope: string, item: Described): Promise<ImagePart | null> {
  if (item.kind !== "image") return null;
  if (item.legacy) return uploadModelCopy(controlRoot, item.id).catch(() => null);
  try {
    const opened = openArtifact(controlRoot, scope, relative(item.id, item.filename!));
    try {
      if (opened.size > UPLOAD_MAX_BYTES) return null;
      const copy = await modelCopy(await promisify(readFile)(opened.fd), item.mime!);
      return copy ? { type: "image", data: copy.data, mimeType: copy.mimeType } : null;
    } finally {
      closeSync(opened.fd);
    }
  } catch {
    return null;
  }
}
const label = (item: Described) => (item.number ? `Image ${item.number}` : undefined);

const HEADER_HEAD = `${ATTACHMENT_HEADER}stored in this chat's artifacts folder `;
const HEADER_TAIL = `. Read one with projects_artifact_read (threadId is the id right after "artifact:", path is the rest) or the read tool at `;
const HEADER_END = `/<path>; show an image with ![caption](ref); pass the ref or the absolute path to a worker. A PDF has no extracted text: read it with a shell tool such as pdftotext.]`;
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const BLOCK_LINE = new RegExp(
  `^- (deleted attachment ${UUID}|(Image \\d+ · )?(image|text|pdf) · \\d+ bytes( · reduced copy attached)? · artifact:${UUID}/attachments/${UUID}/[^\\n]+|[^\\n]+ · (image|text|pdf) · \\d+ bytes · upload ${UUID}( · image attached \\(reduced copy\\))?)$`,
);
/** Whether `block` is exactly what `attachmentMessage` appends: its header, then one line per file. */
function isHostBlock(block: string): boolean {
  const [header, ...lines] = block.split("\n"),
    folder = header.startsWith(HEADER_HEAD) ? header.slice(HEADER_HEAD.length, header.indexOf(HEADER_TAIL)) : "";
  return (
    header === `${HEADER_HEAD}${folder}${HEADER_TAIL}${folder}${HEADER_END}` &&
    folder !== "" &&
    lines.length > 0 &&
    lines.every((line) => BLOCK_LINE.test(line))
  );
}
/** An owner message's own text: only a block the host appended at its very end is cut; anything else, a quoted header included, stays. */
export function ownerText(text: string): string {
  const at = text.lastIndexOf(`\n\n${ATTACHMENT_HEADER}`);
  return at >= 0 && isHostBlock(text.slice(at + 2)) ? text.slice(0, at) : text;
}

/** The text parts the model gets: the message, then each reduced image copy, behind its "Image N" label when the message has several images. */
export function modelParts(content: string, images: readonly AttachedImage[]) {
  return images.length
    ? [
        { type: "text" as const, text: content },
        ...images.flatMap(({ label, part }) => (label ? [{ type: "text" as const, text: label }, part] : [part])),
      ]
    : content;
}

/** An owner message's text with its attachment block naming each file by artifact ref, and the reduced image copies that go in inline. */
export async function attachmentMessage(
  controlRoot: string,
  scope: string,
  text: string,
  ids: readonly string[] | undefined,
  acceptsImages: boolean,
): Promise<{ content: string; images: AttachedImage[] }> {
  if (!ids?.length) return { content: text, images: [] };
  const items = describe(controlRoot, scope, ids),
    images: AttachedImage[] = [];
  const lines: string[] = [];
  for (const item of items) {
    // A deleted file stays named, not fatal; `message` validates the IDs up front.
    if (!item.filename) {
      lines.push(`- deleted attachment ${item.id}`);
      continue;
    }
    const copy = acceptsImages ? await copyOf(controlRoot, scope, item) : null;
    if (copy) images.push({ id: item.id, label: label(item), part: copy });
    lines.push(
      item.legacy
        ? `- ${item.filename} · ${item.kind} · ${item.size} bytes · ${item.ref}${copy ? " · image attached (reduced copy)" : ""}`
        : `- ${label(item) ? `${label(item)} · ` : ""}${item.kind} · ${item.size} bytes${copy ? " · reduced copy attached" : ""} · ${item.ref}`,
    );
  }
  const folder = join(controlRoot, "artifacts", scope);
  const header = `${HEADER_HEAD}${folder}${HEADER_TAIL}${folder}${HEADER_END}`;
  return { content: `${text}\n\n${header}\n${lines.join("\n")}`, images };
}

/** The reduced image copies of the given attachments, for content whose text was saved earlier; `only` limits them to the images that went in. */
export async function attachmentImageCopies(
  controlRoot: string,
  scope: string,
  ids: readonly string[] | undefined,
  only: readonly string[] | undefined,
  acceptsImages: boolean,
): Promise<AttachedImage[]> {
  if (!ids?.length || !acceptsImages) return [];
  const images: AttachedImage[] = [];
  for (const item of describe(controlRoot, scope, ids)) {
    if (only && !only.includes(item.id)) continue;
    const copy = await copyOf(controlRoot, scope, item);
    if (copy) images.push({ id: item.id, label: label(item), part: copy });
  }
  return images;
}
