# Composer: full file path from Finder drops and pastes: failure modes (recorded before implementation)

Verify through a private host, fake model, headless Chrome. Chrome cannot be given a real Finder drag, so the browser script feeds synthetic `DataTransfer` objects and says so; only the unit script's transfer shapes describe what real browsers may send.

- P1 A drop or paste carrying a `file:` URL (`text/uri-list`, or `text/plain` made only of `file:` URLs) inserts the URL, a percent-encoded path, or only the basename instead of the decoded plain path.
- P2 A path with spaces, `#`, `%` or Unicode is mangled: left percent-encoded, decoded twice, or normalized to another Unicode form.
- P3 A `file:` URL with a remote host (`file://server/share/a`), a non-file link (`https://…`), a malformed escape, or a NUL byte is turned into a path anyway.
- P4 A transfer with only a `File` (what a browser may give for a Finder drag; unconfirmed without a native Finder check) gets a guessed path built from `file.name`, or the browser navigates to the file and the draft is lost, or nothing tells the owner why nothing happened.
- P5 A paste of a Finder-copied file inserts its basename from `text/plain` next to a `File` item.
- P6 A plain-text paste, including a path from Finder's "Copy as Pathname", no longer takes the browser's default path (undo, selection replace).
- P7 The insertion lands at the start or end of the draft instead of the caret, replaces the draft, drops the selection on paste, or leaves the caret before the inserted text.
- P8 The insertion sends the message, or skips the `input` event so the textarea height and the slash menu stay stale.
- P9 File contents are read, uploaded or kept (`FileReader`, `arrayBuffer`, `text()`, a fetch) to resolve a path.
- P10 The handlers reach beyond the composer: a page-wide drop handler, or the Host agent composer changes.
- P11 Several dropped files are joined with a space, so a path with spaces becomes ambiguous.
- P12 An insertion over the textarea's `maxlength` is cut silently.
- P13 A relative `file:` text (`file:notes.txt`) or an encoded slash (`%2F`) is turned into a path the source did not name.
- P14 A File next to an absolute path in `text/plain` is treated as name-only, so the supplied path is lost.
- P15 A `#` line in plain text is dropped as a URI-list comment.

# Composer: file attachments (paperclip, drop, paste): failure modes (recorded before implementation)

A dropped or pasted File is an upload (`POST /upload?project=`), not a path. A `file:` URL text with no File still becomes a plain path (P1-P15 above, except where a File is present: A1). The Host agent composer has no project, so it takes no attachments (A12).

- A1 A transfer that carries a File still inserts a path or shows the old "Copy as Pathname" note instead of attaching the File (a File next to a `file:` URL or a basename in `text/plain` included).
- A2 The paperclip is missing, is not a focusable button, does not open a multi-file picker, or the picker adds only the first file. Picking the same file twice in a row does nothing because the input kept its value.
- A3 Dragging files over the chat shows no drop zone, or the zone stays after a drop, a leave, a cancelled drag or Esc; a drag of plain text lights it up.
- A4 A drop outside the textarea (on the zone) is not handled and the browser navigates to the file, losing the page.
- A5 A paste of an image or file attaches nothing, or also pastes its file name as text next to the chip. A paste of plain text stops using the browser's default.
- A6 A chip lacks the file name, kind, size or a remove button; an image chip has no thumbnail; the upload shows no progress; the remove button is not reachable or operable by keyboard; the chip text overflows a 390 px screen.
- A7 A refused file (unsupported type, over 20 MiB, empty, more than 10 files, host refusal) is silent, loses the draft text, blocks the other files of the same drop, or the error does not name the supported types and the limit. A file over 20 MiB is still sent to the host.
- A8 Send works while an upload is in progress (the message goes without the file), or is blocked with no visible reason, or stays blocked after the upload failed or was removed.
- A9 A sent message with no text but with attachments is refused or sent with an empty bubble; attachments of a refused message are lost instead of coming back with the restored text, or are sent twice.
- A10 The sent owner message shows the raw `[Attached files: …]` block instead of chips; an image has no thumbnail or does not open the full image; a file chip does not open or download the upload; a deleted upload breaks the bubble; a file name with markup or `·` breaks the parse or injects HTML.
- A11 Pending send, Retry and a reload drop the attachments: Retry sends a different attachment list than the first attempt, so the host refuses the repeated request id.
- A12 The Host agent composer shows a paperclip, uploads to a project it has none of, or a drop on it navigates the page without telling why.
- A13 Attached-but-unsent files vanish or move to another chat on a chat switch; an upload that finishes after the switch lands in the chat now open instead of the chat it was started in.
- A14 A remote project uploads to the local host, or the upload through the relay tunnel fails because the body is not a chunkable body.
- A15 File contents are read into the page (`FileReader`, `text()`) for anything but the upload body or an image preview URL.

