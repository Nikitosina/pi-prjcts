import type { Conversation, ToolExecutionApi, ToolRegistration, Tx, defineExtension } from "@earendil-works/pi-durable";
import type { Context } from "@earendil-works/chord/context";
export type { Conversation, ToolExecutionApi, ToolRegistration, Tx, Context };
import type * as Durable from "@earendil-works/pi-durable";
import type * as Typebox from "typebox";
import type * as TypeboxValue from "typebox/value";
import type * as ChordContext from "@earendil-works/chord/context";
import type { Jobs } from "./jobs.ts";
import type { Project, WorkspaceAuthorization } from "./state.ts";
import type { PrNotice } from "./pr-notices.ts";
import type { CliResult } from "./vcs.ts";
import type { WorkspaceIntent, WorkspaceLease, WorkspaceReceipt, WorkspaceScope } from "./workspace-types.ts";
import type { WorkspaceAuthority } from "./workspace-capabilities.ts";

/*
 * Host plugin API. A plugin is a module that exports `{ name, version?, register(api) }` (default export or named exports); the host calls
 * `register` once at start with a HostPluginApi and the plugin hands back its capabilities through `api.provide(...)`.
 * Nothing a plugin registers is visible until `register` returns: a throwing plugin leaves no partial registrations.
 *
 * Capabilities (all optional):
 *  - vcs        a checkout kind besides git: root detection, status, diffs, PR-head snapshots, branch continuation.
 *  - workspace  a workspace-grant provider for that kind: one-click grant, worktree backend, worker binding, cleanup facts, setup cards.
 *  - prs        a pull-request provider: card data, detail, `#` refs, watch/hide, transitions for the monitor, notices.
 *  - follow     publication-receipt based Follow PRs for the provider: observe, auto-fix brief.
 *  - merge      result acceptance for the checkout kind: inspect a PR, merge at the approved head, auto-merge, pull the main checkout.
 *  - coordinatorTools  tools (and an instruction snippet) offered to the coordinator for matching projects.
 *  - rpc        namespaced host RPCs, called as { action: "plugin", plugin, method, id?, params? }.
 *  - rpcPolicy  per rpc method: "read" | "write" | "dangerous" or a function of params; agents need approval for unclassified methods.
 *  - uncertainWrites  durable "an outcome is unknown" check that blocks automatic admission.
 *  - workerTools  tools (and an instruction snippet) for whole-repository workers; frozen per thread like every worker tool.
 *  - leaseName  canonical name for host lease resources the plugin owns (aliases share one lease).
 *  - lifecycle  pause around project lifecycle changes; close at host shutdown.
 *  - cleanup    a step of each project's Workspace cleanup routine (for example erasing idle devices the plugin owns).
 *  - sections   declarative views in Settings → Plugins and the chat's right panel, rendered by core (no plugin browser code).
 */

/** Libraries the plugin must use instead of importing its own copies (Durable docs and tools only work with the host's instances). */
export type PluginLib = {
  durable: typeof Durable;
  typebox: typeof Typebox;
  value: typeof TypeboxValue;
  chord: typeof ChordContext;
  docs: { jobs: typeof Jobs };
};
export type Extension = ReturnType<typeof defineExtension>;
export type PrId = string;

// ---- vcs ----
export type CodeDiffParts = { mergeBase: string; changed: string; diff: string; untracked: string[] };
export type ContinuationBranch = { name: string; sha: string };
export type VcsProvider = {
  /** Checkout kind reported by findVcsRoot; also the workspace grant provider id. */
  kind: string;
  /** True when `dir` itself is a checkout root of this kind. Wins over `.git` in the same directory. */
  isRoot(dir: string): boolean;
  /** Metadata folder names workers must never read or write. */
  privateDirs?: readonly string[];
  /** Uncommitted paths (status lines) of a checkout; null when unreadable. */
  changedFiles(cwd: string): Promise<string[] | null>;
  /** Diff of HEAD plus uncommitted work against the merge-base with `base` (default: provider default). The host counts files from `diff` (git-style ---/+++ blocks; a block without a hunk header counts its "+" lines). */
  codeDiff(
    root: string,
    base: string | undefined,
    helpers: {
      text(result: Promise<CliResult>, what: string, tolerate?: boolean): Promise<string>;
      cap: number;
      /** Only this file or directory, relative to `root`; validated by the host and given only when codeDiffPath is set. */
      path?: string;
    },
  ): Promise<CodeDiffParts>;
  /** codeDiff honors `helpers.path`; without it the host refuses path narrowing for this kind. */
  codeDiffPath?: true;
  /** Name-status output between the candidate's merge base with the provider's base branch and candidate (no working changes). Throw on failure. */
  candidateNameStatus?(root: string, candidate: string): Promise<string>;
  /** Branch, head and status lines of a worker worktree. */
  workerState(root: string): Promise<{ branch: string; head: string; status: string }>;
  /** Resolves and authorizes an existing branch (or PR) for a new worker thread to continue. */
  resolveContinuation(project: Project, ref: string, checkout: string): Promise<ContinuationBranch>;
  /** Extra worker rules (one sentence) added to every worker/scout/reviewer role text. */
  workerRule?: string;
  /** Executable names a GitHub command profile must not run (this kind's own tools). */
  executables?: readonly string[];
  /** Executables the coordinator's VCS shell may run, and why a call (arguments after the executable) is refused; undefined allows it. */
  coordinatorShell?: { executables: readonly string[]; blocked(executable: string, args: string): string | undefined };
};

