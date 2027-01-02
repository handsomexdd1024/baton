import type { PluginTheme } from "@getpaseo/plugin";
import {
  formatAgentRef,
  isTerminalRunStatus,
  resolveEffectiveReviewPolicy,
  type ApprovalKind,
  type CaptainSkillsConfig,
  type HumanGate,
  type MemberState,
  type MergeQueueStatus,
  type ReviewPolicy,
  type ReviewVerdict,
  type RunMode,
  type RunState,
  type RunStatus,
  type SkillScope,
  type TaskIsolation,
  type TaskKind,
  type TaskStatus,
  type TeamRole,
  type TeamTopology,
  type TransportMode,
  type VerificationEvidence,
  type WorkspaceRoleSkills,
} from "./contracts.js";
import type { WorkspaceRoleSkillOverrides } from "./settings.js";

export type { HumanGate, WorkspaceRoleSkills, WorkspaceRoleSkillOverrides };

/**
 * M2 unified OrchestratorPanel view models, component Props contracts,
 * and deterministic next-action derivation.
 *
 * Shared between client surfaces and tests — must remain free of React,
 * React Native, DOM, Node, or server imports.
 */

export type OrchestratorTabId = "tasks" | "members" | "deliver" | "activity";

/** L1 delegation hides/disables Deliver tab; L2/L3 enable Deliver. */
export type SelectableEscalatorMode = "delegation" | "team" | "contract";

export type UiLocale = "en" | "zh";

export type OrchestratorPanelParams = Readonly<{
  tab?: OrchestratorTabId;
  taskId?: string;
  runId?: string;
}>;

export type NextActionKind =
  | "none"
  | "launch_captain"
  | "confirm_brief"
  | "approve_gate"
  | "resolve_stalled_or_fail"
  | "resolve_merge_conflict"
  | "ready_to_deliver"
  | "local_done"
  | "run_paused";

export type NextActionTone =
  | "neutral"
  | "accent"
  | "warning"
  | "danger"
  | "success";

export type NextActionCommand =
  | {
      readonly type: "start_captain";
      readonly teamId: string;
      readonly mode: SelectableEscalatorMode;
      readonly gate?: HumanGate;
      readonly enabledRoles?: ReadonlyArray<string>;
    }
  | { readonly type: "kickoff_run"; readonly runId: string }
  | { readonly type: "set_gate"; readonly runId: string; readonly gate: HumanGate }
  | { readonly type: "open_approval"; readonly approvalId: string }
  | { readonly type: "resume_run"; readonly runId: string }
  | { readonly type: "focus_tab"; readonly tab: OrchestratorTabId }
  | {
      readonly type: "deliver_branch";
      readonly runId: string;
      readonly targetBranch: string;
    };

export interface NextActionDescriptor {
  readonly kind: NextActionKind;
  readonly tone: NextActionTone;
  /** Key in `client/i18n.ts` (`banner.*`). Never a hardcoded display string. */
  readonly titleKey: string;
  readonly subtitleKey?: string;
  readonly messageVars?: Readonly<Record<string, string | number>>;
  readonly primaryCta?: {
    readonly labelKey: string;
    readonly testID: string;
    readonly targetTab?: OrchestratorTabId;
    readonly action: NextActionCommand;
  };
}

export interface LogicalTeamSummary {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly defaultMode: SelectableEscalatorMode;
  readonly defaultGate: HumanGate;
  readonly reviewPolicy?: ReviewPolicy;
  readonly stallAlertsEnabled?: boolean;
  readonly skillMaskEnabled?: boolean;
  readonly captainSkills?: CaptainSkillsConfig;
  readonly roleIds: ReadonlyArray<string>;
  /** Actual flat role definitions; no profile or tier projection. */
  readonly roles: ReadonlyArray<TeamRole>;
}

export type SkillScopeSummary = SkillScope;

export interface DiscoveredSkillSummary {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly scope: SkillScopeSummary;
  readonly files: string[];
}

export interface HostAgentProfileSummary {
  readonly id: string;
  readonly name: string;
  readonly provider: string;
  readonly model?: string;
  readonly thinkingOptionId?: string;
  readonly notes?: string;
}

