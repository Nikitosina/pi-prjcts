// Unit: which Finder drops and pastes supply a full local path (web/path-drop.js). Failure cases: composer-paths-failures.md.
import assert from "node:assert/strict";
import { PathSource, pathsFromTransfer } from "../web/path-drop.js";
import { MAX_FILES, parseAttachments, refusalFor } from "../web/attachments.js";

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
          "Look at these\n\n[Attached files: project uploads; read with projects_upload_read, find with projects_search]\n- a · b <i>.png · image · 2048 bytes · upload 11111111-1111-1111-1111-111111111111 · image attached (reduced copy)\n- notes.md · text · 12 bytes · upload 22222222-2222-2222-2222-222222222222\n- deleted upload 33333333-3333-3333-3333-333333333333",
        ),
        {
          text: "Look at these",
          files: [
            { id: "11111111-1111-1111-1111-111111111111", filename: "a · b <i>.png", kind: "image", size: 2048 },
            { id: "22222222-2222-2222-2222-222222222222", filename: "notes.md", kind: "text", size: 12 },
            { id: "33333333-3333-3333-3333-333333333333", filename: "deleted upload", kind: "missing", size: 0 },
          ],
        },
      ),
  ],
  [
    "A10 a message that merely mentions the header keeps its text",
    () => {
      const text = "see [Attached files: project uploads; read with projects_upload_read, find with projects_search] in the docs";
      assert.deepEqual(parseAttachments(text), { text, files: [] });
    },
  ],
  ["empty transfer", () => assert.deepEqual(paths({}), { source: PathSource.None, paths: [] })],
];
let failed = 0;
for (const [name, run] of cases) {
  try {
    run();
    console.log(`ok   ${name}`);
  } catch (error) {
    failed++;
    console.log(`FAIL ${name}\n${error.message}`);
  }
}
if (failed) process.exit(1);
console.log(`${cases.length} passed`);