// ---- workspace ----
export type QuickWorkspacePreview =
  | {
      available: true;
      provider: string;
      repositoryId: string;
      ownerCheckout: string;
      approvedRoot: string;
      head: string;
      dirty: boolean;
      subpath?: string;
      sharedObjectStore?: string;
      login?: string;
      /** Rows and bullets for the confirm dialog (provider texts). */ dialog?: {
        checkoutLabel: string;
        rows?: Array<[string, string]>;
        bullets: string[];
      };
    }
  | { available: false; blocker: string };

export type IsolationFacts = Record<string, string>;
export type IsolationBackend = {
  /** Provider-specific checks before an allocation or reconcile (after the host's own path checks). */
  preflight(scope: WorkspaceScope, input: { owner: string; target: string }): Promise<{ facts: IsolationFacts; reason: string | null }>;
  add(
    intent: WorkspaceIntent,
    facts: IsolationFacts,
  ): Promise<{ state: "blocked" | "allocated" | "uncertain"; facts: IsolationFacts; lease: WorkspaceLease | null; reason: string | null }>;
  /** What the provider currently reports for the scope's worktree; null when absent. */
  entry(scope: WorkspaceScope): Promise<{ facts: IsolationFacts; lease: WorkspaceLease | null } | null>;
  exact(scope: WorkspaceScope, actual: { facts: IsolationFacts; lease: WorkspaceLease | null }): boolean;
  /** Status command whose output must be empty before a release. */
  statusCommand(): { file: string; args: string[] };
  /** Fenced, unforced removal after the host's activity and status checks. */
  release(
    intent: WorkspaceIntent,
    current: WorkspaceReceipt,
  ): Promise<{ ok: true; facts: IsolationFacts } | { ok: false; reason: string; facts?: IsolationFacts; lease?: WorkspaceLease | null }>;
};