export interface WorkspaceBindingDraft {
  readonly logicalTeamId: string;
  readonly defaultMode: SelectableEscalatorMode;
  /**
   * Optimistic concurrency revision from `orch.workspace-team.read` / `save`.
   * Matches the real server RPC contract (`string | null`, SHA-256 content hash).
   */
  readonly revision: string | null;
}

export interface PendingApprovalSummary {
  readonly id: string;
  readonly kind: ApprovalKind;
  readonly taskId?: string;
  readonly role?: string;
  readonly summary: string;
  readonly createdAt: number;
}

export interface RunBriefPreview {
  readonly title: string;
  readonly goal: string;
  readonly acceptance: ReadonlyArray<string>;
  readonly risks: ReadonlyArray<string>;
  readonly estimatedRoles?: ReadonlyArray<string>;
}

export interface StandbyCaptainInfo {
  readonly agentId: string;
  readonly teamName?: string;
  readonly mode?: SelectableEscalatorMode;
  readonly enabledRoles?: ReadonlyArray<string>;
  readonly title?: string | null;
  readonly status?: "initializing" | "idle" | "running" | "error";
}

export type RunFinalReviewStatus = "not_required" | "pending" | "passed";

export type FinalReviewBlockerReason =
  | "implementation_incomplete"
  | "final_review_required"
  | "final_review_quorum_incomplete"
  | "final_review_stale_or_not_passed"
  | "final_review_target_unavailable";

export interface CloseRunOptions {
  readonly reason?: string;
  readonly force?: boolean;
}

export interface CloseRunOutcome {
  readonly ok: boolean;
  readonly requiresForce?: boolean;
  readonly finalReviewReason?: FinalReviewBlockerReason;
  readonly message?: string;
  readonly warnings?: ReadonlyArray<string>;
}

export interface UpdateReviewPolicyOutcome {
  readonly ok: boolean;
  readonly finalGateReleased?: boolean;
  readonly addedAllowedRoles?: ReadonlyArray<string>;
  readonly message?: string;
}

/**
 * Pure snapshot-level final-review check shared by server run summaries and
 * client run snapshots. Git tree freshness is still verified on the server
 * when completing or delivering.
 */
export function deriveStaticFinalReviewStatus(
  run: Pick<RunState, "mode" | "tasks"> & {
    readonly reviewPolicy?: ReviewPolicy;
    readonly teamTopology?: Pick<TeamTopology, "roles">;
  },
): RunFinalReviewStatus {
  const scope =
    run.mode === "team"
      ? "run"
      : run.mode === "contract"
        ? "delivery"
        : null;
  if (!scope) return "not_required";
  const policy = resolveEffectiveReviewPolicy(
    run.reviewPolicy,
    run.teamTopology?.roles ?? [],
  );
  const gate = scope === "run" ? policy.l2.finalReview : policy.l3.finalReview;
  if (gate.quorum === 0) return "not_required";
  const allowedSet = new Set(gate.allowedRoles);
  const tasks = Object.values(run.tasks ?? {});
  const writeTasks = tasks.filter(
    (task) =>
      task.kind !== "review" &&
      task.kind !== "research" &&
      task.kind !== "architecture",
  );
  if (writeTasks.length === 0) return "not_required";
  const hasIncompleteWrite = writeTasks.some(
    (task) => task.status !== "done" && task.status !== "cancelled",
  );
  if (hasIncompleteWrite) return "pending";
  const finalReviews = tasks
    .filter(
      (task) =>
        task.kind === "review" &&
        (allowedSet.size === 0 || allowedSet.has(task.role)) &&
        (task.reviewScope === scope ||
          (task.reviewScope === undefined &&
            task.reviewedTaskId === undefined)),
    )
    .sort(
      (a, b) =>
        (a.createdAt ?? 0) - (b.createdAt ?? 0) || a.id.localeCompare(b.id),
    );
  const latest = finalReviews.at(-1);
  if (!latest) return "pending";
  const targetHead = latest.reviewTargetHead;
  const distinctPasses = new Set<string>();
  for (const candidate of finalReviews) {
    if (candidate.status !== "done" || !candidate.verdict) continue;
    if (targetHead && candidate.reviewTargetHead && candidate.reviewTargetHead !== targetHead) {
      continue;
    }
    if (candidate.verdict.verdict === "reject" || candidate.verdict.verdict === "needs_revision") {
      if (candidate.id === latest.id) return "pending";
      continue;
    }
    if (candidate.verdict.verdict === "pass") {
      const reviewerRole = candidate.verdict.reviewerRole ?? candidate.role;
      if (allowedSet.size > 0 && !allowedSet.has(reviewerRole)) {
        continue;
      }
      const reviewerKey = candidate.verdict.reviewerRef
        ? formatAgentRef(candidate.verdict.reviewerRef)
        : `${reviewerRole}:${candidate.id}`;
      distinctPasses.add(reviewerKey);
    }
  }
  return distinctPasses.size >= gate.quorum ? "passed" : "pending";
}