Draft rule (settled): the files of an unsent composer belong to the chat's draft for the page's lifetime. Switching chats keeps them; a reload drops the chips (the uploads stay in the project's uploads). Contents never go into the localStorage draft.

## Review round 1

- A16 A refused message whose text came back after a reload has no files in the tray: the bubble must keep Retry until the composer holds its files too, and a restore or Dismiss moves text and files together.
- A17 The same file picked twice is one upload id: the tray keeps one chip, so the message never repeats an id.
- A18 A clipboard with a File and its path or file URL as text attaches the File and types no path.
- A19 An image sent as an attachment shows once: the reduced copy the host sends to the model is not drawn next to its thumbnail.
- A20 Sending different text or files than a refused message's never retires that message's bubble or recovery handle; Dismiss and restore act only when the tray holds exactly the message's files (nothing uploading, failed or extra).

## Round 2: attachments live in the chat's artifacts, images are numbered (recorded before the change)

A composer attachment is `POST /upload?project=&chat=` and lands in `<project home>/artifacts/<chat scope>/attachments/<id>/<file name>` (`chatArtifactScope`), not among the project's uploads. A project upload (no `chat`) is unchanged.

- S1 An attachment shows up in `upload-list`, the Knowledge tab or `projects_search`.
- S2 The block the coordinator receives names no `artifact:` ref (or one in another chat's folder), so `projects_artifact_read` refuses it as an unknown thread, or the model cannot tell where the file is.
- S3 A file is stored under the wrong scope (another chat, another project), or `main` and a chat share a folder; a path with `..` or a name with a separator escapes the folder.
- S4 The 20 MiB limit, the empty-file refusal or the type check no longer applies; a binary file is stored before being refused.
- S5 A reduced image copy no longer reaches an image-capable model, or reaches one that does not accept images; the full image goes in.
- S6 A PDF is accepted but nothing tells the coordinator its text is not extracted.
- S7 Removing a chip leaves its file in artifacts; removing a chip deletes a file a sent message names (the same bytes attached again after a send); the delete reaches another host.
- S8 Pending send, Retry or a reload resends different files, or the host refuses the repeated request id; a Retry rebuilds the images without their labels.
- S9 A remote project's upload lands on the local host, or `chat` is dropped on the way through the tunnel.
- S10 The same file picked twice is two attachments.
- S11 A sent message's thumbnail or file chip reads from `/uploads/`, or a file name with markup or `·` breaks the block parse.
- N1 Several images are not labelled "Image 1", "Image 2", … in attach order in the block; one image is labelled anyway; a PDF or text file takes a number.
- N2 The model gets its images with no text part "Image N" before each of them; a single image gets a label.
- N3 Chips and sent thumbnails show no badge with several images, show one with a single image, or number a non-image.
- N4 Removing a chip leaves a gap or a stale number on the others; the badge has no accessible name or is cut off at 390 px or in the dark theme.
- N5 A coordinator chat's artifacts folder is not a known thread of `projects_artifact_read` and `projects_artifacts_list`.

## Round 3: review of b4edfba (recorded before the fixes)

- R1 A symlink at `artifacts/<scope>/attachments`, at `attachments/<id>` or at the final file lets a save write outside the chat's folder, or lets a delete remove a file elsewhere. Every write and delete checks with lstat that each folder below the scope is a real directory and the file is a regular file, and deletes only that file and its id folder.
- R2 A removed chip's file is kept or deleted by a job of another chat. Only jobs of the same chat count. Known edge, not fixed: the same bytes attached in two tabs of one chat share one attachment, so removing the chip in one tab deletes the file the other tab still holds (its send then fails with "Unknown attachment for this chat" and the chip can be removed and attached again).
- R3 Removing a chip while it uploads leaves the file stored after the reply arrives; a failed `attachment-delete` is swallowed with no sign to the owner.
- R4 The host-generated block (`[Attached files: …` and its lines) is indexed as chat text, so `projects_search` finds a message by a file name it never typed. Only the owner's own text is indexed.
- R5 `main.ts` served by the artifact route or `projects_artifact_read` has the kind of its extension, not of its bytes: an extensionless image is "other", a text file named `main.ts` is fine only by luck. The detected kind and MIME are stored with the attachment and used when serving it.
- R6 A pending job queued before this change names project upload ids: restart recovery and Retry report them as "deleted attachment" and drop the image. Ids unknown to the chat fall back to the project's uploads.
- R7 `notes.tmp` is invisible to the folder (names ending `.tmp` are skipped as staging files); a 240-character valid name plus a staging suffix exceeds the 255-byte file name limit. Staging uses a host-chosen short name.
- R8 Sending reads every attached file (text, PDF) into memory and reads images with sync calls. Only image files that go inline are read, one at a time, asynchronously.

## Round 4: re-review of 3af2967 (recorded before the fixes)

- T1 The `attachments/<id>.meta` record sits in a writable tree and any `mime` string passes: a forged record serves a file as `text/html` or inline. The record is parsed against the exact kind and MIME pairs `detectUpload` produces, with a size bound, and its `filename` must equal the requested file's name. An invalid record is no record: the file is served by its extension like any artifact.
- T2 Two picks of the same name and bytes at the same time share one host id. The chip removed first gets its reply first, finds no surviving chip with a record yet, and deletes the file the other chip then reports ready. A removed chip's delete waits for the draft's other uploads to settle and happens only when no surviving chip holds the id.
- T3 `ownerText` cuts at the first header it finds and also runs on assistant messages, so an owner who quotes the header mid-message loses the rest from search. Only a recognized attachment block at the very end of an owner (user) message is stripped; everything else stays verbatim.
- T4 The mid-upload removal e2e waits for any chip and a fixed delay, so it can pass while the delete is never sent. It holds the upload reply after the host stored the file, asserts the file exists and the chip uploads, removes the chip, releases the reply, and requires exactly one `attachment-delete` for the returned id and the file gone.
- T5 Every send reads and sorts the project's whole upload list, and one unreadable upload record breaks it; a legacy `.model` copy is read synchronously. Only ids not found in the chat are looked up, by id, and the copy is read asynchronously in the one-at-a-time loop.

## Round 5: re-review of b2e78e3 (recorded before the fixes)

- U1 A twin added while a removed chip's cleanup waits is stored but has no record yet when the wait's single snapshot ends, so the cleanup deletes the shared file. The cleanup waits again until the draft has no upload pending, then deletes only when no remaining chip holds the id.
- U2 A record whose `kind` is an array such as `["image"]` passes the MIME lookup (the value becomes a property key). `kind` must be one of the three literal strings first.
- U3 `ownerText` treats any trailing `[Attached files: …]` header with any bullets as the host block. Only the exact header the host emits and the exact line formats count; a look-alike block or a block with a foreign line stays in the search text.
- U4 The twin test released replies in completion order, so the no-wait code could pass. Replies are released in request order: the removed chip's first, its cleanup must not delete while the survivor still uploads.
- U5 The mid-upload test asserted the chip state before the reply was held, so it could fail spuriously. It waits for the held reply first.