export type AllocationPlan = {
  name: string;
  branch: string;
  baseRevision: string;
  headRevision: string;
  leaseReason: string;
  sharedObjectStore: string | null;
  continueBranch?: true;
};
export type BindContext = {
  project: Project;
  repository: WorkspaceAuthorization["repositories"][number];
  scopeId: string;
  whole: boolean;
  /** Base revision frozen in a folder-limited scope. */
  scopeBaseRevision: string;
  threadId: string;
  workId: string;
  conversationId: number;
  allocationThread: string;
  /** Scope frozen by an earlier allocation of the same intent, if any. */
  allocated: WorkspaceScope | undefined;
  continued: ContinuationBranch | undefined;
  root: Conversation;
  controlRoot: string;
  isClosed(): boolean;
  taskText(): Promise<string>;
};
export type AttachContext = BindContext & { receipt: WorkspaceReceipt; receipts: readonly WorkspaceReceipt[]; plan: AllocationPlan };
export type WorkerAttachment = {
  /** Folder workers run in (inside the worktree). */
  workDir: string;
  /** Runs after the worktree is ready (e.g. lease renewal); a throw refuses the dispatch. */
  start(): Promise<void>;
  tools(authority: WorkspaceAuthority): Promise<ToolRegistration[]>;
  /** Rewrites or blocks a worker shell command. */
  guard(command: string): string;
  /** Checked before every tool call of the worker; `block` refuses it. */
  beforeTool?(): Promise<{ block: string } | undefined>;
  /** Appended to the worker's frozen instructions in whole-repository mode. */
  instructions: string;
};
export type CoordinatorBindContext = Omit<BindContext, "workId" | "taskText" | "continued"> & { chatId: string };
export type CoordinatorAttachContext = CoordinatorBindContext & Pick<AttachContext, "receipt" | "receipts" | "plan">;
export type CoordinatorAttachment = Pick<WorkerAttachment, "workDir" | "start"> & {
  /** Verifies allocation and lease ownership without requiring clean files or the original HEAD. Throws to refuse execution. */
  checkOwned(): Promise<void>;
  /** Stops and drains runtime handles without removing the workspace or transferring ownership. */
  detach(): Promise<void>;
};
export type TaskPlanContext = Omit<BindContext, "continued"> & {
  source: import("./coordinator-workspace-state.ts").CoordinatorWorkspaceReady;
  baseCommit: string;
};
export type TaskAttachContext = Omit<BindContext, "continued"> & Pick<AttachContext, "receipt" | "receipts" | "plan">;
/** What a task checkout holds right now, read from the checkout itself (never from the plan, the receipt or the requested commit). */
export type TaskCheckoutState = {
  /** The full commit the mounted checkout is at. */
  revision: string;
  /** No uncommitted, untracked or in-progress changes anywhere in the checkout. */
  clean: boolean;
};
export type TaskAttachment = CoordinatorAttachment & {
  instructions: string;
  /**
   * Reads the bound checkout's actual commit and cleanliness. The host calls it on every read turn of a scout or reviewer of a full commit, first and reused
   * alike, and only reports a read when it returns the requested commit and `clean`. Without it, or when it throws, a reader of this provider is refused.
   */
  confirmRevision?(): Promise<TaskCheckoutState>;
};
export type SetupCard = {
  id: string;
  state: "connected" | "available" | "blocked";
  title: string;
  /** Plain text. */
  body: string;
  /** Opaque revision the connect call must echo. */
  revision: string;
  connect?: {
    label: string;
    dialog: { title: string; subtitle?: string; intro?: string; bullets: string[]; confirmLabel: string };
    rpc: { plugin: string; method: string };
    success: string;
  };
};
export type WorkerFacts = {
  threadId: string | null;
  branch: string | null;
  removable: boolean;
  reasons: string[];
  pullRequests: Array<{ number: number; state: string }>;
  /** Clean checkout still at the commit it was created from. */ atBase?: boolean;
};
export type WorkspaceProvider = {
  /** workspaceAuthorization.provider value and checkout kind (matches a VcsProvider.kind). */
  id: string;
  /** One-click grant facts for a project whose checkout walked up to `walkedRoot`; the host builds the grant from them. */
  quickPreview(project: Project, walkedRoot: string): QuickWorkspacePreview;
  /** Keeps provider authorizations bound to the workspace grant after it changes. */
  rebind?(project: Project): Project;
  isolation: IsolationBackend;
  /** The project folder, not the checkout root, is the standing-instructions root. */
  standingAtProjectRoot?: boolean;
  /** Lease owner of this project's worktrees (distinguishable from the owner's own sessions). */
  leaseOwner(project: Project): string;
  /** Names, branch and base of a worker worktree: frozen with the receipt on first allocation, then reused. */
  plan(context: BindContext): Promise<AllocationPlan>;
  attach(context: AttachContext): Promise<WorkerAttachment>;
  /** Opts in to verification with the bound worker shell guard. Read the full current commit from the worktree; throw if unreadable. */
  verificationHead?(workDir: string): Promise<string>;
  /** Explicit chat ownership, without worker publication policy or a fabricated Job. */
  coordinator?: {
    plan(context: CoordinatorBindContext): Promise<AllocationPlan>;
    attach(context: CoordinatorAttachContext): Promise<CoordinatorAttachment>;
  };
  /** Shell policy of task helpers (shared and isolated), which never publish; core's Git helper policy applies when absent. */
  helperGuard?(command: string): string;
  /** Chosen-commit task allocation without independent publication policy. */
  task?: {
    plan(context: TaskPlanContext): Promise<AllocationPlan>;
    attach(context: TaskAttachContext): Promise<TaskAttachment>;
  };
  /** Cleanup inventory: facts of one allocated worker worktree and the removal. */
  workerFacts(input: {
    project: Project;
    root: Conversation;
    receipt: WorkspaceReceipt;
    busy(threadId: string): boolean;
  }): Promise<WorkerFacts>;
  /** Exact facts for owner-approved worker cleanup. Unknown, dirty or unpublished work must refuse. */
  removalSnapshot?(input: { project: Project; root: Conversation; receipt: WorkspaceReceipt }): Promise<{ state: string; risks: string[] }>;
  /** Rechecks the snapshot and removes under its exact lease fence, without force or lease handoff. */
  removeApproved?(input: {
    project: Project;
    root: Conversation;
    receipt: WorkspaceReceipt;
    state: string;
  }): Promise<{ ok: true; started: true } | { ok: false; started: boolean; error: string }>;
  /** Exact registered mount and storage facts; local work may be unreadable until remount. */
  remountSnapshot?(input: { project: Project; root: Conversation; receipt: WorkspaceReceipt }): Promise<{ state: string; risks: string[] }>;
  /** Restores the approved mount without retiring its receipt or authorizing removal. */
  remountApproved?(input: {
    project: Project;
    root: Conversation;
    receipt: WorkspaceReceipt;
    state: string;
  }): Promise<{ ok: true; started: true } | { ok: false; started: boolean; error: string }>;
  /**
   * Removes a worker worktree (unforced, fenced). `atBase`: a scout's or reviewer's worktree the host saw clean at its base commit after
   * the reader ended; the provider rechecks that and may then remove it although that commit or its branch is on no remote.
   */
  remove(input: { entry: string; leaseOwner: string; atBase?: true }): Promise<{ ok: true } | { ok: false; error: string }>;
  /** Worktrees that are not plain directories (size is never measured). */
  virtualMount: boolean;
  mountLabel?: string;
  /** One sentence for the workspace catalog entry of a whole-repository scope. */
  wholeRepositoryNote?: string;
  setupCards?(project: Project): SetupCard[];
};