export interface RunSnapshotSummary {
  readonly runId: string;
  readonly teamName: string;
  readonly displayName?: string;
  readonly customDisplayName?: boolean;
  readonly mode: RunMode;
  /** Optional here so older tests and externally supplied snapshots remain renderable. */
  readonly modeLocked?: boolean;
  readonly enabledRoles?: ReadonlyArray<string>;
  readonly enabledRolesBounded?: boolean;
  readonly roleSkillMask?: Readonly<Record<string, ReadonlyArray<string>>>;
  readonly gate: HumanGate;
  readonly status: RunStatus;
  readonly repoRoot: string;
  readonly baseBranch: string;
  readonly integrationBranch: string;
  readonly memberCount: number;
  readonly activeMemberCount: number;
  readonly taskCount: number;
  readonly completedTaskCount: number;
  readonly stalledTaskCount: number;
  readonly waitingTaskCount?: number;
  readonly pendingApprovals: ReadonlyArray<PendingApprovalSummary>;
  readonly briefTitle?: string | null;
  readonly briefGoal?: string | null;
  readonly brief?: RunBriefPreview | null;
  readonly briefConfirmed: boolean;
  readonly captainAgentId: string;
  readonly captainWakePaused: boolean;
  readonly finalReviewStatus?: RunFinalReviewStatus;
  readonly reviewPolicy?: ReviewPolicy;
  readonly closeReason?: string;
  readonly closeWarnings?: ReadonlyArray<string>;
  readonly updatedAt: number;
  readonly teamTopology?: TeamTopology;
}

export interface ClosedRunDigest {
  readonly runId: string;
  readonly teamName: string;
  readonly displayName?: string;
  readonly mode: SelectableEscalatorMode;
  readonly gate: HumanGate;
  readonly completedTasks: number;
  readonly totalTasks: number;
  readonly updatedAt: number;
}

export type TaskCardGroup = "attention" | "active" | "waiting" | "queued" | "completed";

export interface TaskCardItem {
  readonly id: string;
  readonly title: string;
  readonly role: string;
  readonly kind: TaskKind;
  readonly isolation: TaskIsolation;
  readonly status: TaskStatus;
  readonly group: TaskCardGroup;
  readonly summary: string;
  readonly after: ReadonlyArray<string>;
  readonly verifyCommands: ReadonlyArray<string>;
  readonly verificationPassed: boolean | null;
  readonly verificationEvidence?: VerificationEvidence | null;
  readonly reviewVerdict?: ReviewVerdict | null;
  readonly stalled: boolean;
  readonly verdict?: "pass" | "needs_revision" | "reject" | null;
  readonly planStatus: "none" | "pending" | "approved" | "rejected";
  readonly planText?: string;
  readonly failureStreak: number;
  readonly repairRound: number;
  readonly maxRepairRounds: number;
  readonly updatedAt: number;
  readonly objective?: string;
  readonly reviewScope?: "task" | "run" | "delivery";
  readonly riskGate?: boolean;
  readonly model?: string | null;
  readonly thinking?: TeamRole["thinking"] | null;
}

