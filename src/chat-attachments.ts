import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { artifactRef, ensureArtifactDir, readArtifactBytes, stableUuid } from "./artifacts.ts";
import { modelCopy } from "./binary-results.ts";
import { Id, parse } from "./state.ts";
import { detectUpload, UPLOAD_MAX_BYTES, validUploadName, type ImagePart, type UploadRecord } from "./uploads.ts";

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

/** The ID names the file name and bytes, so the same file attached twice is one attachment. */
export function saveAttachment(controlRoot: string, scope: string, input: { filename: string; bytes: Buffer }): AttachmentRecord {
  const filename = validUploadName(input.filename),
    bytes = input.bytes;
  if (bytes.length === 0) throw new Error("Upload is empty");
  if (bytes.length > UPLOAD_MAX_BYTES) throw new Error("Upload exceeds the 20 MiB limit");
  const { kind, mime } = detectUpload(bytes),
    id = stableUuid(`${filename}\0${createHash("sha256").update(bytes).digest("hex")}`),
    record = { id, filename, kind, mime, size: bytes.length, ref: artifactRef(scope, relative(id, filename)) };
  const dir = join(ensureArtifactDir(controlRoot, scope), FOLDER, id),
    path = join(dir, filename);
  if (existsSync(path)) return record;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const temp = `${path}.${randomUUID()}.tmp`;
  writeFileSync(temp, bytes, { mode: 0o600, flag: "wx" });
  renameSync(temp, path);
  return record;
}

function fileName(controlRoot: string, scope: string, id: string): string | null {
  parse(Id, id);
  try {
    const [name] = readdirSync(join(controlRoot, "artifacts", scope, FOLDER, id)).filter((item) => !item.endsWith(".tmp"));
    return name ?? null;
  } catch {
    return null;
  }
}

/** Whether the chat's folder holds this attachment. */
export const attachmentExists = (controlRoot: string, scope: string, id: string) => fileName(controlRoot, scope, id) !== null;

export function deleteAttachment(controlRoot: string, scope: string, id: string): void {
  parse(Id, id);
  rmSync(join(controlRoot, "artifacts", scope, FOLDER, id), { recursive: true, force: true });
}

type Found = {
  id: string;
  filename: string;
  kind: AttachmentKind;
  mime: string;
  size: number;
  ref: string;
  bytes: Buffer;
  number?: number;
};
type Described = Found | { id: string; filename?: undefined };
const isFound = (item: Described): item is Found => item.filename !== undefined;

function describe(controlRoot: string, scope: string, ids: readonly string[]): Described[] {
  const items = ids.map((id): Described => {
    const filename = fileName(controlRoot, scope, id);
    if (!filename) return { id };
    try {
      const { bytes } = readArtifactBytes(controlRoot, scope, relative(id, filename), UPLOAD_MAX_BYTES);
      return { id, filename, ...detectUpload(bytes), size: bytes.length, ref: artifactRef(scope, relative(id, filename)), bytes };
    } catch {
      return { id };
    }
  });
  const images = items.filter((item): item is Found => isFound(item) && item.kind === "image");
  if (images.length > 1) images.forEach((item, index) => (item.number = index + 1));
  return items;
}

async function copyOf(item: Described): Promise<ImagePart | null> {
  if (!isFound(item) || item.kind !== "image") return null;
  const copy = await modelCopy(item.bytes, item.mime);
  return copy ? { type: "image", data: copy.data, mimeType: copy.mimeType } : null;
}
const label = (item: Described) => (isFound(item) && item.number ? `Image ${item.number}` : undefined);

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
    if (!isFound(item)) {
      lines.push(`- deleted attachment ${item.id}`);
      continue;
    }
    const copy = acceptsImages ? await copyOf(item) : null;
    if (copy) images.push({ id: item.id, label: label(item), part: copy });
    lines.push(
      `- ${label(item) ? `${label(item)} · ` : ""}${item.kind} · ${item.size} bytes${copy ? " · reduced copy attached" : ""} · ${item.ref}`,
    );
  }
  const folder = join(controlRoot, "artifacts", scope);
  const header = `${ATTACHMENT_HEADER}stored in this chat's artifacts folder ${folder}. Read one with projects_artifact_read (threadId is the id right after "artifact:", path is the rest) or the read tool at ${folder}/<path>; show an image with ![caption](ref); pass the ref or the absolute path to a worker. A PDF has no extracted text: read it with a shell tool such as pdftotext.]`;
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
    const copy = await copyOf(item);
    if (copy) images.push({ id: item.id, label: label(item), part: copy });
  }
  return images;
}