// ---- prs ----
export type PrCounts = { ok: number; failed: number; running: number };
/** One open PR as the card, the monitor and the `#` menu see it. All text is provider data: clipped by the provider, escaped at render. */
export type PrCardData = {
  id: PrId;
  /** What the composer inserts, e.g. "#123". */
  ref: string;
  title: string;
  url: string;
  branch: string;
  author: string;
  /** failing: a required check failed or conflicts; running: required checks unfinished; green: required checks satisfied; none: no checks yet. */
  state: "failing" | "running" | "green" | "none";
  conflicts: boolean;
  autoMerge: boolean;
  mergeFailed: boolean;
  status: string;
  counts: PrCounts;
  failedChecks: string[];
  requiredFailed: boolean;
  /** Changes when new work lands (diff-set, head): transitions are reported once per revision. */
  revision: number | string | null;
  updatedAt: string;
  /** Optional review facts (providers with reviews): the monitor reports changes-requested / approved / new unresolved threads. */
  draft?: boolean;
  review?: "approved" | "changes" | "required" | null;
  /** Unresolved review threads. */
  unresolved?: number;
};
/** Transitions the PR monitor can report. */
export type PrTransition =
  "ci-failed" | "ci-recovered" | "conflicts" | "merge-failed" | "merged" | "closed" | "changes-requested" | "approved" | "review-comments";
export type PrListing = { prs: PrCardData[]; fetchedAtMs: number | null; error: string | null; rateLimitedUntilMs: number | null };
export type PrDetailData = {
  id: PrId;
  title: string;
  status: string;
  url: string;
  conflicts: boolean;
  counts: PrCounts;
  failedChecks: string[];
  draft?: boolean;
  review?: PrCardData["review"];
};
export type PrCheck = { name: string; result: string };
export type PrIteration = { head: string; base: string; checks?: PrCheck[] };
export type PrRange = { base: string; head: string };
export type PrFile = { patchId?: string; path: string; status: string; blob: string; stats?: { additions: number; deletions: number } };
export type PrReviewThread = {
  id?: string;
  path: string;
  side: "LEFT" | "RIGHT";
  line: number | null;
  commit: string | null;
  resolved: boolean;
  outdated: boolean;
  comments: { author: string; body: string; createdAt?: string }[];
  severity?: string;
  kind?: "ai" | "human";
};
export type PrReviewSnapshot = {
  description?: string;
  providerId?: string;
  url?: string;
  branch?: string;
  baseBranch?: string;
  state?: string;
  title: string;
  author: string;
  head: string;
  iterations: PrIteration[];
  notice?: string;
  threads: PrReviewThread[];
};
export type PrVerdict = "COMMENT" | "APPROVE" | "REQUEST_CHANGES";
export type PrPublish =
  | {
      kind: "review";
      verdict: PrVerdict;
      summary: string;
      comments: { path: string; side: "LEFT" | "RIGHT"; from: number; to: number; body: string; head: string }[];
    }
  | { kind: "reply"; threadId: string; body: string }
  | { kind: "resolve" | "unresolve"; threadId: string };