export interface MergeQueueCardItem {
  readonly id: string;
  readonly taskId: string;
  readonly taskTitle: string;
  readonly attemptId: string;
  readonly branchName: string;
  readonly status: MergeQueueStatus;
  readonly conflictFiles: ReadonlyArray<string>;
  readonly error?: string;
  readonly updatedAt: number;
}

export type ActivityTimelineCategory = "event" | "comm" | "note" | "log";
export type ActivitySeverity = "debug" | "info" | "warn" | "error";

export interface ActivityTimelineItem {
  readonly id: string;
  readonly category: ActivityTimelineCategory;
  readonly severity: ActivitySeverity;
  readonly timestamp: number;
  readonly title: string;
  readonly body: string;
  readonly taskId?: string;
  readonly role?: string;
  readonly noteKey?: string;
  readonly eventType?: string;
  readonly details?: Readonly<Record<string, unknown>>;
}

export interface MemberTaskBrief {
  readonly id: string;
  readonly title: string;
  readonly status: TaskStatus;
  readonly kind: TaskKind;
  readonly stalled: boolean;
}

export interface MemberCardItem {
  readonly role: string;
  readonly roleInstructionsHeadline: string;
  readonly state: MemberState;
  readonly provider?: string;
  readonly model?: string;
  readonly reasoningEffort?: string;
  readonly hostId: string;
  readonly hostLabel: string;
  readonly hostOnline?: boolean;
  readonly transportMode: TransportMode;
  readonly agentId: string;
  readonly degradedCapabilities: ReadonlyArray<string>;
  readonly activeTasks: ReadonlyArray<MemberTaskBrief>;
  readonly pendingTasks: ReadonlyArray<MemberTaskBrief>;
  readonly completedTaskCount: number;
  readonly lastSeenAt: number;
  readonly hasOpenTasks: boolean;
  readonly isRetired: boolean;
}

export interface MemberGroups {
  readonly active: ReadonlyArray<MemberCardItem>;
  readonly retired: ReadonlyArray<MemberCardItem>;
}

export interface CaptainCardSummary {
  readonly agentId: string;
  readonly hostId: string;
  readonly hostLabel: string;
  readonly provider?: string;
  readonly model?: string;
  readonly wakePaused: boolean;
}

export interface DeliverErrorState {
  readonly code: string;
  readonly message: string;
  readonly hint?: string;
}

export interface OrchestratorActionError {
  readonly scope: "wizard" | "header" | "tasks" | "members" | "deliver" | "activity";
  readonly code: string;
  readonly message: string;
  readonly hint?: string;
  readonly nextSteps?: ReadonlyArray<string>;
}

export interface OrchestratorPanelViewModel {
  readonly loading: boolean;
  readonly compact: boolean;
  readonly locale: UiLocale;
  readonly workspaceId: string;
  readonly currentGitBranch: string;
  readonly workspaceDirty: boolean;

  readonly availableTeams: ReadonlyArray<LogicalTeamSummary>;
  readonly availableProfiles: ReadonlyArray<HostAgentProfileSummary>;
  readonly workspaceTeam: WorkspaceBindingDraft | null;
  readonly occConflictDetected: boolean;

  readonly activeRun: RunSnapshotSummary | null;
  readonly standbyCaptain?: StandbyCaptainInfo | null;
  readonly recentClosedRuns: ReadonlyArray<ClosedRunDigest>;
  readonly nextAction: NextActionDescriptor;

