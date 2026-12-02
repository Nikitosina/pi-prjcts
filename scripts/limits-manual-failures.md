# Manual-only subscription limits: ways it can fail

Written before the code. Owner decision: usage limits refresh only when the owner presses a refresh button; opening, reloading or showing a page, and time passing, never contact a provider. Proof: `scripts/usage-limits-unit.mjs`, `scripts/usage-limits-recovery-unit.mjs` (fake endpoints, no network) and `scripts/ui2-limits-e2e.mjs` (private host, fake model, `PI_PROJECTS_LIMITS_FIXTURE`, headless Chrome).

## Host

- M1 A plain `limits-snapshot` read (page load, Settings → Providers, a reload) still polls a provider endpoint because the 5-minute schedule has passed.
- M2 A `limits-snapshot` with `visit: true` (older pages, a tab coming back) retries a provider that shows an error.
- M3 After a failure the host retries on its own once a backoff ends, without a click.
- M4 `limits-refresh` does not call the provider, or calls it twice for one click (no in-flight dedup), or twice inside the 15 s per-provider cooldown.
- M5 `limits-refresh` overrides a provider's `Retry-After` (delta seconds or HTTP date), or the hold starts at request time instead of response time.
- M6 A failed refresh drops the last numbers instead of keeping them with the reason.
- M7 A read reports values that were never fetched (fabricated 0 %, $0) instead of the empty state.

## UI 2.0

- M8 The page requests `limits-refresh` on load, or calls `limits-snapshot`/`limits-refresh` on a timer.
- M9 The status line offers no refresh control when there is no reading yet, so the owner cannot get a first value.
- M10 The refresh button has no accessible name, stays enabled while a refresh runs (double click sends two), or keeps spinning after it ends.
- M11 A failed refresh is silent, removes the values already shown, or opens a dialog or popup instead of saying so in place.
- M12 Settings → Providers refresh uses a different path and leaves the status line on old numbers.
- M13 Hiding the Subscription limits status item still shows the refresh button.

## UI 2.0: which providers the status line shows

Owner request: show or hide each provider's limits in the status line. The choice is the host's saved `limits-visibility` (Telegram
`/status` reads the same file), not page or `ui` state. Proof: `scripts/ui2-limits-e2e.mjs`.

- M14 Hiding a provider in Settings → Providers leaves it in the status line, or the choice is kept only in the page, so a reload, another
  browser or Telegram `/status` disagree.
- M15 Toggling a provider, or reading the toggles, sends `limits-refresh` or reaches a provider endpoint.
- M16 A refresh brings a hidden provider back into the status line, or stops refreshing it so re-showing it shows old numbers.
- M17 With every provider hidden the status line loses its refresh control, or Providers drops the rows of hidden providers so they
  cannot be shown again.
- M18 A failed save shows the new choice anyway, or rapid toggles of several providers leave the page and the host disagreeing.
- M19 A change from another tab or the Host agent leaves an open page on the old choice until a reload.
- M20 A toggle has no accessible name, cannot be switched from the keyboard, or loses focus when the list redraws.

## UI 2.0: details of one provider

Owner request: bring back the classic bar's per-provider details on hover. The details come from the readings the page already holds.

- M21 Hovering, focusing or tapping a provider asks the host for limits or reaches a provider, or a timer refreshes or closes the details.
- M22 The details miss what the classic popup said: each window's use, its reset (in how long and when), how old the reading is and
  where it came from, the period cost and account for Eliza, or the reason of a failed refresh next to the numbers it kept.
- M23 A hidden provider can still be opened from the status line.
- M24 The details open only for a mouse: no keyboard focus or tap opens them, Escape or a press outside does not close them, or
  Escape loses the keyboard's place.
- M25 On a narrow screen the details run off the screen or are cut by the status line's sideways scroll.

## UI 2.0: connecting Cursor