export type PrReviewSource = {
  publish?(project: Project, id: PrId, snapshot: PrReviewSnapshot, op: PrPublish): Promise<{ url: string }>;
  capabilities: {
    publish?: boolean;
    reply?: boolean;
    resolve?: boolean;
    /** Verdicts the provider can publish; every verdict when absent. */
    verdicts?: PrVerdict[];
    viewedSync: boolean;
    annotations: boolean;
    issues: boolean;
    suggestions: boolean;
  };
  authorize(project: Project): Promise<string>;
  snapshot(project: Project, id: PrId, observed: readonly string[]): Promise<PrReviewSnapshot>;
  files(project: Project, id: PrId, range: PrRange): Promise<PrFile[]>;
  fileDiff(project: Project, id: PrId, path: string, range: PrRange): Promise<string>;
  fileLines(project: Project, id: PrId, path: string, sha: string, from: number, count: number): Promise<string[]>;
};
export type PrProvider = {
  review?: PrReviewSource;
  id: string;
  /** Shown as the card group and in events ("GitHub", or a plugin's label). */
  label: string;
  /** Kind of the per-project watch document (persisted; keep stable across versions). */
  watchDocKind: string;
  /** Throws for an id this provider cannot use (watch/hide requests are checked before they are stored). */
  validateId?(id: PrId): void;
  /** Link to a PR by id (also for PRs that left the open list). */
  url(id: PrId, project?: Project): string;
  /** Link to an issue-tracker ticket key (ABC-123) mentioned next to this provider's PRs. */
  ticketUrl?(key: string): string;
  /** Whether the provider serves this project at all. */
  applies(project: Project): boolean;
  /** `include`: ids the host monitors or shows regardless of authorship (watched, worker-published). */
  list(project: Project, options: { force?: boolean; include?: readonly PrId[] }): Promise<PrListing>;
  /** PRs that touch the project's own folder (monitored without being watched). */
  touching?(project: Project): Promise<PrId[]>;
  detail(project: Project, id: PrId): Promise<PrDetailData>;
  /** Ids written in an owner message (`#123`), distinct, in order, at most `max`. `project` lets a provider tell its own PR URLs from others. */
  parseRefs(text: string, max?: number, project?: Project): PrId[];
  /** Turns what the owner typed to watch or hide (`123`, `#123`, a PR URL) into an id; throws when it is not a PR of this project. */
  normalizeId?(project: Project, input: string): PrId;
  /** Transitions the monitor reports (default: ci-failed, conflicts, merge-failed, merged, closed). */
  transitions?: readonly PrTransition[];
  /** Transitions that also raise a host notice, browser and Telegram (default: ci-failed, merged). */
  noticeFor?: readonly PrTransition[];
  /** Transitions Follow PRs already reports for this provider, so the monitor stays quiet about them: `events` are coordinator event lines, `notices` host notices. */
  followCovers?: { events: readonly PrTransition[]; notices: readonly PrTransition[] };
  /** Current state of a PR that left the open list; never cached. */
  status(project: Project, id: PrId): Promise<{ status: string; merged: boolean; closed: boolean }>;
  /** PRs this project's workers opened (always monitored). */
  published(root: Conversation, project: Project): Promise<PrId[]>;
};

// ---- follow ----
export type FollowPrState = {
  state: "open" | "closed" | "merged";
  head: string;
  ref: string;
  /** Branch the PR merges into, when the provider knows it; without it Follow PRs reads it through the merge provider's `inspect`. */
  base?: string;
  title: string;
  updatedAt: string;
  ci: { sha: string; result: "failed" | "passed" } | null;
  lastReview: number;
  lastComment: number;
  lastLineComment: number;
  /** Host-owned: the merge's main checkout pull was skipped, so a later poll retries it. Providers neither set nor read it. */
  pullSkipped?: true;
};
export type FollowItem = { id: string; line: string; notice?: Pick<PrNotice, "kind" | "text"> };
export type FollowFailure = {
  repo: { repositoryId: string; numericId?: number };
  number: number;
  title: string;
  head: string;
  ref: string;
  checks: string[];
  /** Failed-check detail for the built-in auto-fix brief (untrusted provider data, already capped). */ detail?: string;
  /** Set by a plugin provider: the auto-fix task text for this failure. */ brief?: (input: {
    attempt: number;
    cap: number;
    hasThread: boolean;
  }) => string;
  provider?: string;
};
export type FollowRepoState = { baselined: boolean; prs: Record<string, FollowPrState> };
export type FollowProvider = {
  id: string;
  /** Event kind for deliveries, e.g. "<id>.follow". */
  eventKind: string;
  label: string;
  /** The current, workspace-bound provider authorization of the project, or undefined when Follow PRs should skip it. */
  repository(project: Project): { repositoryId: string } | undefined;
  observe(input: {
    root: Conversation;
    project: Project;
    repositoryId: string;
    prior: FollowRepoState | undefined;
    signal: AbortSignal;
  }): Promise<{ state: FollowRepoState; items: FollowItem[]; failed: FollowFailure[] }>;
  published(root: Conversation, project: Project): Promise<Array<{ number: number; conversationId: number }>>;
};