  readonly activeTab: OrchestratorTabId;
  readonly showDeliverTab?: boolean;
  readonly captainSummary?: CaptainCardSummary | null;
  readonly badges: {
    readonly tasksAttentionCount: number;
    readonly membersAttentionCount?: number;
    readonly deliverReadyCount: number;
    readonly unreadErrorCount: number;
  };
  readonly memberGroups?: MemberGroups;
  readonly taskGroups: {
    readonly attention: ReadonlyArray<TaskCardItem>;
    readonly active: ReadonlyArray<TaskCardItem>;
    readonly waiting?: ReadonlyArray<TaskCardItem>;
    readonly queued: ReadonlyArray<TaskCardItem>;
    readonly completed: ReadonlyArray<TaskCardItem>;
  };
  readonly deliverState: {
    readonly hiddenInL1: boolean;
    readonly integrationBranch: string | null;
    readonly targetBranch: string;
    readonly aheadCommits: number;
    readonly queueItems: ReadonlyArray<MergeQueueCardItem>;
    readonly lastDeliverError: DeliverErrorState | null;
  };
  readonly activityState: {
    readonly filter: "all" | "notes" | "errors";
    readonly items: ReadonlyArray<ActivityTimelineItem>;
  };
}

/** Input slice required by pure `deriveNextAction`. */
export type DeriveNextActionInput = Pick<
  OrchestratorPanelViewModel,
  "activeRun" | "availableTeams" | "workspaceTeam" | "taskGroups" | "deliverState"
> & {
  readonly showDeliverTab?: boolean;
  readonly changedFileCount?: number;
  readonly currentGitBranch?: string;
};

/** Header: CompactTeamHeader.tsx */
export interface CompactTeamHeaderProps {
  readonly theme: PluginTheme;
  readonly layout: { readonly compact: boolean };
  readonly activeRun: RunSnapshotSummary;
  readonly workspaceTeam: WorkspaceBindingDraft | null;
  readonly availableTeams: ReadonlyArray<LogicalTeamSummary>;
  readonly availableProfiles: ReadonlyArray<HostAgentProfileSummary>;
  readonly occConflictDetected: boolean;
  readonly saving?: boolean;
  readonly controlBusy?: boolean;
  readonly onReloadWorkspaceTeam: () => void | Promise<void>;
  readonly onOpenCaptain?: () => void;
  readonly onPauseRun?: (reason?: string) => void | Promise<void>;
  readonly onResumeRun?: (reason?: string) => void | Promise<void>;
  readonly onCloseRun?: (
    options?: string | CloseRunOptions,
  ) => void | CloseRunOutcome | Promise<void | CloseRunOutcome>;
  readonly onResumeCaptainWake?: (reason?: string) => void | Promise<void>;
  readonly onSetGate?: (gate: HumanGate, reason?: string) => void | Promise<void>;
  readonly onSetReviewPolicy?: (
    policy: ReviewPolicy,
    reason?: string,
  ) => Promise<UpdateReviewPolicyOutcome>;
  readonly onReassignTask?: (
    taskId: string,
    targetRole: string,
  ) => Promise<void>;
  readonly failedReviewTasks?: ReadonlyArray<{
    readonly id: string;
    readonly title: string;
    readonly role: string;
    readonly reviewScope?: "task" | "run" | "delivery";
  }>;
  readonly activeTaskCount?: number;
  readonly aheadCommits?: number;
}

/** Slice A: TasksView.tsx */
export interface TasksViewProps {
  readonly theme: PluginTheme;
  readonly compact: boolean;
  readonly locale: UiLocale;
  readonly runId: string;
  readonly mode: SelectableEscalatorMode;
  readonly groups: OrchestratorPanelViewModel["taskGroups"];
  readonly recentClosedRuns: ReadonlyArray<ClosedRunDigest>;
  readonly pendingApprovals?: ReadonlyArray<PendingApprovalSummary>;
  readonly pendingTaskId?: string | null;
  readonly focusedRole?: string | null;
  readonly focusedTaskId?: string | null;
  readonly actionError?: OrchestratorActionError | null;
  readonly onDismissActionError?: () => void;
  readonly onOpenClosedRun?: (runId: string) => void;
  readonly onFocusMember?: (role: string) => void;
  readonly onClearFocusedRole?: () => void;
  readonly onClearFocusedTask?: () => void;
  readonly onApproveTaskPlan: (
    taskId: string,
    approved: boolean,
    feedback?: string,
  ) => Promise<void>;
  readonly onResolveApproval?: (
    approvalId: string,
    approved: boolean,
    feedback?: string,
  ) => Promise<void>;
  readonly onRetryTask: (taskId: string) => Promise<void>;
  readonly roleOptions?: ReadonlyArray<Pick<TeamRole, "id">>;
  readonly onReassignTask?: (
    taskId: string,
    targetRole: string,
  ) => Promise<void>;
  readonly onCancelTask: (taskId: string) => Promise<void>;
  readonly onInspectActivityForTask: (taskId: string) => void;
}