Owner decision (2026-11-04): the classic inbox is retired, and it was the only place to connect Cursor. Settings → Providers now
offers the same host sign-in (`cursor-connect`, PKCE through Cursor's own page). Proof: `scripts/ui2-limits-e2e.mjs`.

- M26 A signed-out (or failed) Cursor row in Settings → Providers offers no way to connect.
- M27 Connect sends anything but `cursor-connect`, or does not open Cursor's sign-in page with a PKCE challenge and no verifier; while
  the host waits, the row does not say so with a link to that page.
- M28 After the sign-in completes on the host, the open page shows Cursor's usage only after a reload, or learns it by polling instead
  of the host `limits` topic; the sign-in is not stored in the agent's `auth.json` at 0600.
- M29 A Cursor token reaches the page or a limits snapshot.

## UI 2.0: machine readout

Owner decision (2026-11-06): the classic inbox's machine readout returns as the status line item `machine`, and the disk shows free
space so a filling disk is visible. Proof: `scripts/machine-status-unit.mjs`, `scripts/ui2-settings-e2e.mjs` (U6),
`scripts/ui2-limits-e2e.mjs` (S1, S2; `PI_PROJECTS_MACHINE_FIXTURE`).

- S1 The status line has no memory, CPU, disk or battery reading, or shows the disk only as percent used, which hides how much room is
  left on a large disk.
- S2 Less than 50 GB free looks the same as a roomy disk.
- S3 A `ui` document saved before the item existed fails to read, or gains the item in a new place and loses the owner's order or
  hidden items.
- S4 The readout polls while the tab is hidden, or every poll rebuilds the whole status line and drops a provider's open details.

## Ollama Cloud (usage-limits-unit, ui2-limits-e2e O1-O2)

- O1 The key Pi holds is read from a provider other than the Ollama Cloud one, sent anywhere but the balance endpoint, or shown to the browser.
- O2 A current-plan response (`included.balance_usd` / `allowance_usd`) or a legacy one (`session` / `weekly` remaining percent) is read as the other, or a missing allowance shows 0 % used instead of no percent.
- O3 An unreadable response shows invented numbers instead of an error; a missing key shows a generic failure instead of saying what to add to Pi.

## Z.ai GLM Coding Plan (usage-limits-unit, usage-limits-recovery-unit, Z1-Z10)

- Z1 The Z.ai key is sent anywhere but the quota endpoint, shown to the browser, or logged.
- Z2 A `TIME_LIMIT` entry (the MCP and web-search allowance) shows up as a model window, or a `TOKENS_LIMIT` (older plans) entry is dropped.
- Z3 `unit` 3 (hours) and 6 (weeks) are mixed up, so 5 hours does not read as `5h` or 1 week as `7d`; an unknown unit shows a guessed window.
- Z4 The rounded `percentage` is used when `currentValue` and `usage` give the exact value, or `0` is shown when neither is present.
- Z5 A body with `success: false`, a `code` other than 200, or no `limits` array shows invented numbers instead of an error; a 401 or a missing key reads as a transient failure instead of the sign-in states Kimi has.
- Z7 The key is read only from `auth.json`, so a key Pi resolves from its config or environment gives "No Z.ai sign-in found".
- Z8 A successful refresh keeps a window the new response no longer has (a weekly window that disappears), or an empty response keeps the old windows; a failed refresh drops them.
- Z9 A body error is called a rejected key because its text says "token" or "expired"; a body-level auth code skips the retry with a changed credential.
- Z10 A window of another length (`unit` 3 with `number` 8, `unit` 6 with `number` 2) is shown as `5h` or `7d`, or takes the real window's slot.
- Z6 `quotaResetAt("zai/...")` ignores an exhausted Z.ai window.

## Claude: fall back to the Claude Code CLI sign-in (usage-limits-recovery-unit, C1-C6)

Owner decision (2026-11-29): Pi's own `anthropic` login can be dead while Claude Code (which `claude-bridge` runs through) is signed in.

- C1 With Pi's login absent or rejected (renewal or a 401/403) and a valid Claude Code credential, the Claude row shows no samples.
- C2 A transient Pi failure (network, 5xx, 429) falls back to Claude Code, or the fallback hides the real reason.
- C3 The Claude Code credential is refreshed, written, cached between attempts, or its token appears in a snapshot.
- C4 An expired Claude Code credential is sent anyway, or fails without saying it renews the next time Claude Code runs, or is not signed-out.
- C5 With no Claude Code credential either, the original Pi reason is replaced or lost.
- C6 A script reads the real keychain or `~/.claude` instead of the injected source.