// ---- merge (result acceptance) ----
export type MergeFacts = {
  state: "open" | "merged" | "closed";
  draft: boolean;
  /** Head revision of the PR right now. */
  head: string;
  /** Branch the PR merges into. */
  base: string;
  /** yes: merge now; later: blocked on checks or review, auto-merge can wait; no: conflicts. */
  mergeable: "yes" | "later" | "no";
};
export type MergeTarget = { checkout: string; pr: string; signal: AbortSignal };
/** `refused` means the provider answered and nothing was merged; a throw means the outcome of the call is unknown. */
export type MergeAnswer = { ok: true } | { ok: false; refused: string };
export type MergeProvider = {
  /** Checkout kind this provider accepts results for; matches VcsProvider.kind. */
  kind: string;
  inspect(input: MergeTarget): Promise<MergeFacts>;
  /** Marks a draft PR ready for review; without it a draft cannot be approved. */
  markReady?(input: MergeTarget): Promise<MergeAnswer>;
  /** Merges exactly `head`; must refuse when the PR head differs. */
  merge(input: MergeTarget & { head: string }): Promise<MergeAnswer>;
  /** May arm a head-pinned merge or leave waiting to the caller. `waiting: false` requests an immediate direct merge. */
  enableAutoMerge(input: MergeTarget & { head: string }): Promise<{ ok: true; waiting: boolean } | { ok: false; refused: string }>;
  /** Fast-forwards the main checkout of `base` when it is clean and on that branch; never throws for an expected skip. */
  pullMain(input: { checkout: string; base: string; signal: AbortSignal }): Promise<{ pulled: true } | { pulled: false; reason: string }>;
};

// ---- coordinator tools / rpc / writes ----
export type CoordinatorToolsProvider = {
  /** Installed always (recorded calls resolve), offered only where `applies`. */
  create(input: {
    projectId: string;
    root: () => Conversation | undefined;
    isCoordinator: (id: Conversation["id"]) => boolean;
    /** The chat of a Coordinator conversation (`main` or the chat id); undefined for any other conversation. Trust it, never a chat named by the model. */
    chatIdOf: (id: Conversation["id"]) => string | undefined;
  }): {
    tools: ToolRegistration[];
    extension: Extension;
  };
  applies(project: Project): boolean;
  /**
   * The coordinator's rules for these tools as an editable integration block (`plugin:<plugin name>`, Settings → Prompt): shown
   * while `applies` and `on` hold. `text` may use `{project}`, `{projectId}` and `{githubRepos}`. Replaces `instructions`.
   */
  prompt?: { name: string; text: string; on?(project: Project): boolean };
  /** Older form: appended to the coordinator instructions of matching projects as locked text. Ignored when `prompt` is set. */
  instructions?(project: Project): string;
};
export type PluginRpcContext = {
  params: unknown;
  projectId: string | undefined;
  /** Runs `fn` with the project's Durable root conversation (opens the project's runtime). */
  withRoot<T>(projectId: string, fn: (root: Conversation) => Promise<T>): Promise<T>;
  /**
   * Changes a project record while the project is idle: `validate` runs before and again under the lock (throw to refuse);
   * `apply` returns the new project. Refused while work is queued or running.
   */
  mutateIdle(projectId: string, change: { validate(project: Project): void; apply(project: Project): Project }): Promise<void>;
};
export type PluginRpcHandler = (context: PluginRpcContext) => Promise<unknown>;
/** What an RPC call does, for agents: reads and safe writes run; `dangerous` calls need the owner's approval. */
export type PluginRpcKind = "read" | "write" | "dangerous";
/** Per method, or per call from its params; a method without one is treated as dangerous when an agent calls it. */
export type PluginRpcPolicy = PluginRpcKind | ((params: unknown) => PluginRpcKind);