/** Slice M: MembersView.tsx */
export interface MembersViewProps {
  readonly theme: PluginTheme;
  readonly compact: boolean;
  readonly locale: UiLocale;
  readonly runId: string;
  readonly captain?: CaptainCardSummary | null;
  readonly groups: MemberGroups;
  readonly focusedRole?: string | null;
  readonly pendingRole?: string | null;
  readonly actionError?: OrchestratorActionError | null;
  readonly onDismissActionError?: () => void;
  readonly onClearFocusedRole?: () => void;
  readonly onOpenSession?: (agentId: string, hostId: string) => void;
  readonly onJumpToTask?: (taskId: string) => void;
  readonly onFilterTasksByRole?: (role: string) => void;
  readonly onResumeCaptainWake?: () => void | Promise<void>;
}

/** Slice B: DeliverView.tsx */
export interface DeliverViewProps {
  readonly theme: PluginTheme;
  readonly compact: boolean;
  readonly locale: UiLocale;
  readonly runId: string;
  readonly runStatus?: RunStatus;
  readonly workspaceDirty: boolean;
  readonly state: OrchestratorPanelViewModel["deliverState"];
  readonly pendingItemId?: string | null;
  readonly delivering?: boolean;
  readonly onRetryMergeItem: (itemId: string) => Promise<void>;
  readonly onResolveConflictWithIntegrator: (itemId: string) => Promise<void>;
  readonly onDeliverToTargetBranch: (targetBranch: string) => Promise<void>;
}

/** Slice C: ActivityView.tsx & InboxCard.tsx */
export interface ActivityViewProps {
  readonly theme: PluginTheme;
  readonly compact: boolean;
  readonly locale: UiLocale;
  readonly runId: string | null;
  readonly focusedTaskId: string | null;
  readonly filter: "all" | "notes" | "errors";
  readonly items: ReadonlyArray<ActivityTimelineItem>;
  readonly onChangeFilter: (next: "all" | "notes" | "errors") => void;
  readonly onClearTaskFocus: () => void;
  readonly onReadNote?: (key: string) => Promise<string | null>;
}

export interface ParsedInboxEntry {
  readonly seq: number | null;
  readonly kind: string;
  readonly role: string | null;
  readonly taskId: string | null;
  readonly leaseEpoch: number | null;
  readonly refs: ReadonlyArray<string>;
  readonly text: string;
}

export interface InboxBatchSummary {
  readonly itemCount: number;
  readonly singleSourceRole: string | null;
  readonly singleSourceHeadline: string | null;
  readonly countsByCategory: Readonly<{
    readonly done: number;
    readonly blocked: number;
    readonly question: number;
    readonly system: number;
  }>;
  readonly rawEntries: ReadonlyArray<ParsedInboxEntry>;
}

/** Narrow a protocol `RunMode` to the 3 selectable escalator modes. */
export function toSelectableEscalatorMode(mode: RunMode): SelectableEscalatorMode {
  if (mode === "delegation" || mode === "team" || mode === "contract") {
    return mode;
  }
  return "contract";
}

function isMergeFailureItem(item: MergeQueueCardItem): boolean {
  return (
    item.status === "conflict" ||
    item.status === "failed" ||
    item.status === "smoke_failed"
  );
}

function isStalledOrFailedTask(task: TaskCardItem): boolean {
  if (
    task.status === "done" ||
    task.status === "cancelled" ||
    task.status === "waiting_dependency"
  ) {
    return false;
  }
  return (
    task.stalled ||
    task.status === "failed" ||
    task.status === "escalated" ||
    task.verificationPassed === false
  );
}

