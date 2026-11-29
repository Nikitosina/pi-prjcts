// Unit: which Finder drops and pastes supply a full local path (web/path-drop.js). Failure cases: composer-paths-failures.md.
import assert from "node:assert/strict";
import { PathSource, pathsFromTransfer } from "../web/path-drop.js";
import { MAX_FILES, imageNumbers, parseAttachments, refusalFor, sentFilesHtml } from "../web/attachments.js";
import { closeSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import {
  attachmentExists,
  attachmentImageCopies,
  attachmentMessage,
  deleteAttachment,
  modelParts,
  saveAttachment,
} from "../src/chat-attachments.ts";
import { chatArtifactScope, listArtifacts, openArtifact } from "../src/artifacts.ts";
import { ownerText } from "../src/chat-attachments.ts";
import { saveUpload } from "../src/uploads.ts";
import { searchProject } from "../src/knowledge-search.ts";

const [A, B, C, D, SCOPE] = ["1", "2", "3", "4", "5"].map(
  (n) => `${n.repeat(8)}-${n.repeat(4)}-${n.repeat(4)}-${n.repeat(4)}-${n.repeat(12)}`,
);
const HEADER = "[Attached files: stored in this chat's artifacts folder /x. Read one with projects_artifact_read.]";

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
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(rows)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}
const withHome = async (run) => {
  const root = mkdtempSync(join(tmpdir(), "chat-attachments-"));
  try {
    return await run(root, chatArtifactScope("11111111-1111-1111-1111-111111111111", "main"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
};
const hostCases = [
  [
    "S3/S4 an attachment lands under its chat's artifacts, is named by an artifact ref, and the type, size and name checks hold",
    () =>
      withHome(async (root, scope) => {
        const record = saveAttachment(root, scope, { filename: "notes.md", bytes: Buffer.from("# hi") });
        assert.equal(record.ref, `artifact:${scope}/attachments/${record.id}/notes.md`);
        assert.deepEqual(
          listArtifacts(root, scope).files.map((file) => file.path),
          [`attachments/${record.id}/notes.md`],
        );
        assert.equal(
          saveAttachment(root, scope, { filename: "notes.md", bytes: Buffer.from("# hi") }).id,
          record.id,
          "S10 same file, same attachment",
        );
        assert.notEqual(
          chatArtifactScope("11111111-1111-1111-1111-111111111111", "main"),
          chatArtifactScope("11111111-1111-1111-1111-111111111111", scope),
        );
        assert.throws(() => saveAttachment(root, scope, { filename: "../x.txt", bytes: Buffer.from("x") }), /plain file name/);
        assert.throws(() => saveAttachment(root, scope, { filename: "e.txt", bytes: Buffer.alloc(0) }), /empty/);
        assert.throws(() => saveAttachment(root, scope, { filename: "big.txt", bytes: Buffer.alloc(20 * 1024 * 1024 + 1, 97) }), /20 MiB/);
        assert.throws(() => saveAttachment(root, scope, { filename: "b.bin", bytes: Buffer.from([0, 1, 2, 255, 254]) }), /Unsupported/);
        assert.equal(listArtifacts(root, scope).files.length, 1, "S4 a refused file is never stored");
        deleteAttachment(root, scope, record.id);
        assert.equal(listArtifacts(root, scope).files.length, 0);
      }),
  ],
  [
    "R1 a symlink below the scope refuses a save and a delete and nothing outside the chat's folder is written or removed",
    () =>
      withHome(async (root, scope) => {
        const outside = mkdtempSync(join(tmpdir(), "outside-")),
          victim = join(outside, "victim.txt");
        writeFileSync(victim, "keep");
        const folder = join(root, "artifacts", scope, "attachments");
        mkdirSync(join(root, "artifacts", scope), { recursive: true });
        symlinkSync(outside, folder);
        assert.throws(() => saveAttachment(root, scope, { filename: "a.txt", bytes: Buffer.from("x") }), /symlink|real/i);
        assert.deepEqual(readdirSync(outside), ["victim.txt"], "R1 nothing written through the link");
        rmSync(folder);
        const record = saveAttachment(root, scope, { filename: "a.txt", bytes: Buffer.from("x") });
        const idDir = join(folder, record.id);
        rmSync(idDir, { recursive: true });
        symlinkSync(outside, idDir);
        assert.throws(() => deleteAttachment(root, scope, record.id), /symlink|real/i);
        assert.equal(readFileSync(victim, "utf8"), "keep");
        assert.equal(attachmentExists(root, scope, record.id), false, "R1 a linked folder is no attachment");
        rmSync(idDir);
        const again = saveAttachment(root, scope, { filename: "a.txt", bytes: Buffer.from("x") });
        const file = join(folder, again.id, "a.txt");
        rmSync(file);
        symlinkSync(victim, file);
        assert.throws(() => saveAttachment(root, scope, { filename: "a.txt", bytes: Buffer.from("x") }), /regular|symlink/i);
        assert.throws(() => deleteAttachment(root, scope, again.id), /regular|symlink/i);
        assert.equal(readFileSync(victim, "utf8"), "keep");
        rmSync(outside, { recursive: true });
      }),
  ],
  [
    "R5/R7/R8 kind and MIME are stored; notes.tmp and a 240-character name work; text files are not read on send",
    () =>
      withHome(async (root, scope) => {
        const tmp = saveAttachment(root, scope, { filename: "notes.tmp", bytes: Buffer.from("scratch") }),
          long = saveAttachment(root, scope, { filename: `${"n".repeat(236)}.txt`, bytes: Buffer.from("long") }),
          bare = saveAttachment(root, scope, { filename: "photo", bytes: png(40, 30) }),
          ts = saveAttachment(root, scope, { filename: "main.ts", bytes: Buffer.from("export {}") });
        for (const record of [tmp, long, bare, ts]) assert.equal(attachmentExists(root, scope, record.id), true, record.ref);
        assert.equal(openArtifact(root, scope, `attachments/${bare.id}/photo`).kind, "image");
        assert.equal(openArtifact(root, scope, `attachments/${bare.id}/photo`).mime, "image/png");
        assert.equal(openArtifact(root, scope, `attachments/${ts.id}/main.ts`).kind, "text");
        assert.equal(listArtifacts(root, scope).files.find((file) => file.path === `attachments/${bare.id}/photo`)?.kind, "image");
        assert.ok(!listArtifacts(root, scope).files.some((file) => file.path.endsWith(".meta")), "the record is not a listed artifact");
        const { content, images } = await attachmentMessage(root, scope, "see", [tmp.id, bare.id], true);
        assert.match(content, /notes\.tmp/);
        assert.equal(images.length, 1);
        rmSync(join(root, "artifacts", scope, "attachments", tmp.id, "notes.tmp"));
        const gone = await attachmentMessage(root, scope, "see", [tmp.id], true);
        assert.match(gone.content, /deleted attachment/, "R8 sizes and kinds come from the record, a missing file is only named");
      }),
  ],
  [
    "R6 ids of a project upload (a job queued before this change) still resolve and inline their image",
    () =>
      withHome(async (root, scope) => {
        const upload = await saveUpload(root, { filename: "old.png", bytes: png(40, 30) });
        const { content, images } = await attachmentMessage(root, scope, "old", [upload.id], true);
        assert.match(content, /old\.png · image · \d+ bytes · upload /);
        assert.equal(images.length, 1);
        assert.equal((await attachmentImageCopies(root, scope, [upload.id], [upload.id], true)).length, 1);
      }),
  ],
  [
    "R4 projects_search indexes the owner's own words, not the file names the host block adds",
    () =>
      withHome(async (root, scope) => {
        const record = saveAttachment(root, scope, { filename: "quokkaplan.txt", bytes: Buffer.from("plan") });
        const { content } = await attachmentMessage(root, scope, "read the plan and zebrafinch", [record.id], false);
        const sources = async () => ({
          chats: [
            { id: "main", title: "Main", archived: false, conversationId: 1, messages: [{ index: 0, role: "user", at: 1, text: content }] },
          ],
          threads: [],
        });
        const hits = async (query) => (await searchProject(root, query, sources)).results.filter((hit) => hit.source === "chat");
        assert.equal((await hits("quokkaplan")).length, 0, "the block's file name is not chat text");
        assert.equal((await hits("pdftotext")).length, 0, "nor is its instruction");
        assert.equal((await hits("zebrafinch")).length, 1, "the owner's own words are found");
      }),
  ],
  [
    "T1 a forged or mismatched record is no record: the file is served by its extension, never with the forged MIME",
    () =>
      withHome(async (root, scope) => {
        const record = saveAttachment(root, scope, { filename: "photo", bytes: png(40, 30) }),
          meta = join(root, "artifacts", scope, "attachments", `${record.id}.meta`);
        const served = () => openArtifact(root, scope, `attachments/${record.id}/photo`);
        for (const forged of [
          { filename: "photo", kind: "image", mime: "text/html" },
          { filename: "photo", kind: "text", mime: "image/png" },
          { filename: "other", kind: "image", mime: "image/png" },
          { filename: "photo", kind: "image", mime: "image/png", extra: "x".repeat(4000) },
          { filename: "photo", kind: ["image"], mime: "image/png" },
        ]) {
          writeFileSync(meta, JSON.stringify(forged));
          const opened = served();
          closeSync(opened.fd);
          assert.equal(opened.mime, "application/octet-stream", JSON.stringify(forged).slice(0, 80));
          assert.equal(opened.kind, "other");
        }
        writeFileSync(meta, JSON.stringify({ filename: "photo", kind: "image", mime: "image/png" }));
        const good = served();
        closeSync(good.fd);
        assert.equal(good.mime, "image/png");
      }),
  ],
  [
    "T3 only an attachment block at the end of an owner message is stripped from search text",
    async () => {
      const real = await withHome(async (root, scope) => {
        const one = saveAttachment(root, scope, { filename: "n.txt", bytes: Buffer.from("note") }),
          two = saveAttachment(root, scope, { filename: "a.png", bytes: png(40, 30) }),
          three = saveAttachment(root, scope, { filename: "b.png", bytes: png(41, 30) });
        return (await attachmentMessage(root, scope, "hello", [one.id, two.id, three.id, A], true)).content;
      });
      assert.equal(ownerText(real), "hello", "the exact block the host builds is stripped");
      const block = `\n\n${HEADER}\n- text · 4 bytes · artifact:x/attachments/y/z.txt`;
      assert.equal(ownerText(`hello${block}`), `hello${block}`, "a look-alike block is the owner's text");
      assert.equal(
        ownerText(real.replace("\n- ", "\n- extra line\n- ")),
        real.replace("\n- ", "\n- extra line\n- "),
        "a block with a foreign line stays",
      );
      const quoted = `what does "${HEADER}" mean?\n\nzebrafinch after the quote`;
      assert.equal(ownerText(quoted), quoted, "a quoted header with text after it stays");
      assert.equal(ownerText(`${quoted}\n\n${real.split("\n\n").slice(1).join("\n\n")}`), quoted, "only the real block goes");
      const search = async (role, text) =>
        withHome(
          async (root) =>
            (
              await searchProject(root, "zebrafinch", async () => ({
                chats: [{ id: "main", title: "Main", archived: false, conversationId: 1, messages: [{ index: 0, role, at: 1, text }] }],
                threads: [],
              }))
            ).results.filter((hit) => hit.source === "chat").length,
        );
      let found = 0;
      await withHome(async (root) => {
        const sources = async () => ({
          chats: [
            { id: "main", title: "Main", archived: false, conversationId: 1, messages: [{ index: 0, role: "user", at: 1, text: quoted }] },
          ],
          threads: [],
        });
        found = (await searchProject(root, "zebrafinch", sources)).results.filter((hit) => hit.source === "chat").length;
      });
      assert.equal(found, 1, "the text after a quoted header is searchable");
      assert.equal(await search("assistant", `zebrafinch${block}`), 1, "an assistant message is indexed verbatim");
    },
  ],
  [
    "T5 an unreadable upload record elsewhere does not break a send; only the ids not in the chat are looked up",
    () =>
      withHome(async (root, scope) => {
        mkdirSync(join(root, "uploads"), { recursive: true });
        writeFileSync(join(root, "uploads", `${"9".repeat(8)}-9999-9999-9999-${"9".repeat(12)}.json`), "{not json");
        const record = saveAttachment(root, scope, { filename: "a.txt", bytes: Buffer.from("x") });
        const { content } = await attachmentMessage(root, scope, "hi", [record.id, A], true);
        assert.match(content, /a\.txt|text · 1 bytes/);
        assert.match(content, new RegExp(`deleted attachment ${A}`));
      }),
  ],
  [
    "N1/N2/S5 several images are labelled in attach order in the block and before each image the model sees; a PDF or text takes no number",
    () =>
      withHome(async (root, scope) => {
        const one = saveAttachment(root, scope, { filename: "one.png", bytes: png(40, 30) }),
          note = saveAttachment(root, scope, { filename: "n.txt", bytes: Buffer.from("note") }),
          two = saveAttachment(root, scope, { filename: "two.png", bytes: png(41, 30) }),
          pdf = saveAttachment(root, scope, { filename: "d.pdf", bytes: Buffer.from("%PDF-1.4 x") });
        const ids = [one.id, note.id, two.id, pdf.id];
        const { content, images } = await attachmentMessage(root, scope, "compare", ids, true);
        assert.match(content, /^compare\n\n\[Attached files: stored in this chat's artifacts folder /);
        assert.match(content, /- Image 1 · image · \d+ bytes · reduced copy attached · artifact:\S+\/one\.png/);
        assert.match(content, /- text · 4 bytes · artifact:\S+\/n\.txt/);
        assert.match(content, /- Image 2 · image · \d+ bytes · reduced copy attached · artifact:\S+\/two\.png/);
        assert.match(content, /- pdf · 10 bytes · artifact:\S+\/d\.pdf/);
        assert.match(content, /A PDF has no extracted text/);
        assert.deepEqual(
          images.map((image) => [image.id, image.label]),
          [
            [one.id, "Image 1"],
            [two.id, "Image 2"],
          ],
        );
        const parts = modelParts(content, images);
        assert.deepEqual(
          parts.map((part) => (part.type === "image" ? "image" : part.text === content ? "message" : part.text)),
          ["message", "Image 1", "image", "Image 2", "image"],
        );
        const again = await attachmentImageCopies(root, scope, ids, [one.id, two.id], true);
        assert.deepEqual(
          again.map((image) => image.label),
          ["Image 1", "Image 2"],
          "S8 a retry rebuilds the same labels",
        );
        const plain = await attachmentMessage(root, scope, "x", ids, false);
        assert.equal(plain.images.length, 0, "S5 a model without images gets none");
        assert.match(plain.content, /- Image 1 · image · \d+ bytes · artifact:/);
        assert.doesNotMatch(plain.content, /reduced copy attached/);
        const single = await attachmentMessage(root, scope, "x", [one.id, note.id], true);
        assert.doesNotMatch(single.content, /Image 1/, "one image is not numbered");
        assert.deepEqual(
          modelParts(single.content, single.images).map((part) => part.type),
          ["text", "image"],
        );
        deleteAttachment(root, scope, note.id);
        assert.match((await attachmentMessage(root, scope, "x", [note.id], true)).content, /- deleted attachment /);
      }),
  ],
];
const transfer = ({ data = {}, files = 0 } = {}) => ({
  types: [...Object.keys(data), ...(files ? ["Files"] : [])],
  files: { length: files },
  getData: (type) => data[type] ?? "",
});
const paths = (data, files) => pathsFromTransfer(transfer({ data, files }));
const cases = [
  [
    "P1 uri-list file URL becomes a plain path",
    () =>
      assert.deepEqual(paths({ "text/uri-list": "file:///Users/a/notes.txt\r\n" }), {
        source: PathSource.Path,
        paths: ["/Users/a/notes.txt"],
      }),
  ],
  [
    "P1 text/plain made only of file URLs counts",
    () => assert.deepEqual(paths({ "text/plain": "file:///tmp/a.txt" }).paths, ["/tmp/a.txt"]),
  ],
  [
    "P2 spaces, hash, percent and Unicode decode once",
    () =>
      assert.deepEqual(paths({ "text/uri-list": "file:///Users/a/Мои%20файлы/100%25%20%23%231%20%E2%82%AC.txt" }).paths, [
        "/Users/a/Мои файлы/100% ##1 €.txt",
      ]),
  ],
  [
    "P2 decomposed Unicode is kept as the URL gave it",
    () => assert.deepEqual(paths({ "text/uri-list": "file:///a/e%CC%81.txt" }).paths, ["/a/e\u0301.txt"]),
  ],
  [
    "P1 localhost host and a directory slash",
    () => assert.deepEqual(paths({ "text/uri-list": "file://localhost/Users/a/Dir/" }).paths, ["/Users/a/Dir"]),
  ],
  [
    "P11 every line is one path; comments are skipped",
    () =>
      assert.deepEqual(paths({ "text/uri-list": "# Finder\r\nfile:///a/one%20two.txt\r\nfile:///b/c.txt\r\n" }).paths, [
        "/a/one two.txt",
        "/b/c.txt",
      ]),
  ],
  [
    "P3 a remote host is not a local path",
    () => assert.equal(paths({ "text/uri-list": "file://server/share/a.txt" }).source, PathSource.None),
  ],
  [
    "P3 an https link is left to the browser",
    () => assert.equal(paths({ "text/uri-list": "https://example.com/a" }).source, PathSource.None),
  ],
  ["P3 a malformed escape is refused", () => assert.equal(paths({ "text/uri-list": "file:///a/%E0%A4%A" }).source, PathSource.None)],
  ["P3 a NUL byte is refused", () => assert.equal(paths({ "text/uri-list": "file:///a/b%00c" }).source, PathSource.None)],
  [
    "P3 one bad line refuses the whole transfer",
    () => assert.equal(paths({ "text/uri-list": "file:///a/b\r\nhttps://x.y" }).source, PathSource.None),
  ],
  [
    "A1 a File alone is an attachment and invents no path",
    () => assert.deepEqual(pathsFromTransfer(transfer({ files: 1 })), { source: PathSource.Files, paths: [] }),
  ],
  [
    "A1 a File with a basename in text/plain is an attachment",
    () => assert.deepEqual(paths({ "text/plain": "notes.txt" }, 1), { source: PathSource.Files, paths: [] }),
  ],
  [
    "A1 a File wins over a file URL",
    () => assert.deepEqual(paths({ "text/uri-list": "file:///a/b.txt" }, 1), { source: PathSource.Files, paths: [] }),
  ],
  [
    "P6 plain text, even a path, is left to the browser",
    () => assert.deepEqual(paths({ "text/plain": "/Users/a/Copy as Pathname.txt" }), { source: PathSource.None, paths: [] }),
  ],
  ["P3 a relative file URL names no absolute path", () => assert.equal(paths({ "text/plain": "file:notes.txt" }).source, PathSource.None)],
  [
    "P3 an encoded slash would add a directory",
    () => assert.equal(paths({ "text/uri-list": "file:///tmp/a%2Fb" }).source, PathSource.None),
  ],
  [
    "A1 a File next to an absolute path in text/plain is an attachment",
    () => assert.deepEqual(paths({ "text/plain": "/Users/a/My File.txt" }, 1), { source: PathSource.Files, paths: [] }),
  ],
  [
    "P6 a note above a file URL in text/plain is not dropped",
    () => assert.equal(paths({ "text/plain": "# Keep this note\nfile:///tmp/a" }).source, PathSource.None),
  ],
  [
    "P1 single-slash absolute file URL",
    () => assert.deepEqual(paths({ "text/uri-list": "file:/tmp/My%20File.txt" }).paths, ["/tmp/My File.txt"]),
  ],
  [
    "A7 a file over 20 MiB is refused before upload, naming the limit and the supported types",
    () => {
      const note = refusalFor({ name: "big.txt", size: 21 * 1024 * 1024, type: "text/plain" }, 0);
      assert.match(note, /big\.txt/);
      assert.match(note, /20 MiB/);
      assert.match(note, /PDF, PNG, JPEG, WebP/);
    },
  ],
  ["A7 an empty file is refused", () => assert.match(refusalFor({ name: "e.txt", size: 0, type: "text/plain" }, 0), /empty/)],
  [
    "A7 video and archives are refused before upload; text, code, PDF, PNG and an unknown type are left to the host",
    () => {
      for (const type of ["video/mp4", "audio/mpeg", "image/gif", "application/zip"])
        assert.match(refusalFor({ name: "x", size: 5, type }, 0), /not supported/, type);
      for (const type of ["text/plain", "application/pdf", "image/png", "", "application/octet-stream", "text/x-python"])
        assert.equal(refusalFor({ name: "x", size: 5, type }, 0), null, type);
    },
  ],
  ["A7 the eleventh file is refused", () => assert.match(refusalFor({ name: "x", size: 5, type: "" }, MAX_FILES), /at most 10/)],
  [
    "A10 the attachment block of a sent message becomes files and leaves the text",
    () =>
      assert.deepEqual(
        parseAttachments(
          `Look at these\n\n${HEADER}\n- Image 1 · image · 2048 bytes · reduced copy attached · artifact:${SCOPE}/attachments/${A}/a · b <i>.png\n- Image 2 · image · 7 bytes · artifact:${SCOPE}/attachments/${B}/c.png\n- text · 12 bytes · artifact:${SCOPE}/attachments/${C}/notes.md\n- deleted attachment ${D}`,
        ),
        {
          text: "Look at these",
          files: [
            { id: A, filename: "a · b <i>.png", kind: "image", size: 2048, ref: `${SCOPE}/attachments/${A}/a · b <i>.png` },
            { id: B, filename: "c.png", kind: "image", size: 7, ref: `${SCOPE}/attachments/${B}/c.png` },
            { id: C, filename: "notes.md", kind: "text", size: 12, ref: `${SCOPE}/attachments/${C}/notes.md` },
            { id: D, filename: "deleted attachment", kind: "missing", size: 0 },
          ],
        },
      ),
  ],
  [
    "A10 a message that merely mentions the header keeps its text",
    () => {
      const text = "see [Attached files: stored in the docs] in the docs";
      assert.deepEqual(parseAttachments(text), { text, files: [] });
    },
  ],
  [
    "N3 images are numbered in attach order only when there are several; other files never take a number",
    () => {
      const img = (name) => ({ kind: "image", filename: name }),
        doc = { kind: "text", filename: "n.md" };
      const several = [img("a"), doc, img("b"), img("c")];
      assert.deepEqual([...imageNumbers(several).values()], [1, 2, 3]);
      assert.equal(imageNumbers(several).has(doc), false);
      assert.equal(imageNumbers([img("a"), doc]).size, 0);
    },
  ],
  [
    "N3 a badge names its image and only a several-image message has one",
    () => {
      const file = (id, kind) => ({ id, filename: `${kind}.x`, kind, size: 5, ref: `${SCOPE}/attachments/${id}/${kind}.x` });
      const html = sentFilesHtml([file(A, "image"), file(B, "image"), file(C, "text")]);
      assert.deepEqual(
        [...html.matchAll(/aria-label="(Image \d)"/g)].map((m) => m[1]),
        ["Image 1", "Image 2"],
      );
      assert.doesNotMatch(sentFilesHtml([file(A, "image"), file(C, "text")]), /num-badge/);
      assert.match(html, /data-artifact="[^"]+\/attachments\//);
      assert.doesNotMatch(html, /data-upload/);
    },
  ],
  ...hostCases,
  ["empty transfer", () => assert.deepEqual(paths({}), { source: PathSource.None, paths: [] })],
];
let failed = 0;
for (const [name, run] of cases) {
  try {
    await run();
    console.log(`ok   ${name}`);
  } catch (error) {
    failed++;
    console.log(`FAIL ${name}\n${error.message}`);
  }
}
if (failed) process.exit(1);
console.log(`${cases.length} passed`);