export type WorkerToolsProvider = {
  /** Whether a new thread of this project gets the tools. Threads keep the tool set they were first bound with. */
  offered(projectId: string): boolean;
  create(input: { projectId: string; threadId: string; conversationId: number }): ToolRegistration[];
  /** Appended to the instructions of workers that have the tools. */
  instructions?: string;
};
export type LifecycleHooks = {
  /** Called before a project lifecycle change (pause, resume, archive, delete); throw to refuse it. Returns the resume callback. */
  pause?(projectId: string): () => void;
  /** A write of this project whose outcome is unknown and kept outside the Durable store; the host refuses to turn the plugin off while it answers a reason. Fails closed: a throw refuses too. */
  unresolved?(projectId: string): string | null;
  /** Host shutdown: abort outstanding work. */
  close?(): Promise<void>;
};
/** Settings → Plugins (the plugin's card) or the chat's right panel, under Workers and Pull requests. */
export type SectionPlace = "settings" | "chat";
export type SectionTone = "neutral" | "good" | "work" | "needs" | "bad";
export type SectionContext = {
  /** The selected project; a settings section may be read without one. */
  projectId: string | undefined;
  /** The selected chat (`main` or a chat id); only chat sections get one. */
  chatId: string | undefined;
};
/** A view core renders as escaped text. Every string is plain text; the host refuses a view that breaks a limit. */
export type PluginSection = {
  /** 1 to 60 characters. */
  title: string;
  place: SectionPlace;
  /** Read again every N ms (an integer, at least 2000) while the section is shown and the page is visible. */
  refreshMs?: number;
  read(context: SectionContext): Promise<SectionView>;
};
export type SectionView = {
  /** At most 50. */
  rows: SectionRow[];
  /** Shown instead of the rows when there are none; up to 300 characters. */
  empty?: string;
  /** One muted line under the rows; up to 300 characters. */
  footer?: string;
};
export type SectionRow = {
  /** A muted key before the text (key/value rows); up to 60 characters. */
  label?: string;
  /** Up to 500 characters. */
  text: string;
  /** A badge; the label is up to 40 characters. */
  status?: { label: string; tone?: SectionTone };
  /** Muted lines under the text: at most 3 of up to 500 characters. */
  detail?: string[];
  /** At most 3; http and https only, opened in a new tab. */
  links?: SectionLink[];
  /** At most 3. */
  buttons?: SectionButton[];
};
/** The label is up to 300 characters, the URL up to 500. */
export type SectionLink = { label: string; url: string };
export type SectionButton = {
  /** Up to 40 characters. */
  label: string;
  /** A method of this plugin's `rpc` with an `rpcPolicy` entry. */
  method: string;
  /** JSON of at most 2 KB, sent as the call's params. */
  params?: unknown;
  /** Asks the owner first; required when the policy for these params is "dangerous". Up to 300 characters. */
  confirm?: string;
};

export type PluginCapabilities = {
  vcs?: VcsProvider;
  workspace?: WorkspaceProvider;
  prs?: PrProvider;
  follow?: FollowProvider;
  merge?: MergeProvider;
  coordinatorTools?: CoordinatorToolsProvider;
  rpc?: Record<string, PluginRpcHandler>;
  /** Agent policy of the `rpc` methods (Host agent `host_call`); unclassified methods need the owner's approval. */
  rpcPolicy?: Record<string, PluginRpcPolicy>;
  uncertainWrites?: (tx: Tx, root: Conversation["id"]) => Promise<boolean>;
  workerTools?: WorkerToolsProvider;
  /** Canonical lease name for a resource the plugin owns, or undefined to leave it to others. */
  leaseName?: (resource: string) => string | undefined;
  lifecycle?: LifecycleHooks;
  /** One step of a project's Workspace cleanup routine, after the core steps. Resolves with a one-line summary; throws when it failed.
   * Remove only what the plugin owns and nobody uses now, and nothing used within `unusedDays`. */
  cleanup?: (input: { projectId: string; unusedDays: number; signal: AbortSignal }) => Promise<string>;
  /** The plugin's row in a project's Storage: what it keeps on disk for the project and what its cleanup step would free; null when nothing. */
  usage?: (input: {
    projectId: string;
    unusedDays: number;
    signal: AbortSignal;
  }) => Promise<(Omit<import("./storage-usage.ts").StorageMeasure, "note"> & { label: string; note?: string }) | null>;
  /** Declarative sections by id (kebab-case, at most 4). */
  sections?: Record<string, PluginSection>;
};
export type LeaseHolder = { projectId: string; threadId: string };
export type LeaseAnswer =
  | { acquired: true; resource: string; until: string }
  | { acquired: false; resource: string; heldBy: LeaseHolder; until: string; waitedMs: number };