function collectAllTasks(
  groups: OrchestratorPanelViewModel["taskGroups"],
): TaskCardItem[] {
  return [
    ...groups.attention,
    ...groups.active,
    ...(groups.waiting ?? []),
    ...groups.queued,
    ...groups.completed,
  ];
}

/**
 * Deterministic top-of-panel NextAction derivation following the strict
 * 8-level priority order in `docs/m2_orchestratorpanel.md` §3.1:
 *
 * 1. No active Run -> `launch_captain`
 * 2. Run status === "paused" -> `run_paused`
 * 3. Pending approvals exist -> `approve_gate`
 * 4. Brief awaiting confirmation (`gate === "brief-confirm"` and unconfirmed) -> `confirm_brief`
 * 5. MergeQueue contains `conflict` / `failed` / `smoke_failed` -> `resolve_merge_conflict`
 * 6. Tasks contain `stalled` / `escalated` / `failed` / verification failure -> `resolve_stalled_or_fail`
 * 7. All tasks done/cancelled (with >=1 task) & integration branch ahead of target -> `ready_to_deliver`
 * 8. Otherwise -> `none`
 */
export function deriveNextAction(
  vm: DeriveNextActionInput,
): NextActionDescriptor {
  const { activeRun, workspaceTeam, availableTeams, taskGroups, deliverState } = vm;

  // Priority 1: No active Run
  if (!activeRun) {
    const teamId = workspaceTeam?.logicalTeamId ?? availableTeams[0]?.id ?? "";
    const mode: SelectableEscalatorMode =
      workspaceTeam?.defaultMode ?? availableTeams[0]?.defaultMode ?? "contract";
    return {
      kind: "launch_captain",
      tone: "accent",
      titleKey: "banner.launchTitle",
      subtitleKey: "banner.launchSubtitle",
      primaryCta: {
        labelKey: "banner.launchCta",
        testID: "orch-next-action-primary-cta",
        action: { type: "start_captain", teamId, mode },
      },
    };
  }

  // Terminal closed/aborted runs never expose mutating CTAs.
  if (isTerminalRunStatus(activeRun.status)) {
    return {
      kind: "none",
      tone: "neutral",
      titleKey: "banner.closedTitle",
      subtitleKey: "banner.closedSubtitle",
      messageVars: {
        done: activeRun.completedTaskCount,
        total: activeRun.taskCount,
      },
    };
  }

  // Priority 2: Run paused
  if (activeRun.status === "paused") {
    return {
      kind: "run_paused",
      tone: "warning",
      titleKey: "banner.pausedTitle",
      subtitleKey: "banner.pausedSubtitle",
      primaryCta: {
        labelKey: "banner.resumeCta",
        testID: "orch-next-action-primary-cta",
        action: { type: "resume_run", runId: activeRun.runId },
      },
    };
  }

  // Priority 3: Pending approvals
  if (activeRun.pendingApprovals.length > 0) {
    const first = activeRun.pendingApprovals[0]!;
    return {
      kind: "approve_gate",
      tone: "warning",
      titleKey: "banner.approveTitle",
      subtitleKey: "banner.approveSubtitle",
      messageVars: { count: activeRun.pendingApprovals.length },
      primaryCta: {
        labelKey: "banner.approveCta",
        testID: "orch-next-action-primary-cta",
        targetTab: "tasks",
        action: { type: "open_approval", approvalId: first.id },
      },
    };
  }

  // Priority 4: Brief submitted and awaiting confirmation
  const awaitingBriefConfirm =
    activeRun.gate === "brief-confirm" &&
    activeRun.status === "awaiting_brief" &&
    !activeRun.briefConfirmed;
  if (awaitingBriefConfirm) {
    return {
      kind: "confirm_brief",
      tone: "accent",
      titleKey: "banner.confirmBriefTitle",
      subtitleKey: "banner.confirmBriefSubtitle",
      primaryCta: {
        labelKey: "banner.confirmBriefCta",
        testID: "orch-next-action-primary-cta",
        action: { type: "kickoff_run", runId: activeRun.runId },
      },
    };
  }

  // Priority 5: MergeQueue conflict / failed / smoke_failed
  const failedMergeItems = deliverState.queueItems.filter(isMergeFailureItem);
  if (failedMergeItems.length > 0) {
    return {
      kind: "resolve_merge_conflict",
      tone: "danger",
      titleKey: "banner.mergeConflictTitle",
      subtitleKey: "banner.mergeConflictSubtitle",
      messageVars: { count: failedMergeItems.length },
      primaryCta: {
        labelKey: "banner.mergeConflictCta",
        testID: "orch-next-action-primary-cta",
        targetTab: "deliver",
        action: { type: "focus_tab", tab: "deliver" },
      },
    };
  }

  // Priority 6: Stalled / escalated / failed tasks
  const allTasks = collectAllTasks(taskGroups);
  const problemTasks = allTasks.filter(isStalledOrFailedTask);
  if (problemTasks.length > 0) {
    return {
      kind: "resolve_stalled_or_fail",
      tone: "danger",
      titleKey: "banner.stalledTitle",
      subtitleKey: "banner.stalledSubtitle",
      messageVars: { count: problemTasks.length },
      primaryCta: {
        labelKey: "banner.stalledCta",
        testID: "orch-next-action-primary-cta",
        targetTab: "tasks",
        action: { type: "focus_tab", tab: "tasks" },
      },
    };
  }

  // Priority 7: All tasks done/cancelled, run is active, no queued/merging items
  const allTasksDone =
    allTasks.length > 0 &&
    allTasks.every((t) => t.status === "done" || t.status === "cancelled");
  const hasInFlightMergeItems = deliverState.queueItems.some(
    (item) => item.status === "queued" || item.status === "merging",
  );
  const deliverVisible =
    typeof vm.showDeliverTab === "boolean"
      ? vm.showDeliverTab
      : !deliverState.hiddenInL1;
  if (
    activeRun.status === "active" &&
    deliverVisible &&
    !deliverState.hiddenInL1 &&
    allTasksDone &&
    !hasInFlightMergeItems &&
    deliverState.aheadCommits > 0
  ) {
    return {
      kind: "ready_to_deliver",
      tone: "success",
      titleKey: "banner.deliverTitle",
      subtitleKey: "banner.deliverSubtitle",
      messageVars: {
        branch: deliverState.targetBranch,
        commits: deliverState.aheadCommits,
      },
      primaryCta: {
        labelKey: "banner.deliverCta",
        testID: "orch-next-action-primary-cta",
        targetTab: "deliver",
        action: {
          type: "deliver_branch",
          runId: activeRun.runId,
          targetBranch: deliverState.targetBranch,
        },
      },
    };
  }

  // Priority 7b (Carbon W3-F8): L1/L2 in-place completion summary when Deliver tab is hidden
  if (activeRun.status === "active" && !deliverVisible && allTasksDone) {
    const doneCount = allTasks.filter((t) => t.status === "done").length;
    const files = vm.changedFileCount ?? 0;
    const branch = vm.currentGitBranch || deliverState.targetBranch;
    return {
      kind: "local_done",
      tone: "success",
      titleKey: "banner.localDoneTitle",
      subtitleKey: "banner.localDoneSubtitle",
      messageVars: {
        done: doneCount,
        files,
        branch,
      },
    };
  }

  // Priority 8: Normal execution
  return {
    kind: "none",
    tone: "neutral",
    titleKey: "banner.runningTitle",
    subtitleKey: "banner.runningSubtitle",
    messageVars: {
      done: activeRun.completedTaskCount,
      total: activeRun.taskCount,
    },
  };
}

/** Determine whether a saved-team / RPC error represents an OCC revision conflict. */
export function isOccConflictError(error: unknown): boolean {
  if (!error || typeof error !== "object") {
    return String(error).toLowerCase().includes("revision conflict");
  }
  const rec = error as { code?: unknown; message?: unknown };
  const code = typeof rec.code === "string" ? rec.code : "";
  const message = typeof rec.message === "string" ? rec.message : String(error);
  return (
    code === "ERR_CONFLICT" ||
    message.includes("ERR_CONFLICT") ||
    message.toLowerCase().includes("revision conflict")
  );
}
