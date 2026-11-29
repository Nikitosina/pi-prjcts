# Telegram two-way: failure cases

Owner decision: one bot per host, token supplied in Settings. Long-polling `getUpdates` (no public URL). Outbound: needs-you questions (inline answer buttons), approvals, finished results, errors. Inbound: answers, approvals and plain messages routed to a chosen project chat. Only the paired owner chat is accepted. `scripts/telegram-e2e.mjs` checks these with a fake model and a local fake Bot API server (`PI_PROJECTS_TELEGRAM_API`), never real Telegram.

## Token
1. The token is written world-readable, returned by an RPC/HTTP snapshot, shown in the page, or appears in host logs or error text (fetch errors carry the URL with the token).
2. A wrong token is saved silently and polling spins against 401 forever (it must be refused on save via `getMe`; a later 401 stops polling with a visible error).
3. Changing to a different bot keeps the old offset or the old paired chat.

## Pairing
4. Any Telegram user who finds the bot can talk to projects (before pairing, or a second user after pairing).
5. A pairing code never expires, can be guessed by brute force (no attempt cap), or is reusable after pairing.
6. A group chat pairs (only private chats may pair).
7. Messages and button presses from non-owner chats change anything or get project data back.

## Polling
8. Updates are processed twice after a host restart (offset not persisted, or persisted after a crash window with a non-idempotent effect).
9. A plain message retried after a crash admits two coordinator turns (admission must use a request ID derived from the update).
10. A failing Bot API (5xx, network) makes a hot loop; there must be backoff, and polling must recover when it comes back.
11. Polling keeps running after host shutdown or after the token is removed; shutdown hangs on the long poll.
12. Two hosts/bots: a 409 conflict is not surfaced.

## Routing
13. Plain text goes to an unexpected project or chat; no project picked gives no hint.
14. `/project` or `/chat` with an unknown, archived or deleted target is accepted.
15. Text sent to a paused/archived project is lost silently (the owner must get the error back).
16. Reply-to on a result message does not go to that message's project/chat.

## Outbound
17. Questions, approvals, results or errors are not sent, are sent twice (also across restarts), or old history floods the chat on first pairing.
18. Question buttons do not record the answer, record it twice, or a stale button answers an already answered question differently.
19. Approval buttons approve something other than the exact pending record (fingerprint), or approve with execution consent.
20. A message longer than Telegram's limit fails to send and blocks the outbox.
21. A Bot API failure loses the notice (it must be retried in order).

## UI
22. Settings do not show bot, pairing state, code with instructions, route and last error; the card overflows on a 390 px screen.