export type ProjectPauseControl = {
  pause(id: string, reason: string, requestId: string): Promise<boolean>;
  resume(id: string): Promise<boolean>;
  owns(id: string): Promise<boolean>;
  notice(message: string): Promise<void>;
};

export type HostPluginApi = {
  /** The plugin's own name. */
  name: string;
  /** Plugin-owned persisted state: `$PI_PROJECTS_HOME/plugins/<name>/` (created). */
  stateDir: string;
  lib: PluginLib;
  provide(capabilities: PluginCapabilities): void;
  projects: {
    /** Available only on the running host. Resume never releases another caller's pause. */
    control?: ProjectPauseControl;
    load(id: string): Project;
    /** Every project, for host-wide work that must still honor a project's plugin switch. */
    list(): Project[];
    /** The project's state directory (`$PI_PROJECTS_HOME/<id>`), for per-project plugin files. */
    dir(id: string): string;
    /** Provider-owned top-level project records (kept verbatim by the host even when no plugin understands them). */
    record<T = unknown>(project: Project, key: string): T | undefined;
    /** Digest of the project's workspace grant; provider authorizations bind to it. */
    authorizationFingerprint(project: Project): string;
    trustedOwner(): string;
    /** The checkout roots the host owns for the project: its folder and the real workspaces under its worker worktree root (no `git worktree list`). */
    workspaceRoots(id: string): string[];
    /**
     * Runs host-wide work for one project through the project's plugin gate: refused when the project turned the plugin off, counted until it
     * settles (a disable waits for it), so deletions and other effects happen while the project still has the plugin on.
     */
    work<T>(id: string, work: () => Promise<T>): Promise<T>;
  };
  exec: {
    /** Runs a binary without throwing; the exit code is data. */
    run(file: string, args: string[], cwd?: string): Promise<CliResult>;
    /** Like run but throws on failure and returns trimmed stdout (read-only probes). */
    runSync(file: string, args: string[], cwd: string): string;
    /** Spawn with the host's sanitized environment (workspace allocation commands). */
    command(file: string, args: string[], cwd?: string): Promise<CliResult>;
  };
  /** Host-wide advisory leases shared with workers. The plugin's own holds use `plugin:<name>:<owner>` thread ids: project stops do not release them and worker cards do not list them. */
  leases: {
    acquire(resource: string, holder: { projectId: string; owner: string }, ttlMs: number): Promise<LeaseAnswer>;
    release(resource: string, holder: { projectId: string; owner: string }): boolean;
    held(match?: (holder: LeaseHolder) => boolean): Array<{ resource: string; projectId: string; threadId: string; until: string }>;
  };
  vcs: {
    /** Walks up from `dir` for a checkout root of any kind. */
    findRoot(dir: string): { kind: string; root: string } | null;
  };
  workspace: {
    WHOLE_REPOSITORY_PREFIX: string;
    repositoryFingerprint(repository: {
      repositoryId: string;
      provider: string;
      ownerCheckout: string;
      approvedRoot: string;
      fileOwnershipPrefix: string;
      sharedObjectStore?: string | null;
      subpath?: string;
    }): string;
  };
  prs: {
    /** Shared, TTL-cached, rate-limit-aware list reads: one fetch serves every project and browser. */
    createListCache<T>(options: ListCacheOptions<T>): ListCache<T>;
    /** Thrown by a list fetch when the provider asks to back off. */
    RateLimitedError: typeof RateLimitedError;
    clip(text: unknown, max: number): string;
  };
};

export class RateLimitedError extends Error {}
export type ListCacheOptions<T> = {
  label: string;
  /** Fetches one list (key identifies the scope); throws RateLimitedError when the provider asks to back off. `backoff()`/`blocked()` let a long fetch stop early. */
  fetch(key: string, input: { force: boolean; backoff(): void; blocked(): boolean }): Promise<T[]>;
};
export type ListCache<T> = {
  list(
    key: string,
    options?: { force?: boolean },
  ): Promise<{ items: T[]; fetchedAtMs: number | null; error: string | null; rateLimitedUntilMs: number | null }>;
};

export type PluginModule = {
  name: string;
  /** Shown with the plugin's status so the owner can tell which version a host runs; up to 40 characters without spaces. */
  version?: string;
  register(api: HostPluginApi): void | Promise<void>;
};
export type PluginStatus = {
  source: string;
  name: string | null;
  version: string | null;
  state: "loaded" | "failed";
  error?: string;
  provides: string[];
  loadedAtMs: number;
};
