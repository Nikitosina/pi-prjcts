# Failure modes: remote hosts in the local inbox (stage 1, host-aware client)

Written before the code. Design: `REMOTE_SPEC.md`, section Multi-host inbox. E2E: `scripts/remote-hosts-e2e.mjs` (two private hosts in temporary homes, a local relay from `relay/` on loopback, the fake provider, headless Chrome on the client host's inbox; no live host, relay or provider). Later stages add their own sections to this file.

Security
1. The local inbox executes code that came from the relay or a remote host: a script, a stylesheet, an inline handler or an HTML fragment from a remote answer. Every script comes from the local `web/`; remote text is escaped, and the CSP stays `script-src 'self'`.
2. A remote answer reaches the local host's `/api`, or a request meant for one remote host goes to another host or to the local host. Each call carries exactly one host, and the tunnel for host A never sends a request for host B.
3. The welcome of a remote host is verified against a key from the relay or from the answer itself instead of the host ID pinned at pairing. A relay that swaps the host key is refused.
4. The device key is extractable, is stored in `localStorage`, or appears in a URL, a log or the local host's home. It is a non-extractable `CryptoKey` in IndexedDB of the inbox origin.
5. The pairing link or code stays in the address bar, history or the local home after Add host finished or failed.
6. The CSP admits any WebSocket origin. `connect-src` adds only the `wss:` hosts of configured relay origins.

Origin and identity
7. A host restart changes the inbox port, so the origin and the device key are lost and every remote host needs pairing again. The port is fixed and survives restarts; a taken port is reported, not silently replaced.
8. The remote host list is lost on restart, stores secrets, or is edited by a request from a remote host. It lives in the local home, holds only host ID, name and relay origin, and changes only through local owner actions. Known limitation: a lost Add receipt and failed list read can leave an orphan key in IndexedDB. Lost receipts are rare because the local host answers over loopback.
9. Forget host leaves its tunnel open, its list entry or its device key usable for that host. Known limitation: a lost Forget receipt can skip session closure and key deletion; the receipt comes over loopback, so loss is rare. A revoked or incompatible tab has closed its broadcast channel and may miss even a confirmed Forget.

Version
10. A remote host is used before its API version is checked. The first request on each authenticated tunnel is the read-only version action. Only an exact match enables streams, project reads and writes. If the action or version is missing or the version differs, the client closes the tunnel and shows "needs update" without ever showing the host online.
11. A host from before this change (no version reported) is treated as compatible.

Tunnel
12. A dropped relay connection or a remote host restart leaves the host shown online, or stops reconnecting. The state turns offline at once and reconnects with backoff; a revoked device stops retrying and says it was revoked.
13. A read that failed because the connection dropped is shown as a failure without a retry, or a write is retried. Reads retry once the tunnel is back; a write says its result is unknown and is never resent.
14. Images, media and downloads of a remote project are requested by URL from the local origin. They go through that host's tunnel and show as `blob:` URLs.
15. A large artifact download starves `/changes` or `/api` of the same host. Flow control of the tunnel keeps other requests answering.

Settings and Host agent
16. The host switcher in Settings or the Host agent sends a change to a host other than the one shown. After a switch, every read and write goes to the newly selected host, and a late answer from the previous host is dropped.
17. Pairing, renaming or revoking devices is offered for a remote host. It stays local to each host.
18. A dropped local path is attached to a remote project's message. It is refused with a clear note.

20. A taken inbox port prevents the backend, its socket or workers from starting, or starts remote transport against another process's listener. The host logs and reports the occupied port to inbox launch requests, retries only that port about every 30 seconds, and starts remote transport only after binding it.

No remote hosts
19. A host with no remote hosts configured behaves and looks exactly as before: no tunnel, no relay connection, no new sidebar rows.

# Stage 3: one sidebar grouped by host and a shared Decision inbox

Written before the code. Design: `REMOTE_SPEC.md`, Multi-host inbox, decisions 5 to 7. E2E: `scripts/multi-host-e2e.mjs` (the client host, two remote private hosts in temporary homes, a third paired identity served by `scripts/lib/inbox-version-peer.mjs` for "needs update", a local relay from `relay/`, the fake provider, headless Chrome on the client host's inbox).

Selection and routing
21. A project or chat listed under one host opens bound to another host's client: a read or write for a remote project reaches the local host, or the reverse. Every project read and write goes to the host that listed the project, chosen by the project, never by whichever host was selected last.
22. Selecting a project of another host keeps the previous host's `/changes` or `/live` stream feeding the view, redirects a request already in flight, or renders a late answer from the previous host. The old streams stop, an in-flight request finishes on its own host, and the selection generation drops its answer.
23. Settings or the Host agent act on the selected project's host instead of the host chosen in their own header, or project sections of Settings act on the Settings host instead of the project's host.

Sidebar groups
24. Groups come in the wrong order, mix projects of two hosts, or one host's failing list hides another host's group. The local host comes first, remote hosts follow in their saved order, and each group loads and fails on its own.
25. A slow or offline remote host delays the local group or the first selection. The local group draws at once; a remote group shows "connecting" until its first tunnel attempt ends.
26. An offline, revoked, "not paired" or "needs update" host shows its last projects as usable, or blocks the page. It collapses to one row with its state; its projects and Decision inbox items leave the page until it is online again (stage 4 adds the read cache).
27. A host going offline or coming back shows only after a page reload. Its state change redraws its group; when it comes back, its projects, approvals and questions reload, its host stream reopens, and a selected project of that host reloads its view.
28. Remote names, project names or chat titles render as markup in a group header, a row or a menu. They are escaped text.

Decision inbox
29. A question or approval of host B is answered or decided on host A, or an approval decision is sent twice. Each item carries its host; its answer or decision goes to that host only, once.
30. Items show without their host, so two hosts with the same project name cannot be told apart.
31. A new question or approval on a remote host appears only after a reload or the 15 s list poll. The `notices`, `approvals` and `projects` frames of each host's own change stream reload that host's items.
32. Items or counts of an offline host still show in the Decision inbox or the status pill.
33. A remote host whose `list` answer has no question titles (an older host of the same API version) breaks the Decision inbox. Its questions show as a count for the project.

Switchers and Forget
34. The global top-bar switcher stays, or Forget host overlaps the host selector. Settings and the Host agent have a switcher in their own header; Forget host lives in that host's group menu.
35. Forget host leaves its group, its items or the selection on the forgotten host in this tab or another open tab. The group and its items go without a reload, and a selected project of that host gives way to the first local project.

No remote hosts
36. With no remote hosts the sidebar shows group headers or a Decision inbox, the top bar changes, or a tunnel opens. It looks the same as before (the stored pre-stage screenshot) and opens no relay connection.

New project
37. With remote hosts the top "New project" button creates on an unclear host, or the group menu creates on the selected project's host. Each group's menu says "New project on <host>" and creates through that host's client only; the top button is hidden only while remote hosts exist.

# The host of the open chat runs Settings, the Host agent and the status line

Written before the code (owner report 2026-11-29: after opening a local chat from Home Mac's Settings, the status line kept Home Mac's limits and machine readout, and Settings still showed Home Mac). The host of Settings, the Host agent and the status line is the host of the open chat; nothing fixes it per page load. E2E: `scripts/multi-host-e2e.mjs`, with a different machine readout, subscription reading and theme on each host.

38. After a chat of another host opens, the status line keeps the previous host's subscription limits, RAM, disk or battery, or shows a late answer of the previous host. It shows only the open chat's host, in both directions.
39. Settings opened after a switch, or open during one, reads or writes the previous host: its host picker, its host sections and the host `ui` document (theme, panels, status line items) stay on the previous host.
40. The Host agent drawer, open or opened after a switch, shows or sends to the previous host: its transcript, live stream, settings and approvals stay on the previous host, or a late answer from that host paints over the new one. Its composer keeps showing the previous host's draft, so it would be sent to the new host, or that draft is lost: each host keeps its own draft, and it comes back when its host is open again.
41. The group menu's Settings or Host agent for another host opens the open chat's host, or reloads the page with a `?host=` that pins it. It opens that host's first project and then Settings or the Host agent; a host with no listed project says so instead of showing another host. The header picker of Settings and the Host agent does the same in place.
42. A Settings form with unsaved input (a typed field, an unsaved tier edit) is redrawn by a switch and the input is lost. The page asks first; refusing keeps the open chat, the host and the input.
43. The address keeps a `?host=` of a host that is no longer the open chat's host, so a reload or a copied link opens the wrong host. `?host=` always names the open chat's remote host and is absent for this machine; a `?host=` naming no saved host is dropped.

# Appearance belongs to the local host

Written before the code (owner decision 2026-11-29, `decisions/appearance-local-host`). Display settings (theme, font, chat text size, animations, hotkeys, panels, status line and its items, showThinking) are stored by the local host and never follow the open chat's host. `toolSummaries` stays per host and follows the open chat's host. This replaces cases 39 (Appearance part) and 43 (late `ui-get` for display fields) above.

50. After a chat of a remote host opens, the page repaints with that host's theme, font, text size, hotkeys, panels or status line layout. Display settings always come from this machine's `ui` document, in both directions.
51. Settings → Chat display shows `toolSummaries` of the previous host after a switch, or this machine's. It shows the open chat's host, and a change of it is written to that host only.
52. A `ui-set` on a remote host (its Host agent, or another browser of it) changes this inbox's look. The remote host's display fields are ignored; its `ui` topic only refreshes `toolSummaries` while its chat is open.
53. A display change made in Settings is written to a remote host, or a `toolSummaries` change is written to this machine while a remote chat is open.
54. A page served only through a host (the phone path: no other local host) stops using that host's Appearance. The host serving the page is the page's local host.
55. Relay hosts share one origin (`/h/<hostId>/`) and so one `localStorage`. After the owner visits host A, opening host B first paints A's Appearance, and A's look stays while B is unreachable. Each relay host keeps its own startup cache; the loopback page keeps the plain key.
56. The change stream drops while the Appearance (or the open remote host's `toolSummaries`) changes. The reconnect `sync` reloads approvals but not the `ui` document, so the old look stays until a reload. A `sync` rereads the `ui` document.
57. Two `ui-get` reads overlap, or one finishes after a successful Settings write. The response that arrives last replaces the display, the revision and the cache even when it holds older settings. A read that a newer read or a write has overtaken is dropped.
