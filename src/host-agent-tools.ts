import { defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import { Type, type TSchema } from "typebox";
import { Value } from "typebox/value";
import { Request, errorText, type Request as RequestData } from "./state.ts";
import type { FocusTarget } from "./change-feed.ts";
import { plugins } from "./plugins.ts";
import { redactForAgent } from "./agent-redaction.ts";
import { STATUS_ITEM_IDS } from "./ui-settings.ts";
import { redeployTool } from "./redeploy-tool.ts";

type Action = RequestData["action"];
/** What the Host agent may do with one host action: run it, ask the owner first, or never (with the reason). */
export type ActionPolicy =
  { kind: "allow"; description: string } | { kind: "dangerous"; description: string } | { kind: "exclude"; reason: string };
const allow = (description: string): ActionPolicy => ({ kind: "allow", description });
const dangerous = (description: string): ActionPolicy => ({ kind: "dangerous", description });
const exclude = (reason: string): ActionPolicy => ({ kind: "exclude", reason });

/** The contract's minimum list of actions that need the owner's approval (docs/ui2-contract.md); `remove` has no request yet. */
export const DANGEROUS_MINIMUM = [
  "delete",
  "archive",
  "remove",
  "job-approve",
  "workspace-revoke",
  "github-revoke",
  "telegram-unpair",
  "upload-delete",
  "worktrees-cleanup",
  "remote-revoke",
  "schedule-delete",
  "routine-script-create",
  "routine-script-set",
] as const;

/**
 * Every host action, keyed so TypeScript refuses a `Request` member without an entry: a new UI action reaches the Host agent
 * with one line here, or states why it must not. `scripts/host-agent-e2e.mjs` checks the map against the live union.
 */
export const ACTION_POLICY: Record<Action, ActionPolicy> = {
  "api-version": allow("Read the inbox API version."),
  "inbox-hosts": exclude("Client-side host selection belongs to the local inbox."),
  "inbox-host-add": exclude("Only the local owner adds an inbox host."),
  "inbox-host-forget": exclude("Only the local owner forgets an inbox host."),
  "remote-reload": allow("Reload remote access configuration."),
  "remote-status": allow("Remote access status."),
  "remote-devices": allow("Paired remote devices."),
  "remote-pair-start": exclude("Pairing issues a code that grants a new device control of the host; the owner pairs in person."),
  "remote-pair-cancel": allow("Cancel a pending device pairing."),
  "remote-revoke": dangerous("Revoke a paired remote device."),
  "remote-rename": allow("Rename a paired remote device."),
  "command-intent-inspect": allow("Inspect one recorded command intent of a project."),
  "command-intents-snapshot": allow("Recorded command intents of a project."),
  "coordinator-skills": allow("Skills a project's coordinator has."),
  "prompts-snapshot": allow("A project's role prompts."),
  "ref-candidates": allow("Candidates for an inline reference in a project message."),
  "ref-preview": allow("Preview of an inline reference."),
  "mcp-catalog": allow("Configured MCP servers."),
  "mcp-probe": allow("Probe an MCP server."),
  "command-profiles-snapshot": allow("Command profiles of a project."),
  "command-profile-read": allow("Read one command profile."),
  "command-profile-set": allow("Change a command profile."),
  web: exclude("The answer carries the browser bearer token, which must not enter a transcript."),
  answer: allow("Answer a project's open question (inbox entry)."),
  list: allow("All projects with activity and open questions."),
  create: allow("Create a project for an absolute workspace path."),
  "models-snapshot": allow("Model catalog and a project's model settings."),
  "model-picker-snapshot": allow("Models offered by the model picker."),
  "usage-snapshot": allow("Token and cost usage of a project."),
  "event-log": allow("Recent host events."),
  "telemetry-snapshot": allow("Local diagnostic telemetry for a project."),
  "host-health": allow("Host process health."),
  "library-import": allow("Import files into a project's library."),
  "library-list": allow("A project's library files."),
  "library-read": allow("Read a library file."),
  "settings-snapshot": allow("A project's settings with their revision."),
  "settings-update": allow("Change a project's settings (expectedRevision from settings-snapshot)."),
  compact: allow("Compact a chat's context."),
  "chat-reload": allow("Rebuild a chat's prompt and tools."),
  "chat-reset": allow("Start a new context in a chat; history stays."),
  "artifacts-list": allow("Artifacts saved by a project's agents."),
  "worktrees-snapshot": allow("A project's worktrees."),
  "storage-summary": allow("Disk use per active project (sum of its storage rows), reused for 10 minutes unless fresh."),
  "storage-status": allow("A project's last storage measurement at once, whether a scan runs, and a cleanup run in flight."),
  "storage-usage": allow(
    "What a project keeps on disk per kind (worktrees, caches, disposable paths, Job videos, plugin rows) and what cleanup would free.",
  ),
  "worktrees-cleanup": dangerous("Delete a project's settled worktrees."),
  show: allow("A project with its chats, jobs and status."),
  search: allow("Search a project's chats and knowledge."),
  "chat-create": allow("Create a chat in a project."),
  "chat-update": allow("Rename, archive or restore a chat."),
  pause: allow("Pause a project's new work."),
  "jobs-snapshot": allow("A project's Jobs and agents."),
  "job-approve": dangerous("Approve a Ready Job: merges its PR."),
  resume: allow("Resume a paused project."),
  archive: dangerous("Archive a project."),
  restore: allow("Restore an archived project."),
  delete: dangerous("Delete a project."),
  "owner-setup-snapshot": allow("A project's workspace and GitHub setup."),
  "github-repository-inspect": allow("Inspect a GitHub repository."),
  "github-authorize": allow("Authorize GitHub access for a project."),
  "github-revoke": dangerous("Revoke a project's GitHub access."),
  "provider-pr-inspect": allow("Inspect a pull request."),
  "provider-conflict-inspect": allow("Inspect a pull request's merge conflicts."),
  "provider-ci-job-inspect": allow("Inspect one CI job."),
  "provider-ci-detail": allow("CI details of a pull request."),
  "provider-review-inspect": allow("Reviews of a pull request."),
  "provider-ci-inspect": allow("CI status of a pull request."),
  "github-read-snapshot": allow("Recorded GitHub reads of a project."),
  "github-write-inspect": allow("Inspect one recorded GitHub write."),
  "github-write-snapshot": allow("Recorded GitHub writes of a project."),
  "workspace-catalog": allow("Repositories a project may use."),
  "github-quick-authorize": allow("Authorize GitHub for a project in one step."),
  "workspace-quick-grant": allow("Grant a project its whole repository in one step."),
  "workspace-grant": allow("Grant a project workspace scopes."),
  "workspace-revoke": dangerous("Revoke a project's workspace grant."),
  "thread-dismiss": allow("Dismiss a settled agent."),
  "thread-steer": allow("Send instructions to a running agent."),
  "thread-stop": allow("Stop a running agent."),
  "thread-history": allow("An agent's transcript page."),
  "chat-history": allow("A chat's transcript page."),
  "transcript-text": allow("Full text of one transcript item."),
  "transcript-image": exclude("Returns image bytes; read the transcript text instead."),
  "archive-config": allow("Configure the previous-deployment archive."),
  "archive-projects": allow("Projects in the archive."),
  "archive-project": allow("One archived project."),
  "archive-history": allow("An archived transcript page."),
  "archive-text": allow("Full text of an archived transcript item."),
  "archive-image": exclude("Returns image bytes; read the archived text instead."),
  "thread-send": allow("Send a message to an agent."),
  "worker-contexts": allow("Context usage of agents."),
  "limits-snapshot": allow("Provider subscription limits."),
  "limits-refresh": allow("Refresh provider limits."),
  "limits-visibility": allow("Show or hide a provider in limits."),
  "machine-status": allow("CPU, memory, disk and battery of the machine."),
  "cursor-connect": exclude("Starts an interactive provider login in the owner's browser."),
  message: allow("Send a message to a project chat as the owner."),
  "upload-list": allow("A project's uploads."),
  "upload-read": allow("Read an upload."),
  "upload-delete": dangerous("Delete an upload."),
  "attachment-delete": exclude("Composer-only: removes a file the owner attached to an unsent message."),
  "schedule-create": allow("Schedule a message for a project."),
  "schedule-enable": allow("Enable or disable a schedule."),
  "schedule-run": allow("Run a schedule's prompt now, enabled or not."),
  "routine-script-create": dangerous("Create a script routine: one shell command run on a schedule in the project folder."),
  "routine-script-set": dangerous("Change a script routine's command, timeout or failure chat."),
  "schedule-output": allow("The kept output (last 64 KB), exit code and duration of one script routine run."),
  "schedule-update": allow("Change a routine's name, prompt, timing or cleanup settings (revision from schedule-snapshot)."),
  "schedule-delete": dangerous("Delete a schedule (restorable with schedule-restore for ten minutes)."),
  "schedule-restore": allow("Bring back a schedule deleted in the last ten minutes."),
  "schedule-snapshot": allow("A project's schedules."),
  "schedule-history": allow("Runs of a project's schedules."),
  "event-opt-in": allow("Opt a project in or out of local events."),
  "event-ingest": allow("Deliver a local event to a project."),
  "automation-snapshot": allow("A project's automations."),
  "automation-update": allow("Change a project's automations."),
  "webhook-rotate": dangerous("Rotate a project's webhook secret; existing senders stop working."),
  "follow-poll": allow("Poll followed pull requests now."),
  prs: allow("A project's pull requests."),
  "pr-review-open": allow("Read a PR review snapshot. Leave seen unset."),
  "pr-review-approve-step": exclude("Viewed files belong to the owner."),
  "pr-review-tour": exclude("Owner-requested scout."),
  "pr-review-tour-status": allow("Read the local review map."),
  "pr-review-files": allow("List files at an observed PR head."),
  "pr-review-file": allow("Read one file diff at an observed PR head."),
  "pr-review-lines": allow("Read context at an observed PR head."),
  "pr-review-add": exclude("Owner review draft."),
  "pr-review-edit": exclude("Owner review draft."),
  "pr-review-delete": exclude("Owner review draft."),
  "pr-review-publish": exclude("Only the owner may confirm a provider write."),
  "pr-review-checked": exclude("Only the owner may inspect an uncertain review."),
  "pr-review-send": exclude("Requires owner confirmation."),
  "pr-review-viewed": exclude("Viewed files belong to the owner."),
  "pr-watch": allow("Watch or unwatch a pull request."),
  "pr-hide": allow("Hide or show a pull request."),
  plugins: allow("Loaded plugins."),
  "project-plugin": exclude("Turning a plugin on or off for a project is the owner's decision in Project settings → Plugins."),
  "plugin-catalog": allow(
    "Plugins shipped with pi-prjcts and their state on this host: available, configured (restart needed), loaded or failed.",
  ),
  "plugin-restart": exclude("Only the owner can confirm interrupting the host to load a configured plugin."),
  "plugin-activate": exclude(
    "Adds a bundled plugin to the host's plugins.json; the owner does it in Settings → Plugins, and a separate restart loads it.",
  ),
  "plugin-section": allow("Read a plugin section as the owner sees it in Settings or the chat's right panel."),
  plugin: allow("Call a plugin method; methods the plugin does not declare as reads or safe writes need the owner's approval."),
  "work-submit": exclude("Worker-scoped admission path; the Host agent sends with message."),
  notes: allow("A project's notes."),
  "knowledge-list": allow("A project's knowledge files."),
  "knowledge-read": allow("Read a knowledge file."),
  "knowledge-write": allow("Write a knowledge file."),
  "knowledge-history": allow("Revisions of a knowledge file."),
  shutdown: exclude("Stops the host the Host agent runs in; the owner stops it."),
  "deploy-shutdown": exclude("Internal step of a deploy."),
  "deploy-snapshot": allow("Deploy settings and state."),
  "deploy-settings": allow("Change deploy settings; turning on nightly automatic deploys needs the owner's approval."),
  "deploy-start": exclude("Use the projects_redeploy tool: it deploys without approval and waits for the outcome."),
  "notify-feed": allow("Recent notices."),
  "telegram-snapshot": allow("Telegram connection status."),
  "telegram-token": exclude("Takes the bot token, a secret that must not enter a transcript."),
  "telegram-pair": exclude("Pairing issues a code that makes a Telegram account the owner; the owner pairs in person."),
  "telegram-unpair": dangerous("Unpair the owner's Telegram."),
  "telegram-resolve-held": dangerous("Resend a held Telegram attachment or mark it delivered."),
  "telegram-remove": dangerous("Remove the Telegram bot."),
  "host-agent-history": exclude("The Host agent's own transcript is already its context."),
  "host-agent-send": exclude("The Host agent would message itself."),
  "host-agent-stop": exclude("The Host agent would stop its own turn."),
  "host-agent-reset": exclude("The Host agent would reset its own context mid-turn."),
  "host-agent-settings": allow("The Host agent's model, thinking and disabled tools."),
  "approvals-list": allow("Owner approvals and their states."),
  "approval-decide": exclude("Only the owner decides approvals."),
  "ui-get": allow(
    "The owner's UI settings (theme, animations, hotkeys, panels, status line, thinking visibility, tool summaries) with their revision.",
  ),
  "ui-set": allow("Change the owner's UI settings with a partial patch (revision from ui-get)."),
  "tool-summaries-usage": allow("Tokens and cost of tool summaries, per project and for the Host agent, apart from the agents' own usage."),
  "storage-get": allow("Host storage settings: the workspace cache root (null keeps caches in each project's folder) with its revision."),
  "storage-set": allow(
    "Move the workspace cache root to an absolute folder, or null for each project's folder (revision from storage-get).",
  ),
  "tiers-get": allow("Model tiers with the model catalog (context window, prices, availability)."),
  "tiers-set": allow("Replace the model tiers (revision from tiers-get); a tier a project uses cannot be removed."),
  "profiles-get": allow("A project's profiles (coordinator, worker, scout, reviewer): tier, thinking, disabled tools, effective model."),
  "profiles-set": allow("Change one profile of a project (revision from profiles-get)."),
  "profile-tools": allow("The tools a project's profile is offered, grouped, with enabled flags."),
  "prompt-render": allow(
    "The assembled prompt of a project's profile (or profile host: yours), as sections with token estimates, and whether a chat runs it yet.",
  ),
  "prompt-blocks-get": allow(
    "Ordered behavior blocks of a prompt target (coordinator, worker, scout, reviewer of a project; host: your own; a worker has one delivery block per mode), with the revision.",
  ),
  "prompt-blocks-set": allow(
    "Replace a target's whole ordered block list (revision from prompt-blocks-get; null restores the built-ins). Your own changes apply from your next turn.",
  ),
  "memory-index": allow("A project's memory entries (preferences, decisions, procedures) and broken links."),
  "memory-undo": allow("Undo one memory write (revision of the write to undo)."),
  "memory-writes": allow("The undo state of the listed memory writes (path and revision), including writes older than the recent list."),
  "memory-recent": allow("A project's recent memory writes, each with whether it was undone and whether it is current."),
  "chat-stop": allow("Stop the running Coordinator turn of one chat of a project."),
};

/** Allowed actions that are dangerous for some inputs: unattended deploys, and plugin calls the plugin does not declare safe. */
const REQUEST_GATES: { [A in Action]?: (request: Extract<RequestData, { action: A }>) => boolean } = {
  "deploy-settings": (request) => request.settings.idle,
  plugin: (request) => {
    const kind = plugins.rpcKind(request.plugin, request.method, request.params);
    return kind !== "read" && kind !== "write";
  },
};

const members = new Map<string, TSchema>(
  Request.anyOf.map((member) => [String((member as { properties: { action: { const: string } } }).properties.action.const), member]),
);
export const hasAction = (action: string): boolean => members.has(action);
const gated = <A extends Action>(request: Extract<RequestData, { action: A }>): boolean =>
  (REQUEST_GATES[request.action as A] as ((value: typeof request) => boolean) | undefined)?.(request) ?? false;
/** Whether this exact request needs the owner's approval when an agent asks for it. */
export const isDangerous = (request: RequestData): boolean => ACTION_POLICY[request.action]?.kind === "dangerous" || gated(request);

/** The exact request `{ action, ...input }` if the agent may call it; throws a short refusal otherwise. */
export function validateCall(action: string, input: unknown): RequestData {
  const policy = members.has(action) ? ACTION_POLICY[action as Action] : undefined;
  if (!policy) throw new Error(`Unknown host action "${action}"; list them with host_actions`);
  if (policy.kind === "exclude") throw new Error(`"${action}" is not available to agents: ${policy.reason}`);
  if (input !== undefined && (typeof input !== "object" || input === null || Array.isArray(input)))
    throw new Error("input must be an object of the action's fields");
  const request = { ...(input as object), action };
  const schema = members.get(action)!;
  if (!Value.Check(schema, request))
    throw new Error(
      `Invalid input for ${action}: ${[...Value.Errors(schema, request)]
        .map((error) => `${error.instancePath || "/"} ${error.message}`)
        .join("; ")
        .slice(0, 1500)}`,
    );
  if (action === "pr-review-open" && "seen" in request && request.seen === true)
    throw Error("Only the owner can advance the last seen PR head");
  return request as RequestData;
}

/** Allowed and dangerous actions with their input schema (the action field left out), for `host_actions` and settings. */
export function agentActions(): { name: string; description: string; dangerous: boolean; input: unknown }[] {
  return [...members].flatMap(([name, schema]) => {
    const policy = ACTION_POLICY[name as Action];
    if (policy.kind === "exclude") return [];
    const { action: _, ...properties } = (schema as { properties: Record<string, unknown> }).properties;
    return [{ name, description: policy.description, dangerous: policy.kind === "dangerous", input: properties }];
  });
}

export const RESULT_CHARS = 12_000;
const bounded = (json: string) =>
  json.length <= RESULT_CHARS
    ? json
    : `${json.slice(0, RESULT_CHARS)}\n[cut: ${json.length - RESULT_CHARS} more characters; narrow the request, for example with a smaller limit]`;
const text = (value: unknown) => ({
  output: [{ type: "text" as const, text: typeof value === "string" ? value : bounded(JSON.stringify(value)) }],
});

/** What the tools need from the host; approvals are keyed by the tool task so a replayed call finds the same one. */
export type HostToolDeps = {
  dispatch(request: RequestData): Promise<unknown>;
  requestApproval(input: { key: string; request: RequestData; summary: string }): Promise<{ id: string; state: string }>;
  focus(target: FocusTarget): void;
  redeploy(requestId: string, taskId: string): void;
};

export const pendingText = (approval: { id: string; state: string }) =>
  approval.state === "pending"
    ? `Approval ${approval.id} is pending: the owner decides in the browser or Telegram. The host runs the request only if they approve, and the outcome arrives as a follow-up message. Do not retry.`
    : `Approval ${approval.id} is already ${approval.state}; its outcome was posted as a follow-up message.`;

const Summary = Type.String({ minLength: 1, maxLength: 300, description: "One line for the owner: what runs and why." });

/** The Host agent's tools: host actions through the same dispatch as the owner's browser, plus browser focus and UI settings. */
export function hostAgentTools(deps: HostToolDeps): ToolRegistration[] {
  const actions = defineTool({
    name: "host_actions",
    description:
      "List the host actions you can call with host_call: name, one-line description, input fields (JSON Schema) and whether it needs the owner's approval. Pass a filter substring to narrow the list.",
    parameters: Type.Object({ filter: Type.Optional(Type.String({ maxLength: 60 })) }),
    replay: "safe",
    async execute(args) {
      const filter = args.filter?.toLowerCase();
      const list = agentActions().filter((item) => !filter || `${item.name} ${item.description}`.toLowerCase().includes(filter));
      return text({
        actions: filter ? list : list.map(({ input: _, ...item }) => item),
        note: filter ? undefined : "Pass filter to see input fields.",
      });
    },
  });
  const call = defineTool({
    name: "host_call",
    description:
      "Run one host action exactly as the owner's browser does: { action, input } where input holds the action's fields without `action`. Actions marked dangerous do not run: they become an owner approval and the tool answers with its id at once. Give dangerous calls a one-line summary for the owner.",
    parameters: Type.Object({
      action: Type.String({ minLength: 1, maxLength: 60 }),
      input: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
      summary: Type.Optional(Summary),
    }),
    replay: "unsafe",
    async execute(args, api) {
      const request = validateCall(args.action, args.input ?? {});
      if (isDangerous(request)) {
        const approval = await deps.requestApproval({
          key: `host-agent:${api.conversationId}:${api.taskId}`,
          request,
          summary: args.summary ?? `${request.action} ${JSON.stringify(args.input ?? {}).slice(0, 200)}`,
        });
        return text(pendingText(approval));
      }
      try {
        return text({ ok: true, result: redactForAgent(request.action, (await deps.dispatch(request)) ?? null) });
      } catch (error) {
        return text({ ok: false, error: errorText(error) });
      }
    },
  });
  const focus = defineTool({
    name: "ui_focus",
    description:
      "Point the owner's open browser at a view: { view: 'project' | 'chat' | 'memory' | 'approvals' | 'settings' | ..., projectId?, chatId?, section? }. Use it only when the owner asks to see a view, not after changing a setting. Settings views do not open by themselves: the owner gets a button to open them.",
    parameters: Type.Object({
      view: Type.String({ pattern: "^[a-z][a-z0-9-]{0,39}$" }),
      projectId: Type.Optional(Type.String({ pattern: "^[a-f0-9-]{36}$" })),
      chatId: Type.Optional(Type.String({ pattern: "^(main|[a-f0-9-]{36})$" })),
      section: Type.Optional(Type.String({ pattern: "^[a-z][a-z0-9-]{0,39}$" })),
    }),
    replay: "safe",
    async execute(args) {
      deps.focus(args);
      return text("Focus sent to open browsers.");
    },
  });
  const uiSet = defineTool({
    name: "ui_set",
    description: `Change the owner's UI settings (theme, font, chatTextSize small|default|large|custom with chatTextPercent a whole number 50-200, animations, hotkeys, panels, status line, showThinking, toolSummaries { enabled, model }) with a partial patch. statusLine: false hides the whole status line; statusItems orders it and hides items: list every one of ${STATUS_ITEM_IDS.join(", ")} exactly once as { id, enabled }. Read the current list with host_call ui-get first.`,
    parameters: Type.Object({ patch: Type.Record(Type.String(), Type.Unknown()) }),
    replay: "unsafe",
    async execute(args) {
      try {
        const current = (await deps.dispatch(validateCall("ui-get", {}))) as { revision: unknown };
        return text({ ok: true, result: await deps.dispatch(validateCall("ui-set", { revision: current.revision, patch: args.patch })) });
      } catch (error) {
        return text({ ok: false, error: errorText(error) });
      }
    },
  });
  return [actions, call, focus, uiSet, redeployTool({ scope: "host-agent", start: deps.redeploy })] as ToolRegistration[];
}

/** A Coordinator's way to a dangerous host action: it only files the approval; the host runs it after the owner approves. The key is unique within one project's storage. */
export function ownerApprovalTool(input: {
  requestApproval(input: {
    key: string;
    conversationId: number;
    request: RequestData;
    summary: string;
  }): Promise<{ id: string; state: string }>;
}): ToolRegistration {
  return defineTool({
    name: "owner_approval_request",
    description: `Ask the owner to approve one dangerous host action, which the host then runs exactly as given: ${DANGEROUS_MINIMUM.filter(hasAction).join(", ")} and other actions the host marks dangerous. input holds the action's fields without \`action\` (the same as the browser sends). Answers at once with the approval id; the outcome arrives later as a follow-up message in this chat. Use it only for these actions; do everything else yourself.`,
    parameters: Type.Object({
      action: Type.String({ minLength: 1, maxLength: 60 }),
      input: Type.Record(Type.String(), Type.Unknown()),
      summary: Summary,
    }),
    replay: "safe",
    async execute(args, api) {
      const request = validateCall(args.action, args.input);
      if (!isDangerous(request))
        throw new Error(
          `"${request.action}" needs no approval; it is not a dangerous host action, so do it with your own tools or ask the owner.`,
        );
      const approval = await input.requestApproval({
        key: `${api.conversationId}:${api.taskId}`,
        conversationId: Number(api.conversationId),
        request,
        summary: args.summary,
      });
      return text(pendingText(approval));
    },
  }) as ToolRegistration;
}