## Formatting (Markdown → Telegram HTML), added before the change
23. Messages arrive as raw Markdown (`**bold**`, `` ``` `` fences, `# Heading`, `[text](url)`) because no `parse_mode` is sent.
24. Model text containing `<`, `>` or `&` is not escaped, so Telegram rejects the message (400 "can't parse entities") or renders injected tags.
25. Unsupported tags are produced (`<h1>`, `<ul>`, `<li>`, `<p>`, `<br>`): headings must become bold, lists `•`/numbered lines.
26. A code fence split mid-block leaves an unclosed `<pre>`.
27. A link with `"` or `javascript:` in its URL becomes a broken or unsafe `href`.
28. snake_case words or `2*3*4` turn into italics.
29. A message longer than 4,096 characters after escaping is clipped (content lost, including by the notice feed) or split inside a tag, entity or emoji (surrogate pair), so a chunk has unbalanced tags or broken text.
30. A multi-part message re-sends earlier parts after a mid-way send failure (duplicates), or reply-to on a later part does not route.
31. Telegram still refuses the HTML (400 "can't parse entities"): the notice is stuck retrying forever instead of falling back to plain text.
32. Bot command replies (help, /projects with names containing `<`) break because they are now parsed as HTML.

## `/status` with subscription limits, added before the change
Owner decision: limits refresh only on an explicit owner request (`scripts/limits-manual-failures.md`). `/status` is one, so it sends one `limits-refresh` through the normal dispatch and reports what that returns. Proof: `scripts/telegram-jobs-unit.mjs` (fake Bot API, fake dispatch).
33. `/status` loses the route line, or fails without a picked project instead of still reporting host-wide limits.
34. `/status` polls providers itself, polls more than once per command, or starts a timer; or it skips the refresh and only reads the cache.
35. A provider with no reading shows a fabricated `0%` or `$0` instead of "no data", "unavailable" or its reason.
36. A cached reading kept after a failed or rate-limited refresh is shown as fresh: its age, the failure reason and the Retry-After wait are missing.
37. Providers hidden in Settings are listed, or all hidden gives an empty reply.
38. A failed `limits-refresh` gives no reply; the last cached snapshot must be shown with the error, or the error alone if there is none.
39. A long provider reason makes the reply exceed Telegram's limit, or the plain-text reply is sent with a `parse_mode`.

## Questions answered from Telegram, added before the change
40. A question answered in Telegram stays open in an open UI2 tab: the card stays until a reload, or reappears after one.
41. Answering by button in one chat resolves or hides another chat's question, or a paused project (waking the chat deferred) leaves the card up until a reload.
42. Ordinary text to a chat with an open question resolves it (only a button or a reply to the question's own message answers), or a replayed answer update wakes the chat twice.

## Telegram setup in Settings → Notifications, added before the change
Owner decision (2026-11-04): the classic inbox is retired, and it was the only place to save the bot token and pair. The same card
moves to the new client's Settings → Notifications; host behaviour is unchanged. Proof: `scripts/telegram-e2e.mjs` (T1/T2/T5/T6/T22, 43-45).
43. Settings → Notifications only says whether Telegram is paired: no token field, no Pair, Unpair or Remove, or a refused token is
    not said in place.
44. Pairing finished in Telegram leaves an open Settings page on "not paired" until it is reopened, or the page learns it by polling
    instead of a host topic.
45. Remove bot works on one press, the typed token stays in the field after Save, or a redraw drops what the owner is typing.

## Job progress over a broken network, added before the change (2026-11-06)
46. A network failure while sending or editing a Job progress message rejects the fire-and-forget `progress()` call, and the
    unhandled rejection exits the host. Each restart cuts off running work, until durable tasks are parked. Progress is best-effort:
    the failure is recorded as a delivery error, and the next progress update for that Job tries again.

## Slash command suggestions (setMyCommands), added before the change
Telegram shows a command menu only when the bot registers one. The list must be what `command()` in `src/telegram.ts` answers. Proof: `scripts/telegram-jobs-unit.mjs` (fake Bot API).
47. The menu lists a command the handler does not answer, or omits one it does (projects, project, chats, chat, status, models, model).
48. The scope is wider than private chats, so groups the bot sits in also show the menu.
49. One failed `setMyCommands` (502, 429 with retry_after, dropped connection) is never retried, or retrying blocks `getUpdates`, or its error stops the host.
50. After a success the call repeats on every poll or restart of the loop instead of once per bot, or a changed bot is not registered again.
51. Registering messages a chat, changes pairing, or the Bot API error leaks the token.

## One uncertain attachment must not stop the outbox, added before the change (2026-11-19)
Incident on the deployed host: `sentSeq` 1119, `sentPart` for seq 1120 had `parts: 0`, `pendingMedia: true` (one album of two images, never delivered), and 57 later notices were never sent. `flush` and `sendNotice` returned on `pendingMedia`, so the cursor never moved. Proof: `scripts/telegram-media-unit.mjs` (fake Bot API; red before, green after).
52. A lost response (dropped connection, 200 with an incomplete result) for one media or album blocks every later notice, in the same run or after a restart.
53. State persisted by the old release (`sentPart.pendingMedia`, with or without a plan) still blocks the feed after upgrade.
54. The uncertain notice is dropped or marked delivered without the owner saying so, so the attachment is lost without trace; or it is sent again automatically (duplicate).
55. The record of the held notice loses its plan, the count of confirmed parts or the anchor message, so a recovery resends confirmed parts or breaks reply routing.
56. A recovery resends the backlog, or a held notice after the bot or paired account changed (isolation), or runs while a flush is sending, sharing its cursor.
57. A recovery that is lost again leaves no record (it must stay held), or one that fails cleanly (429) loses its progress.
58. A legacy record without a plan is resent by guessing; it must only be markable delivered.

59. The owner is replaced (unpair and pair another chat) while a held notice resends: a later part, caption or follow-up goes to the replacement, or the part that reached the old chat is routed for the new account or not counted as confirmed. Proof: `scripts/telegram-media-unit.mjs` (red before, green after).
60. A progress message of the old account is edited in the new chat, or a progress or message record is written for the new owner by a send that began for the old one. Proof: `scripts/telegram-jobs-unit.mjs`.

## One topic per coordinator chat in the private chat, added before the change (2026-11-27)
Owner decision: with Threaded Mode on for the bot (`getMe` says `has_topics_enabled`), every coordinator chat gets its own topic in the paired private chat, created lazily with `createForumTopic` and named `<Project> · <Chat title>`. The mapping (project, chat, `message_thread_id`) is Telegram state. Telegram had private-topic regressions in 2026 (tdlib/telegram-bot-api 847, 905, 944), so a topic problem never blocks the notice queue. Proof: `scripts/telegram-e2e.mjs` (fake Bot API with topics; T61-T68).
61. With topics off (`has_topics_enabled` false or missing) any request carries `message_thread_id` or calls a topic method, or the existing flow changes.
62. A notice, progress message, media or album, or a command reply goes to the general thread (or to another chat's topic) although its coordinator chat has a topic; a notice with no chat does not go to the project's Main topic; a later part of one notice (second chunk, spillover, album) uses another thread than its first part.
63. Two notices or a notice and a progress update for the same chat arrive together and create two topics, or the mapping is lost across a restart so a second topic appears.
64. A message in a topic goes to the `/projects` route or the wrong chat instead of the topic's chat; a reply to a question inside a topic does not answer it; a message in the general thread stops using the reply target and `state.route`; a message in an unknown thread is dropped.
65. The owner deletes a topic: the next notice fails forever, is lost, or is sent twice. It must drop the mapping, create a new topic and send once.
66. `createForumTopic` fails (400, 5xx, dropped connection, a malformed result): the notice is stuck retrying, blocks the notices behind it, or is lost. It must go to the general thread once, and the next notice tries the topic again after a short wait, not on every call.
67. Re-pairing to another chat or changing the bot keeps the old mapping, so a new owner's notice is sent to a thread of the old chat. A bot whose topics were turned off keeps sending thread ids.
68. (Superseded by 70.) Archiving a chat leaves its topic open, or renaming a chat leaves the old topic name; a failure of `closeForumTopic` or `editForumTopic` fails the chat update or the notice queue.
69. The owner is replaced while `editMessageText` of a progress message is in flight and Telegram answers "message to edit not found": the replacement is sent to the former owner (the check ran only before the edit). Proof: `scripts/telegram-jobs-unit.mjs` (red before, green after).
70. Live finding (2026-11-27, @pi_prjcts1_bot): `closeForumTopic` and `reopenForumTopic` answer 400 "the chat is not a supergroup forum" in a private chat; `editForumTopic` works. Owner decision: an archived chat's topic is renamed with a "📦 " prefix and the prefix is removed on restore. Proof: `scripts/telegram-e2e.mjs` T68 (the fake refuses close and reopen like Telegram; red before, green after). Failures: close or reopen is still called (the error is swallowed and the topic stays unmarked); the prefix is lost when an archived chat is renamed, or kept after restore; the mapping is dropped so a restore creates a second topic; a failed edit fails the chat update or the notice queue.

## Review findings on topics (2026-11-27, review of 53259a7)
71. The owner is replaced while `authorizeArtifact` awaits the thread history of a media part: the first send of that part (`inTopic`) went to the former owner's chat id, because the owner was checked before the await only. Proof: `scripts/telegram-media-unit.mjs` (red before, green after).
72. Inside topic A, picking chat B from `/projects` or `/chats` answers "Now talking to B", but the next plain message in topic A still goes to A (the topic wins). Decision: the topic stays bound to its chat; the pick only changes the general-thread route, and the reply says so and points to B's topic. Proof: `scripts/telegram-e2e.mjs` T72.
73. With topics off (turned off at `getMe`, or the owner replaced by another bot) the old `state.topics` still routes an inbound message by its thread id, and command replies echo the old thread id. With topics off, inbound text follows reply target then route, and no request carries `message_thread_id`. Proof: `scripts/telegram-e2e.mjs` T67.
74. A chat archived before its first delivery, or while `createForumTopic` is in flight, gets a topic without the "📦 " prefix, because the name came from the notice and the prefix was only applied by an edit on an existing topic. A topic recreated after deletion for an archived chat has the same problem. The name is now computed from the chat's current title and archived state at creation, and an edit waits for a creation in flight. Proof: `scripts/telegram-media-unit.mjs`.
75. Archive, rename and restore edits run concurrently and unordered, so a quick archive then restore can end with "📦" on an active chat (the earlier edit lands last). Edits are serialized per topic and each sends the name for the chat's latest state, so the last one wins; an edit that would repeat the last sent name is skipped. Proof: `scripts/telegram-media-unit.mjs`.
76. (Dropped.) A test that read the text of `ARCHITECTURE.md` was removed: it tested prose, not behavior.

## Second review of topics (2026-11-27, review of 2c8661a)
77. The owner is replaced during the chat-name lookup of a topic creation: `createForumTopic` carries the former owner's chat id and the project and chat title. Every request that names a chat checks it against the current owner at the request itself (in `call`), and the creation checks owner and bot after the lookup. Proof: `scripts/telegram-media-unit.mjs` case 1 (red before, green after).
78. The owner is replaced while a photo upload is rejected with 400: the document fallback (and any other later attempt of a send: the topic-gone repeat, the rejected-attachment notice, the progress edit and send, the keyboard clearing of a callback) is sent to the former owner, because the owner was checked only after authorization. The same check at the request covers every send path. Proof: `scripts/telegram-media-unit.mjs` case 2 (red before, green after).
79. At startup polling starts before the `getMe` topics refresh finishes, so a queued update is routed by a stale persisted `topics: true` (a message in an old thread goes to the topic's chat, the reply echoes the thread). Updates are not handled until the refresh has settled. Proof: `scripts/telegram-media-unit.mjs` case 3 (red before, green after).
80. The chat lookup fails during an archive edit: the name is built without the prefix, so the edit drops the "📦 " of an archived chat. The edit falls back to the archived state it was given. Proof: `scripts/telegram-media-unit.mjs` case 4 (red before, green after).
81. An archive or restore edit fails with an unknown result (dropped connection) but Telegram applied it: the cached name still says the old name, so the next edit to the real name is skipped as a repeat. A failed edit clears the cached name. Proof: `scripts/telegram-media-unit.mjs` case 5 (red before, green after).
82. Edits of one topic are not shown to run in order: the test must hold the first edit in flight, enqueue the next, and see the second arrive only after the release. Proof: `scripts/telegram-media-unit.mjs` case 75.
83. Telegram answers "topic gone" for a send while the owner is replaced: `inTopic` drops the mapping and creates a topic before it checks the recipient, so the new owner's chat gets a topic named after the old notice's project and chat. The recipient and bot are checked before the mapping is touched. Proof: `scripts/telegram-media-unit.mjs` case 6 (red before, green after).
84. An archive edit arrives during the startup topics refresh: it sees the stale persisted topics flag and returns without an edit, so the topic keeps its old name. The edit waits for the refresh and rechecks topics and the mapping after its name lookup. Proof: `scripts/telegram-media-unit.mjs` case 7 (red before, green after).

## Attachments refused without a reason (2026-11-28, owner report "[Attachment unavailable, unauthorized, or exceeds upload limits]")
Live check of the last 200 notices: three refs failed authorization and four pointed at directories; all showed the same text, and no `deliveryErrors` entry said why. The artifact folder of a project is `<project>/artifacts/<scope>`; the web route trusts any scope folder of the project, and Telegram trusts only the project id and agents known to `thread-history`. A Telegram attachment is allowed when its scope is one the project owns: the project id, a Job or agent id, or the artifact scope of a coordinator chat workspace (`artifactScopes` of the runtime). Proof: `scripts/telegram-media-unit.mjs` (cases 85-88, red before, green after).
85. A screenshot or MCP image stored in the artifact scope of a coordinator chat other than Main is refused ("unavailable") instead of sent as a photo, because `thread-history` does not know the chat scope.
86. A binary stored under a Job id (or a subagent of the Job, which shares the Job id scope) is refused although the Job belongs to the project.
87. A scope of another project (or any unknown id) is accepted after the fix widens authorization, or the scope list is read from the notice text instead of the project's runtime.
88. A refused attachment records nothing in `deliveryErrors` and the fallback text names no cause. Every refusal must record `{ kind: "attachment", reason }` with a typed reason (`unauthorized`, `invalid`, `not-found`, `not-a-file`, `empty`, `too-large`, `unreadable`) and the text must say a short specific reason: a directory ref says it is not a file, a missing file says not found, an empty file says empty, an over-50 MB file names the limit, a foreign scope says it is not part of the project. The text and the recorded error never contain a file system path.
89. The new refusal handling breaks the existing guarantees: an album with one bad item no longer falls back to single files, a refused part is sent again after a restart, a held notice loses its resend, or a refused part is recorded twice (once for the album and once for its single files).

## Rich messages (`sendRichMessage`, Bot API 10.1+), added before the change (2026-11-29)
Owner report: Markdown tables do not render in Telegram. Owner decision: text parts of notices, command replies and Job progress go out as rich messages with rich Markdown; media and albums, with their captions, stay on the HTML path. The owner uses only new clients. Proof: `scripts/telegram-jobs-unit.mjs` (rich section; red before, green after), with the fake Bot API answering 404 for `sendRichMessage` for all earlier cases, so those keep proving the HTML fallback.
90. A table, heading, list, task list or fence in a notice is still sent as HTML (`<pre>` table, bold heading), or the rich message loses its topic (`message_thread_id`), its buttons (`reply_markup`) or its reply routing (`state.messages`), so a reply to it answers nothing.
91. Ordinary text is read as rich syntax: `$5 and $10` or `$HOME` becomes a formula, `a == b` marked text, `x || y` a spoiler, `<u>` or `</b>` in prose a tag, so the owner sees something other than the web chat. Escapes the model wrote (`\$`) are doubled, code spans and fences are escaped although they are literal, or a `||` empty cell of a table is broken.
92. A line break inside a paragraph is joined into one line by Telegram, so a list of lines or a reply with several lines becomes one blob.
93. A fenced block with pipes or `$` inside is rewritten, or a table is escaped so that it is no longer a table; a `math` fence is rendered as a formula.
94. Telegram rejects a rich message (400, or 404 for an unknown method) and the notice is lost, blocks the outbox, goes out twice (rich and HTML both delivered), or loses its buttons, topic or routing on the HTML path. The rejection is not recorded as a typed delivery error (`kind: "rich-rejected"`, with method, code, notice and part). The fallback is retried on every attempt instead of being persisted in the plan, so a restart repeats the rich attempt and the HTML part twice.
95. A 5xx or a dropped connection on a rich send is treated as a rejection and the HTML copy is sent, so the owner gets the message twice when the rich one had arrived; or it is not retried and the notice is lost.
96. A progress edit still uses `text`, so a rich progress message is edited into a plain one; a rejected rich edit loses the update; "message is not modified" or "message to edit not found" is mistaken for a rejection and a second edit is sent.
97. A command reply (`say`) is Markdown-interpreted: a title or a user text with `_`, `*`, `#`, `$` or `|` renders as formatting.
98. A long text is split at 4096 as before although a rich message holds 32768 characters and 500 blocks, or it is split inside a code fence or a table (a fence left open, a table without its header), or a part is over a limit after escaping, or the 500-block limit is ignored for a long list.
99. A notice half delivered by the previous release is resumed wrongly after an upgrade: a plan of HTML text parts (no rich field) is sent as rich or dropped, or a cursor without a plan (parts already sent, cut at 4096) is replanned as one long rich part, so the owner misses the rest or gets the first part again. Proof: `scripts/telegram-media-unit.mjs` (legacy cursor case).

## Review findings on rich messages (2026-11-29, review of 01f9812)
Proof: `scripts/telegram-jobs-unit.mjs` and `scripts/telegram-media-unit.mjs` (red before, green after).
100. A table whose header alone is over the message limit hangs the splitter (the header is repeated into every piece), or, with no data row, is dropped so the notice goes out with only its heading. The splitter must end on every input and lose no text; a header that is too big is cut like plain lines.
101. Text with many `$` or `==` doubles in size when escaped; the retry halves the source size and the limit, so thousands of tiny messages are sent. A part is checked against the real limit and its source is cut in proportion.
102. A notice with an attachment sends the text after the caption as HTML, so a table after the caption renders as `<pre>` again. The caption stays HTML; the overflow is rich.
103. A 400 about the destination ("chat not found", blocked bot) is taken for a format rejection: the part is replaced by HTML and sent to the same refused destination, and a `rich-rejected` error is recorded for a problem that is not about the format.
104. A line such as `||private||` starts with a pipe and ends with one, so it was taken for a table row and its spoiler marks stayed live. A table needs a rule row (`|---|`) under its first row.
105. A line such as `~~~suffix` inside a `~~~` fence is taken for its end, so the code after it is escaped and a split can cut the fence. A fence ends only on a line of the same character, as long as the opening, with nothing else.
Known and kept (decision for the owner): a connection that drops after Telegram accepted a rich text send is retried, like every text send before this change (`sendMessage` too); only media are held as uncertain.
106. An oversized fence opener, a half emoji at a cut, an unterminated fence swallowing the footer, a link inside a fence closed by `~~~suffix`, a first block bigger than the caption leaving a table as HTML, and escaped captions growing a rich part past the limit. Each is covered in the jobs and media unit scripts.
107. `BUTTON_DATA_INVALID` and similar keyboard 400s are not format rejections.

## Review findings on rich messages, second round (2026-11-29, review of 1d78ef9)
Proof: `scripts/telegram-jobs-unit.mjs` and `scripts/telegram-media-unit.mjs` (red before, green after). One fence scanner (`src/markdown-code.ts`) serves media extraction and rich formatting.
108. Media extraction takes an inline run of three backticks (`use ```x``` here`) for a fence opener, so every real attachment after it is skipped; inside a `~~~` fence a line of `~~~` followed by a backtick ends the fence early, so an example link below it is uploaded. A fence opens only at the start of a line (up to three spaces), a backtick fence has no backtick in its info string, and it closes on a line of the same character, at least as long, with nothing else.
109. Escaping grows a block (`$` becomes `\$`), the part is over the limit, and the retry cuts the source with a smaller budget, so a fence or table that would fit whole in a message is cut. Blocks are measured after escaping; a block that fits is moved whole to the next message, and only a block bigger than a message is cut (losslessly).
110. A bare or malformed 400 or 404 (no body, not JSON, no `error_code` or `description`) is taken for a rejection of rich content and the part is switched to HTML for good, although the message may have been created. Only a well-formed Bot API error (`ok: false`, `error_code`, `description`) about a rich format problem or an unknown method falls back; anything else follows the uncertain-delivery rules.
111. Footnote references `[^x]` and definitions `[^x]: text` reach Telegram as written and may render as footnotes. They are escaped so they show literally.
112. The inline-code pattern lets an escaped backtick open a span and does not match delimiter lengths, so `\`$x$\`` or `` `$x$`` `` is taken for code and its prose is not escaped. CommonMark code spans: an escaped backtick opens nothing, the closing run is the same length as the opening one.
113. Tables without outer pipes (`A | B` over `--- | ---`) and with one-dash delimiter cells are taken for prose, so a split can separate rows from the header. GFM tables are detected by the rule (header and delimiter row with the same number of cells), and a table cut over messages repeats header and delimiter in each part.
114. An attachment followed by a long paragraph that is the first block: the text past the caption is sent as HTML (`sendMessage`) although nothing was rejected. The overflow is rich in every case; when the first block alone is longer than a caption, the caption is the envelope and the whole text follows (`scripts/telegram-media-e2e.mjs` expects this).
115. A fence info string with spaces or attributes (`python linenums`) is not a fence for the rich formatter, so its content is escaped and a split can cut it. Covered by the shared scanner (108).

## Review findings on rich messages, third round (2026-11-29, review of debdfe1)
Proof: `scripts/telegram-jobs-unit.mjs` and `scripts/telegram-media-unit.mjs` (red before, green after).
116. A link opening right after a code bracket (`` `array[i` then [plot](artifact:...) ``) is skipped because the scan resumes after the matched link; a code span that crosses a line break is not code for the extraction (the example is uploaded) and for the formatter (its content is escaped); a lone CR is a line end for the formatter but not for the extraction. A table header over a quarter of a message is not repeated in later parts. The header and footer of the caller are reserved in every part, so a fence that fits a middle message whole is cut; they are kept free only in the first and last part, and stand alone when a block takes the whole message. A fence of 200000 lines throws in the spread of its lines.
117. A "can't parse" 400 about something other than rich content (`can't parse reply parameters`) switches the part to HTML; an unknown-method answer written "Unknown method" does not. An attachment label that grows when escaped (15000 `*`) makes the overflow go out as HTML: the labels are counted at their escaped size inside the splitter instead of a flat guard.

## Review findings on rich messages, fourth round (2026-11-29, recheck of 8392d1d)
Proof: `scripts/telegram-jobs-unit.mjs` and `scripts/telegram-media-unit.mjs` (red before, green after).
118. An inline context ends at a heading, a rule and starts at a list item: a lone backtick in a heading must not pair with a backtick of the next paragraph, or the example after it is uploaded and the wrong text is left unescaped.
119. A single attachment label so long that its escaped form is over a whole message cannot be cut inside its placeholder: the overflow part is over the limit, and with no header the splitter adds an empty first part. Labels are cut at 1000 characters, and an empty first part is added only when a block fits a message whole but not with the header.
120. A table header over half a message is not repeated although both header rows and the widest row fit: the header is repeated while the widest row fits beside it.
121. Rejection matching tests keywords: `can't parse reply parameters` or a message naming `sendRichMessage` switches to HTML, while `cannot parse entities` in rich content does not. A parse error counts for the rich content only when it names the rich format or its entities and no other parameter (reply, keyboard, thread, link preview, chat).
122. The pass that finds line breaks inside code spans checks every span for every line (quadratic for 10000 lines with one span each).
123. A numbered item other than 1 interrupts a plain paragraph for the code span scan, so a span over `first line` and `2. ![x](artifact:...)` is cut and the example is uploaded. Only a bullet or an item numbered 1 interrupts a paragraph; inside a list every item starts a context.
124. A cut keeps a 10% safety margin, so a table row that fits whole with its header is cut and the next part loses its header. The cut budget is the exact ratio; pieces still over the limit are cut again.
125. Rejection matching still uses unrelated words (`chat` inside an unsupported tag in a parse error keeps the retry as rich; `can't parse message_effect_id` goes to HTML). Only `can't parse entities`, the rich format by name, markdown, or an unknown method count.
Known and kept: a label over 1000 characters is cut in the chat (the label is a caption of the attachment, not content).

## Review findings on rich messages, fifth round (2026-11-29, review of 8e17faf)
Proof: `scripts/telegram-jobs-unit.mjs` and `scripts/telegram-media-unit.mjs` (red before, green after).
126. A table that fits a message is cut: a header, a delimiter and 495 short rows count 497 blocks, over the splitter's own cap of 496 (500 minus a cushion), although the limit is 500 and the header and footer are known. Only the real limits of the message being built apply: 500 blocks and 32768 characters, less the header's blocks in the first message and the footer's in the last.
127. A row that fits with its header is cut: the cut budget scales by the table-wide escape ratio, so a few `$` rows shrink the budget for an ASCII row, and header repetition is switched off. The header and each row are measured as prepared (escaped); a table is cut by prepared size, and a row that fits with its header is never cut.
128. An explicit parse rejection naming a quoted tag (`Unsupported start tag "button"`) matches the destination keyword `BUTTON` inside the quotes, so the rich content is retried instead of falling back. Destination keywords are matched against the description without double-quoted parts.
129. Only a literal `1` interrupts a paragraph as an ordered item. CommonMark: one to nine digits whose value is 1 (`01.`, `001)`), so an unmatched backtick before can pair with one after an artifact link in the item and hide a real attachment.
130. One oversized row (escaping makes it over a message) sends the whole table to the ratio cutter, which cuts a fitting row too. A row that does not fit beside the header is cut alone as text; the others stay whole under the header.
131. The room kept free for the notice header in the first message was applied to every piece of a cut block, so a 993-row table needed three messages. Only the first piece keeps it.
132. A placeholder that expands to an empty line turns the rest of a table into prose, whose escaping makes a table chunk longer than measured. A chunk that is over a message once prepared is cut again, by lines when the table cut makes no progress.
133. A table with a header and no body rows that preparation turns into prose is dropped: the table cut returns nothing. It returns the table whole, which the line cutter then cuts.
134. The smaller room of the first message stopped table splitting for every part when the header alone left no room there. Rows are cut against the full message; the first part may hold the header alone.
135. A table header that fits no row beside the notice header was sent alone as a part of its own, then repeated over the rows. The table then starts at the full message budget and the notice header stands alone.
