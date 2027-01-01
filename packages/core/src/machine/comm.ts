import {
  CAPTAIN_DEDUP_WINDOW_SIZE,
  CAPTAIN_INBOX_OVERFLOW_HINT,
  CAPTAIN_OUTBOX_EARLY_FLUSH_WATERMARK,
  CAPTAIN_OUTBOX_MAX_BATCH_SIZE,
  CAPTAIN_OUTBOX_MAX_BUFFER_CAPACITY,
  CAPTAIN_OUTBOX_MAX_TEXT_CHARS,
  MEMBER_PENDING_DELIVERY_TTL_MS,
  SHARED_NOTE_MAX_BYTES,
  SharedNoteKeySchema,
  err,
  isTerminalRunStatus,
  ok,
  type CaptainOutboxItem,
  type CaptainOutboxSource,
  type CommDeliveryStatus,
  type CommDirection,
  type CommKind,
  type CommLogEntry,
  type KernelResult,
  type MemberPendingDelivery,
  type MergeQueueEntry,
  type OrchEvent,
  type RunState,
  type SharedNoteMeta,
  type TaskContract,
} from "@baton/protocol";

export interface CaptainOutboxPolicy {
  piggybackMaxSize?: number;
  piggybackMemberRatio?: number;
  piggybackCap?: number;
  maxBatchSizeFloor?: number;
  maxBatchSizeRatio?: number;
  maxBatchSizeCap?: number;
  maxBufferCapacityFloor?: number;
  maxBufferCapacityRatio?: number;
  maxBufferCapacityCap?: number;
}

export interface NewCommLogInput {
  direction: CommDirection;
  fromRole: string;
  toRole: string;
  kind: CommKind;
  text: string;
  taskId?: string | null;
  attemptId?: string | null;
  leaseEpoch?: number;
  refs?: readonly string[];
  outboxId?: string | null;
  deliveryStatus?: CommDeliveryStatus;
  deliveredAt?: number | null;
}

export interface EnqueueCaptainOutboxInput {
  id?: string;
  dedupKey?: string;
  source: CaptainOutboxSource;
  kind: string;
  fromRole: string;
  taskId?: string | null;
  attemptId?: string | null;
  leaseEpoch?: number;
  refs?: readonly string[];
  text: string;
  wakeRequired: boolean;
}

export type EnqueueCaptainOutboxResult =
  | {
      enqueued: false;
      reason: "run_closed" | "dedup";
      state: RunState;
    }
  | {
      enqueued: true;
      state: RunState;
      item: CaptainOutboxItem;
      shouldScheduleFlush: boolean;
      bufferFull: boolean;
      droppedItems: CaptainOutboxItem[];
    };

export interface EnqueueMemberPendingDeliveryInput {
  id?: string;
  commSeq?: number;
  from: string;
  text: string;
  refs?: readonly string[];
  taskId?: string | null;
  attemptId?: string | null;
  leaseEpoch?: number;
  ttlMs?: number;
}

export interface RecordSharedNoteMetaInput {
  key: string;
  title: string;
  authorRole: string;
  bytes: number;
  expectedRevision?: number;
  maxBytes?: number;
}

const TERMINAL_TASK_STATUSES: ReadonlySet<TaskContract["status"]> = new Set([
  "done",
  "cancelled",
  "failed",
]);

const PROTECTED_OUTBOX_KINDS: ReadonlySet<string> = new Set([
  "task_done",
  "task_completed",
  "review_verdict",
  "member_verdict",
  "plan_submitted",
  "risk_action",
  "merge_conflict",
  "merge_succeeded",
  "stalled",
  "l2_stalled",
  "l2_stalled_triage",
  "blocker",
  "question",
  "conflict",
]);

const STALE_PAUSE_NOTICE_KINDS: ReadonlySet<string> = new Set([
  "cold_boot_paused",
  "run_paused",
]);

function isProtectedOutboxItem(item: CaptainOutboxItem): boolean {
  return item.wakeRequired || PROTECTED_OUTBOX_KINDS.has(item.kind);
}

function sameSourceFoldKey(item: CaptainOutboxItem): string {
  return JSON.stringify([item.taskId, item.fromRole, item.kind]);
}

function countActiveMembers(state: RunState): number {
  let count = 0;
  for (const member of Object.values(state.members)) {
    if (member.state !== "retired") count += 1;
  }
  return count;
}

function computeCappedQuota(
  activeMemberCount: number,
  floor: number,
  ratio: number,
  max: number,
): number {
  const n = Math.max(0, activeMemberCount);
  return Math.max(1, Math.min(max, Math.max(floor, Math.ceil(ratio * n))));
}

export function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= 1) return text.slice(0, Math.max(0, maxChars));
  return `${text.slice(0, maxChars - 1)}…`;
}

export function escapeXmlAttr(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

export function escapeXmlText(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function allocateOutboxId(
  existing: readonly CaptainOutboxItem[],
  seq: number,
  now: number,
  preferred?: string,
): string {
  const used = new Set(existing.map((item) => item.id));
  const base = preferred && preferred.trim().length > 0 ? preferred.trim() : `obx-${seq}-${now}`;
  let id = base;
  let suffix = 2;
  while (used.has(id)) {
    id = `${base}-${suffix}`;
    suffix += 1;
  }
  return id;
}

function allocateDeliveryId(
  existing: readonly MemberPendingDelivery[],
  targetRole: string,
  now: number,
  preferred?: string,
): string {
  const used = new Set(existing.map((item) => item.id));
  const base =
    preferred && preferred.trim().length > 0
      ? preferred.trim()
      : `dlv-${targetRole}-${now}`;
  let id = base;
  let suffix = 2;
  while (used.has(id)) {
    id = `${base}-${suffix}`;
    suffix += 1;
  }
  return id;
}

function isLiveLeaseStatus(
  status: RunState["leases"][string]["status"],
): boolean {
  return status === "active" || status === "waiting_dependency";
}

function currentLeaseEpoch(
  state: RunState,
  member: RunState["members"][string],
): number {
  if (member.activeAttemptId === null) return 0;
  const lease = state.leases[member.activeAttemptId];
  if (lease && isLiveLeaseStatus(lease.status)) return lease.leaseEpoch;
  return 0;
}

/**
 * Three-tier capped dynamic max batch size scaled by active (non-retired) member count:
 * `min(M_max, max(C, ceil(k * N)))` with defaults `C=6, k=1.5, M_max=20`.
 */
export function computeCaptainMaxBatchSize(
  state: RunState,
  policy?: Partial<CaptainOutboxPolicy>,
): number {
  const floor = policy?.maxBatchSizeFloor ?? CAPTAIN_OUTBOX_MAX_BATCH_SIZE.floor;
  const ratio = policy?.maxBatchSizeRatio ?? CAPTAIN_OUTBOX_MAX_BATCH_SIZE.ratio;
  const cap = policy?.maxBatchSizeCap ?? Math.max(CAPTAIN_OUTBOX_MAX_BATCH_SIZE.max, floor);
  return computeCappedQuota(countActiveMembers(state), floor, ratio, cap);
}

/**
 * Three-tier capped dynamic early-flush watermark (piggyback buffer limit) scaled by
 * active (non-retired) member count: `min(M_max, max(C, ceil(k * N)))` with defaults
 * `C=4, k=0.75, M_max=12`.
 */
export function computePiggybackBufferLimit(
  state: RunState,
  policy?: Partial<CaptainOutboxPolicy>,
): number {
  const floor = policy?.piggybackMaxSize ?? CAPTAIN_OUTBOX_EARLY_FLUSH_WATERMARK.floor;
  const ratio = policy?.piggybackMemberRatio ?? CAPTAIN_OUTBOX_EARLY_FLUSH_WATERMARK.ratio;
  const cap = policy?.piggybackCap ?? Math.max(CAPTAIN_OUTBOX_EARLY_FLUSH_WATERMARK.max, floor);
  return computeCappedQuota(countActiveMembers(state), floor, ratio, cap);
}

/**
 * Three-tier capped dynamic outbox buffer capacity scaled by active (non-retired)
 * member count: `min(M_max, max(C, ceil(k * N)))` with defaults `C=24, k=4.0, M_max=120`.
 */
export function computeCaptainOutboxCapacity(
  state: RunState,
  policy?: Partial<CaptainOutboxPolicy>,
): number {
  const floor = policy?.maxBufferCapacityFloor ?? CAPTAIN_OUTBOX_MAX_BUFFER_CAPACITY.floor;
  const ratio = policy?.maxBufferCapacityRatio ?? CAPTAIN_OUTBOX_MAX_BUFFER_CAPACITY.ratio;
  const cap = policy?.maxBufferCapacityCap ?? Math.max(CAPTAIN_OUTBOX_MAX_BUFFER_CAPACITY.max, floor);
  return computeCappedQuota(countActiveMembers(state), floor, ratio, cap);
}

/**
 * Guard helper: returns true when the run is waiting for a human action
 * (awaiting brief, unconfirmed RunBrief, or any pending approval).
 */
export function hasWaitingHumanCondition(state: RunState): boolean {
  if (state.status === "awaiting_brief") return true;
  if (
    Object.values(state.approvals).some(
      (approval) => approval.status === "pending",
    )
  ) {
    return true;
  }
  if (state.brief !== null && state.brief.confirmedAt === undefined) {
    return true;
  }
  if (
    state.gate === "brief-confirm" &&
    (state.mode === "team" || state.mode === "contract") &&
    state.brief === null
  ) {
    return true;
  }
  return false;
}

/**
 * Guardrail 1 for slow-tier Prefix Cache keepalive:
 * keepalive runs only when `run.status === "active"`, wake is not paused,
 * there is no waiting_human condition, and at least 1 lease is active.
 */
export function isCaptainKeepaliveEligible(state: RunState): boolean {
  if (state.status !== "active") return false;
  if (state.captainWakePaused) return false;
  if (hasWaitingHumanCondition(state)) return false;
  return Object.values(state.leases).some((lease) => {
    if (lease.status !== "active") return false;
    const task = state.tasks[lease.taskId];
    return task?.status === "doing" && task.activeAttemptId === lease.attemptId;
  });
}

export type MergeDependencyStatus = "merged" | "pending" | "unresolvable";

const PENDING_DEPENDENCY_TASK_STATUSES: ReadonlySet<TaskContract["status"]> = new Set([
  "pending",
  "waiting_dependency",
  "todo",
  "doing",
]);

/**
 * Resolve whether a `mergeAfter` dependency has been integrated, is still in
 * flight, or can never be satisfied. Follows the repair lineage of the
 * dependency task so a merged repair derivative satisfies a dependency that
 * names the original task.
 */
export function resolveMergeDependencyStatus(
  state: RunState,
  dependencyId: string,
): MergeDependencyStatus {
  const dependencyTask = state.tasks[dependencyId];
  if (!dependencyTask) return "unresolvable";
  const lineageRoot = dependencyTask.rootTaskId ?? dependencyTask.id;
  const descendants = Object.values(state.tasks).filter(
    (task) =>
      task.id !== dependencyId &&
      task.kind !== "review" &&
      task.status !== "cancelled" &&
      task.rootTaskId === lineageRoot,
  );

  let effectiveDep: TaskContract = dependencyTask;
  if (descendants.length > 0) {
    effectiveDep = [...descendants].sort((a, b) => {
      if (b.repairRound !== a.repairRound) return b.repairRound - a.repairRound;
      return b.id.localeCompare(a.id);
    })[0]!;
  }

  const lineageTasks = [dependencyTask, ...descendants];
  if (
    lineageTasks.some(
      (task) =>
        task.kind !== "review" &&
        task.status !== "cancelled" &&
        PENDING_DEPENDENCY_TASK_STATUSES.has(task.status),
    )
  ) {
    return "pending";
  }

  const evidenceAttemptId = effectiveDep.evidence?.attemptId;
  if (
    effectiveDep.status === "done" &&
    evidenceAttemptId !== undefined &&
    state.mergeQueue.some(
      (entry) =>
        entry.taskId === effectiveDep.id &&
        entry.attemptId === evidenceAttemptId &&
        entry.status === "merged",
    )
  ) {
    return "merged";
  }

  const hasUnfinishedReview = Object.values(state.tasks).some(
    (task) =>
      task.kind === "review" &&
      task.reviewedTaskId === effectiveDep.id &&
      !TERMINAL_TASK_STATUSES.has(task.status),
  );
  if (hasUnfinishedReview) return "pending";

  const hasPendingMerge = state.mergeQueue.some(
    (entry) =>
      entry.taskId === effectiveDep.id &&
      (entry.status === "queued" || entry.status === "merging"),
  );
  if (hasPendingMerge) return "pending";

  return "unresolvable";
}

export function isMergeQueueEntryReady(
  state: RunState,
  entry: MergeQueueEntry,
): boolean {
  if (entry.status !== "queued") return false;
  const task = state.tasks[entry.taskId];
  const mergeAfter = entry.mergeAfter ?? task?.mergeAfter ?? [];
  return mergeAfter.every(
    (depId) => resolveMergeDependencyStatus(state, depId) === "merged",
  );
}

export function hasRunnableOrInFlightMerge(state: RunState): boolean {
  return state.mergeQueue.some(
    (entry) => entry.status === "merging" || isMergeQueueEntryReady(state, entry),
  );
}

/**
 * Smart noise-reduction policy for task completions:
 * wake the captain immediately when:
 * 1) run mode is `delegation` or `none`;
 * 2) the completed task kind is `research` or `architecture`;
 * 3) no other task in the DAG remains in `todo` or `doing` (DAG quiescent / terminal)
 *    AND no entry in `state.mergeQueue` is `queued` or `merging`.
 * Otherwise, buffer the completion notice for piggybacking so a task that
 * immediately enqueues an auto-merge does not trigger a separate wake turn.
 */
export function shouldTaskCompletionWakeCaptain(
  state: RunState,
  completedTask: TaskContract,
): boolean {
  if (state.mode === "delegation" || state.mode === "none") return true;
  if (completedTask.kind === "research" || completedTask.kind === "architecture") {
    return true;
  }
  const hasOtherActiveTask = Object.values(state.tasks).some(
    (task) =>
      task.id !== completedTask.id &&
      (task.status === "todo" || task.status === "doing"),
  );
  if (hasOtherActiveTask) return false;
  return !hasRunnableOrInFlightMerge(state);
}

/**
 * Smart noise-reduction policy for merge completions:
 * wake the captain immediately when:
 * 1) run mode is `delegation` or `none`;
 * 2) any entry in `state.mergeQueue` is in a blocking status (`conflict`, `smoke_failed`, or `failed`);
 * 3) no other task in the DAG remains in `todo` or `doing` (excluding `mergedTaskId`)
 *    AND no entry in `state.mergeQueue` is `queued` or `merging`.
 * Otherwise, buffer the `merge_succeeded` notice for piggybacking so parallel
 * pipelines do not wake the captain after every individual merge.
 */
export function shouldMergeSuccessWakeCaptain(
  state: RunState,
  mergedTaskId: string,
): boolean {
  if (state.mode === "delegation" || state.mode === "none") return true;
  const hasBlockingMerge = state.mergeQueue.some(
    (entry) =>
      entry.status === "conflict" ||
      entry.status === "smoke_failed" ||
      entry.status === "failed",
  );
  if (hasBlockingMerge) return true;
  const hasOtherActiveTask = Object.values(state.tasks).some(
    (task) =>
      task.id !== mergedTaskId &&
      (task.status === "todo" || task.status === "doing"),
  );
  if (hasOtherActiveTask) return false;
  return !hasRunnableOrInFlightMerge(state);
}

export function recordCommLog(
  state: RunState,
  input: NewCommLogInput,
  now: number,
): { state: RunState; entry: CommLogEntry; events: OrchEvent[] } {
  const commSeq = state.commSeq + 1;
  const eventSeq = state.eventSeq + 1;
  const taskId = input.taskId ?? null;

  const entry: CommLogEntry = {
    seq: commSeq,
    runId: state.runId,
    at: now,
    direction: input.direction,
    fromRole: input.fromRole,
    toRole: input.toRole,
    kind: input.kind,
    text: input.text,
    taskId,
    attemptId: input.attemptId ?? null,
    leaseEpoch: input.leaseEpoch ?? 0,
    refs: input.refs ? [...input.refs] : [],
    outboxId: input.outboxId ?? null,
    deliveryStatus: input.deliveryStatus ?? "logged",
    deliveredAt: input.deliveredAt ?? null,
  };

  const event: OrchEvent = {
    seq: eventSeq,
    runId: state.runId,
    at: now,
    type: "comm.logged",
    commSeq,
    direction: entry.direction,
    fromRole: entry.fromRole,
    toRole: entry.toRole,
    kind: entry.kind,
    taskId: entry.taskId,
  };

  const nextState: RunState = {
    ...state,
    commSeq,
    eventSeq,
    updatedAt: now,
  };

  return { state: nextState, entry, events: [event] };
}

export function enqueueCaptainOutbox(
  state: RunState,
  input: EnqueueCaptainOutboxInput,
  now: number,
  policy?: Partial<CaptainOutboxPolicy>,
): EnqueueCaptainOutboxResult {
  if (isTerminalRunStatus(state.status)) {
    return { enqueued: false, reason: "run_closed", state };
  }

  if (
    input.dedupKey !== undefined &&
    input.dedupKey.length > 0 &&
    state.captainDedupKeys.includes(input.dedupKey)
  ) {
    return { enqueued: false, reason: "dedup", state };
  }

  let maxExistingSeq = 0;
  for (const existing of state.captainOutbox) {
    if (existing.seq > maxExistingSeq) maxExistingSeq = existing.seq;
  }
  const seq = Math.max(state.commSeq, maxExistingSeq) + 1;
  const id = allocateOutboxId(state.captainOutbox, seq, now, input.id);

  const item: CaptainOutboxItem = {
    id,
    seq,
    createdAt: now,
    ...(input.dedupKey !== undefined && input.dedupKey.length > 0
      ? { dedupKey: input.dedupKey }
      : {}),
    source: input.source,
    kind: input.kind,
    fromRole: input.fromRole,
    taskId: input.taskId ?? null,
    attemptId: input.attemptId ?? null,
    leaseEpoch: input.leaseEpoch ?? 0,
    refs: input.refs ? [...input.refs] : [],
    text: truncateText(input.text, CAPTAIN_OUTBOX_MAX_TEXT_CHARS),
    wakeRequired: input.wakeRequired,
    status: "pending",
    batchId: null,
    dropReason: null,
    retryCount: 0,
    deliveredAt: null,
  };

  const nextOutbox = [...state.captainOutbox, item];
  const appendedIndex = nextOutbox.length - 1;
  const maxCapacity = computeCaptainOutboxCapacity(state, policy);
  const droppedItems: CaptainOutboxItem[] = [];

  let pendingCount = 0;
  for (const entry of nextOutbox) {
    if (entry.status === "pending") pendingCount += 1;
  }

  if (pendingCount > maxCapacity) {
    // Step 1: fold duplicate non-blocking, unprotected updates sharing (taskId, fromRole, kind),
    // keeping only the newest item per source key and marking older ones dropped / folded_same_source.
    const latestIndexByKey = new Map<string, number>();
    for (let i = 0; i < nextOutbox.length; i += 1) {
      const entry = nextOutbox[i]!;
      if (entry.status !== "pending" || isProtectedOutboxItem(entry)) continue;
      const key = sameSourceFoldKey(entry);
      const prevIdx = latestIndexByKey.get(key);
      if (prevIdx === undefined) {
        latestIndexByKey.set(key, i);
        continue;
      }
      const prev = nextOutbox[prevIdx]!;
      const keepCurrent = entry.seq >= prev.seq;
      const droppedIdx = keepCurrent ? prevIdx : i;
      const droppedEntry: CaptainOutboxItem = {
        ...nextOutbox[droppedIdx]!,
        status: "dropped",
        dropReason: "folded_same_source",
      };
      nextOutbox[droppedIdx] = droppedEntry;
      droppedItems.push(droppedEntry);
      pendingCount -= 1;
      if (keepCurrent) {
        latestIndexByKey.set(key, i);
      }
    }

    // Step 2: if still above capacity, evict the oldest unprotected low-priority items.
    // Protected state transitions and blocking events are NEVER dropped.
    if (pendingCount > maxCapacity) {
      const evictCandidates: number[] = [];
      for (let i = 0; i < nextOutbox.length; i += 1) {
        const entry = nextOutbox[i]!;
        if (entry.status === "pending" && !isProtectedOutboxItem(entry)) {
          evictCandidates.push(i);
        }
      }
      evictCandidates.sort((a, b) => {
        const seqDiff = nextOutbox[a]!.seq - nextOutbox[b]!.seq;
        return seqDiff !== 0 ? seqDiff : a - b;
      });
      for (const idx of evictCandidates) {
        if (pendingCount <= maxCapacity) break;
        const droppedEntry: CaptainOutboxItem = {
          ...nextOutbox[idx]!,
          status: "dropped",
          dropReason: "overflow_evicted",
        };
        nextOutbox[idx] = droppedEntry;
        droppedItems.push(droppedEntry);
        pendingCount -= 1;
      }
    }
  }

  const finalItem = nextOutbox[appendedIndex]!;

  // Cap retained dropped tombstones at maxCapacity (keep newest by seq) so captainOutbox
  // never grows unboundedly under captainWakePaused or long Captain turns without tool calls.
  let droppedTombstoneCount = 0;
  for (const entry of nextOutbox) {
    if (entry.status === "dropped") droppedTombstoneCount += 1;
  }
  let finalOutbox = nextOutbox;
  if (droppedTombstoneCount > maxCapacity) {
    const droppedIndices: number[] = [];
    for (let i = 0; i < nextOutbox.length; i += 1) {
      if (nextOutbox[i]!.status === "dropped") droppedIndices.push(i);
    }
    droppedIndices.sort((a, b) => {
      const seqDiff = nextOutbox[a]!.seq - nextOutbox[b]!.seq;
      return seqDiff !== 0 ? seqDiff : a - b;
    });
    const toPrune = new Set(
      droppedIndices.slice(0, droppedTombstoneCount - maxCapacity),
    );
    finalOutbox = nextOutbox.filter((_, idx) => !toPrune.has(idx));
  }

  let nextDedupKeys = state.captainDedupKeys;
  if (input.dedupKey !== undefined && input.dedupKey.length > 0) {
    const appended = [...state.captainDedupKeys, input.dedupKey];
    nextDedupKeys =
      appended.length > CAPTAIN_DEDUP_WINDOW_SIZE
        ? appended.slice(-CAPTAIN_DEDUP_WINDOW_SIZE)
        : appended;
  }

  const nextState: RunState = {
    ...state,
    captainOutbox: finalOutbox,
    captainDedupKeys: nextDedupKeys,
    updatedAt: now,
  };

  const pendingPiggybackCount = finalOutbox.filter(
    (entry) => entry.status === "pending" && !entry.wakeRequired,
  ).length;
  const bufferLimit = computePiggybackBufferLimit(nextState, policy);
  const bufferFull = pendingPiggybackCount >= bufferLimit;
  const shouldScheduleFlush =
    !nextState.captainWakePaused &&
    ((finalItem.status === "pending" && finalItem.wakeRequired) || bufferFull);

  return {
    enqueued: true,
    state: nextState,
    item: finalItem,
    shouldScheduleFlush,
    bufferFull,
    droppedItems,
  };
}

export interface PrepareCaptainOutboxBatchOptions {
  /** Force draining surviving piggyback items even when below the buffer limit. */
  forceDrainPiggyback?: boolean;
}

export function prepareCaptainOutboxBatch(
  state: RunState,
  batchId: string,
  now: number,
  policy?: Partial<CaptainOutboxPolicy>,
  opts?: PrepareCaptainOutboxBatchOptions,
): {
  state: RunState;
  batchItems: CaptainOutboxItem[];
  droppedItems: CaptainOutboxItem[];
  remainingCount: number;
  shouldSend: boolean;
} {
  if (isTerminalRunStatus(state.status) || state.captainWakePaused) {
    return {
      state,
      batchItems: [],
      droppedItems: [],
      remainingCount: 0,
      shouldSend: false,
    };
  }

  const droppedItems: CaptainOutboxItem[] = [];
  const survivingPending: CaptainOutboxItem[] = [];
  const nonPending: CaptainOutboxItem[] = [];

  for (const item of state.captainOutbox) {
    if (item.status !== "pending") {
      if (item.status === "dropped") {
        droppedItems.push(item);
      } else if (item.status !== "delivered") {
        nonPending.push(item);
      }
      continue;
    }

    if (
      state.status === "active" &&
      STALE_PAUSE_NOTICE_KINDS.has(item.kind)
    ) {
      droppedItems.push({
        ...item,
        status: "dropped",
        dropReason: "superseded_by_run_active",
      });
      continue;
    }

    const task = item.taskId !== null ? state.tasks[item.taskId] : undefined;
    if (
      !item.wakeRequired &&
      item.kind === "progress" &&
      task !== undefined &&
      task.status === "done"
    ) {
      droppedItems.push({
        ...item,
        status: "dropped",
        dropReason: "superseded_by_task_done",
      });
      continue;
    }

    if (
      item.source === "member_report" &&
      (item.taskId !== null || item.attemptId !== null)
    ) {
      const isTaskTerminal =
        task !== undefined && TERMINAL_TASK_STATUSES.has(task.status);
      const lease =
        item.attemptId !== null ? state.leases[item.attemptId] : undefined;
      const isLeaseInactive =
        item.attemptId !== null &&
        (lease === undefined || !isLiveLeaseStatus(lease.status));

      if (isTaskTerminal || isLeaseInactive) {
        droppedItems.push({
          ...item,
          status: "dropped",
          dropReason: "stale_lease_or_task",
        });
        continue;
      }
    }

    survivingPending.push(item);
  }

  const wakeItems = survivingPending.filter((item) => item.wakeRequired);
  const piggybackItems = survivingPending.filter((item) => !item.wakeRequired);
  const bufferLimit = computePiggybackBufferLimit(state, policy);
  const shouldSend =
    wakeItems.length > 0 ||
    piggybackItems.length >= bufferLimit ||
    (opts?.forceDrainPiggyback === true && survivingPending.length > 0);

  if (!shouldSend) {
    const outboxChanged =
      droppedItems.length > 0 ||
      nonPending.length + survivingPending.length !== state.captainOutbox.length;
    const nextState = outboxChanged
      ? {
          ...state,
          captainOutbox: [...nonPending, ...survivingPending],
          updatedAt: now,
        }
      : state;
    return {
      state: nextState,
      batchItems: [],
      droppedItems,
      remainingCount: survivingPending.length,
      shouldSend: false,
    };
  }

  // Prioritize wakeRequired items first, preserving ascending seq within each priority tier.
  const prioritized = [...survivingPending].sort((a, b) => {
    if (a.wakeRequired !== b.wakeRequired) {
      return a.wakeRequired ? -1 : 1;
    }
    return a.seq - b.seq;
  });
  const maxBatchSize = computeCaptainMaxBatchSize(state, policy);
  const selected = prioritized.slice(0, maxBatchSize);
  const deferred = prioritized.slice(maxBatchSize);

  const batchItems = selected.map((item) => ({
    ...item,
    status: "inflight" as const,
    batchId,
  }));

  const nextState: RunState = {
    ...state,
    captainOutbox: [...nonPending, ...batchItems, ...deferred],
    updatedAt: now,
  };

  return {
    state: nextState,
    batchItems,
    droppedItems,
    remainingCount: deferred.length,
    shouldSend: true,
  };
}

export function completeCaptainOutboxBatch(
  state: RunState,
  batchId: string,
  delivered: boolean,
  now: number,
  droppedCount = 0,
): { state: RunState; events: OrchEvent[] } {
  const matched = state.captainOutbox.filter(
    (item) => item.status === "inflight" && item.batchId === batchId,
  );

  if (delivered) {
    const remaining = state.captainOutbox.filter(
      (item) => !(item.status === "inflight" && item.batchId === batchId),
    );
    const eventSeq = state.eventSeq + 1;
    const event: OrchEvent = {
      seq: eventSeq,
      runId: state.runId,
      at: now,
      type: "captain.batch_delivered",
      batchId,
      count: matched.length,
      droppedCount,
    };
    return {
      state: {
        ...state,
        captainOutbox: remaining,
        eventSeq,
        updatedAt: now,
      },
      events: [event],
    };
  }

  if (matched.length === 0) {
    return { state, events: [] };
  }

  const nextOutbox = state.captainOutbox.map((item) => {
    if (item.status === "inflight" && item.batchId === batchId) {
      return {
        ...item,
        status: "pending" as const,
        batchId: null,
        retryCount: item.retryCount + 1,
      };
    }
    return item;
  });

  return {
    state: {
      ...state,
      captainOutbox: nextOutbox,
      updatedAt: now,
    },
    events: [],
  };
}

export function resetInflightCaptainOutbox(
  state: RunState,
  now: number,
): { state: RunState; resetCount: number } {
  let resetCount = 0;
  const nextOutbox = state.captainOutbox.map((item) => {
    if (item.status !== "inflight") return item;
    resetCount += 1;
    return {
      ...item,
      status: "pending" as const,
      batchId: null,
    };
  });
  if (resetCount === 0) return { state, resetCount: 0 };
  return {
    state: {
      ...state,
      captainOutbox: nextOutbox,
      updatedAt: now,
    },
    resetCount,
  };
}

export function setCaptainWakePaused(
  state: RunState,
  paused: boolean,
  reason: string | undefined,
  now: number,
): { state: RunState; events: OrchEvent[] } {
  if (state.captainWakePaused === paused) {
    return { state, events: [] };
  }
  const eventSeq = state.eventSeq + 1;
  const event: OrchEvent = paused
    ? {
        seq: eventSeq,
        runId: state.runId,
        at: now,
        type: "captain.wake_paused",
        ...(reason !== undefined ? { reason } : {}),
      }
    : {
        seq: eventSeq,
        runId: state.runId,
        at: now,
        type: "captain.wake_resumed",
        ...(reason !== undefined ? { reason } : {}),
      };
  return {
    state: {
      ...state,
      captainWakePaused: paused,
      eventSeq,
      updatedAt: now,
    },
    events: [event],
  };
}

export function clearCaptainDedupPrefix(
  state: RunState,
  prefix: string,
): RunState {
  if (prefix.length === 0) return state;
  const filtered = state.captainDedupKeys.filter(
    (key) => !key.startsWith(prefix),
  );
  if (filtered.length === state.captainDedupKeys.length) return state;
  return {
    ...state,
    captainDedupKeys: filtered,
  };
}

function formatInboxItemAttrs(item: CaptainOutboxItem): string {
  const attrs: string[] = [
    `seq="${item.seq}"`,
    `kind="${escapeXmlAttr(item.kind)}"`,
    `role="${escapeXmlAttr(item.fromRole)}"`,
  ];
  if (item.taskId !== null) {
    attrs.push(`taskId="${escapeXmlAttr(item.taskId)}"`);
  }
  if (item.leaseEpoch > 0) {
    attrs.push(`leaseEpoch="${item.leaseEpoch}"`);
  }
  if (item.refs.length > 0) {
    attrs.push(`refs="${escapeXmlAttr(item.refs.join(","))}"`);
  }
  return attrs.join(" ");
}

export function formatCaptainInboxBatch(
  runId: string,
  batchId: string,
  items: readonly CaptainOutboxItem[],
  opts?: { remaining?: number; overflowHint?: string },
): string {
  const sorted = [...items].sort((a, b) => a.seq - b.seq);
  const kernelEvents = sorted.filter(
    (item) => item.source === "kernel_event" && item.wakeRequired,
  );
  const memberReports = sorted.filter(
    (item) => item.source === "member_report" && item.wakeRequired,
  );
  const progressItems = sorted.filter((item) => !item.wakeRequired);

  const lines: string[] = [
    `<orchestrator_inbox batch_id="${escapeXmlAttr(batchId)}" batch_size="${sorted.length}" run_id="${escapeXmlAttr(runId)}">`,
  ];

  if (kernelEvents.length > 0) {
    lines.push("  <kernel_events>");
    for (const item of kernelEvents) {
      lines.push(
        `    <event ${formatInboxItemAttrs(item)}>${escapeXmlText(item.text)}</event>`,
      );
    }
    lines.push("  </kernel_events>");
  }

  if (memberReports.length > 0) {
    lines.push("  <member_reports>");
    for (const item of memberReports) {
      lines.push(
        `    <report ${formatInboxItemAttrs(item)}>${escapeXmlText(item.text)}</report>`,
      );
    }
    lines.push("  </member_reports>");
  }

  if (progressItems.length > 0) {
    lines.push(`  <progress_summary count="${progressItems.length}">`);
    for (const item of progressItems) {
      lines.push(
        `    <item ${formatInboxItemAttrs(item)}>${escapeXmlText(item.text)}</item>`,
      );
    }
    lines.push("  </progress_summary>");
  }

  lines.push(
    "  <handling_directive>After handling this inbox batch, finish any necessary actions and immediately end the turn so the agent stays idle; never call wait_agent or any blocking/polling wait tool to wait for more messages. A future batch arrives as a new turn.</handling_directive>",
  );
  if (opts?.remaining !== undefined && opts.remaining > 0) {
    const safeRemaining = Math.max(1, Math.floor(opts.remaining));
    const hint = opts.overflowHint ?? CAPTAIN_INBOX_OVERFLOW_HINT;
    lines.push(
      `  <inbox_overflow remaining="${safeRemaining}" hint="${escapeXmlAttr(hint)}" />`,
    );
  }
  lines.push("</orchestrator_inbox>");
  return lines.join("\n");
}

export interface KeepaliveLeaseSummary {
  attemptId: string;
  taskId: string;
  role: string;
  elapsedMs: number;
  dirtyBytes?: number | null;
}

export interface FormatCaptainKeepaliveInboxInput {
  runId: string;
  activeLeases: readonly KeepaliveLeaseSummary[];
  batchId?: string;
  reason?: string;
  timestamp?: number;
  elapsedSinceTurnMs?: number;
  basis?: "turn_started" | "turn_ended";
}

let keepaliveBatchSeq = 0;

function formatDurationShort(ms: number): string {
  const safeSec = Math.max(0, Math.floor(ms / 1000));
  const mins = Math.floor(safeSec / 60);
  const secs = safeSec % 60;
  return mins > 0 ? `${mins}m${secs}s` : `${secs}s`;
}

/**
 * Formats a read-only Prefix Cache keepalive / progress heartbeat packet.
 * Marked `kind="keepalive" action_required="false"` so the Captain replies ACK
 * immediately without invoking status/note tools.
 */
export function formatCaptainKeepaliveInbox(
  input: FormatCaptainKeepaliveInboxInput,
): string {
  const safeTimestamp =
    input.timestamp !== undefined ? Math.floor(input.timestamp) : undefined;
  const batchId =
    input.batchId !== undefined && input.batchId.trim().length > 0
      ? input.batchId.trim()
      : `obx-ka-${safeTimestamp ?? 0}-${++keepaliveBatchSeq}`;

  let maxElapsedMs = 0;
  let diffBytes = 0;
  for (const lease of input.activeLeases) {
    const elapsed = Math.max(0, Math.floor(lease.elapsedMs));
    if (elapsed > maxElapsedMs) maxElapsedMs = elapsed;
    if (lease.dirtyBytes !== undefined && lease.dirtyBytes !== null) {
      diffBytes += Math.max(0, Math.floor(lease.dirtyBytes));
    }
  }

  const attrs: string[] = [
    'kind="keepalive"',
    'action_required="false"',
    `batch_id="${escapeXmlAttr(batchId)}"`,
    `run_id="${escapeXmlAttr(input.runId)}"`,
    `active_leases="${input.activeLeases.length}"`,
    `elapsed_ms="${maxElapsedMs}"`,
    `diff_bytes="${diffBytes}"`,
  ];
  if (input.basis !== undefined) {
    attrs.push(`basis="${escapeXmlAttr(input.basis)}"`);
  }
  if (input.elapsedSinceTurnMs !== undefined) {
    attrs.push(`idle_ms="${Math.max(0, Math.floor(input.elapsedSinceTurnMs))}"`);
  }
  if (safeTimestamp !== undefined) {
    attrs.push(`timestamp_ms="${safeTimestamp}"`);
    attrs.push(`at="${safeTimestamp}"`);
  }
  if (input.reason !== undefined && input.reason.length > 0) {
    attrs.push(`reason="${escapeXmlAttr(input.reason)}"`);
  }

  const lines: string[] = [`<orchestrator_inbox ${attrs.join(" ")}>`];
  lines.push(`  <keepalive_leases count="${input.activeLeases.length}">`);
  for (const lease of input.activeLeases) {
    const elapsedSec = Math.max(0, Math.floor(lease.elapsedMs / 1000));
    const hasDirty = lease.dirtyBytes !== undefined && lease.dirtyBytes !== null;
    const safeDirty = hasDirty ? Math.max(0, Math.floor(lease.dirtyBytes!)) : 0;
    const dirtyAttr = hasDirty ? ` dirtyBytes="${safeDirty}"` : "";
    const dirtyText = hasDirty ? `, ${safeDirty} bytes changed` : "";
    lines.push(
      `    <lease attemptId="${escapeXmlAttr(lease.attemptId)}" taskId="${escapeXmlAttr(lease.taskId)}" role="${escapeXmlAttr(lease.role)}" elapsedSec="${elapsedSec}"${dirtyAttr}>${escapeXmlText(`${lease.role} working on ${lease.taskId} for ${formatDurationShort(lease.elapsedMs)}${dirtyText}`)}</lease>`,
    );
  }
  lines.push("  </keepalive_leases>");
  lines.push(
    '  <handling_directive>Keepalive/progress heartbeat only (action_required="false"). If no anomaly requires action, do NOT call orch_status, orch_note, or any other tool; reply only ACK and immediately end the turn.</handling_directive>',
  );
  lines.push("</orchestrator_inbox>");
  return lines.join("\n");
}

export function enqueueMemberPendingDelivery(
  state: RunState,
  targetRole: string,
  input: EnqueueMemberPendingDeliveryInput,
  now: number,
): KernelResult<{ state: RunState; delivery: MemberPendingDelivery }> {
  const member = state.members[targetRole];
  if (!member) {
    return err("ERR_NOT_FOUND", `Role "${targetRole}" has no member record`, {
      targetRole,
    });
  }
  if (input.from.trim().length === 0) {
    return err("ERR_CONTRACT_VIOLATION", "Pending delivery sender is empty", {
      targetRole,
    });
  }
  if (input.text.trim().length === 0) {
    return err("ERR_CONTRACT_VIOLATION", "Pending delivery text is empty", {
      targetRole,
    });
  }

  const activeLease =
    member.activeAttemptId !== null
      ? state.leases[member.activeAttemptId]
      : undefined;
  const isActiveLease =
    activeLease !== undefined && isLiveLeaseStatus(activeLease.status);

  const scopeTaskMismatch =
    input.taskId !== undefined &&
    input.taskId !== (isActiveLease ? activeLease.taskId : undefined);

  let resolvedTaskId: string | null;
  let resolvedAttemptId: string | null;
  let resolvedLeaseEpoch: number;

  if (input.taskId !== undefined) {
    resolvedTaskId = input.taskId;
    if (scopeTaskMismatch) {
      resolvedAttemptId =
        input.attemptId !== undefined
          ? input.attemptId
          : resolvedTaskId !== null
            ? (state.tasks[resolvedTaskId]?.activeAttemptId ?? null)
            : null;
      const scopedLease =
        resolvedAttemptId !== null ? state.leases[resolvedAttemptId] : undefined;
      resolvedLeaseEpoch =
        input.leaseEpoch !== undefined
          ? input.leaseEpoch
          : scopedLease &&
              isLiveLeaseStatus(scopedLease.status) &&
              scopedLease.taskId === resolvedTaskId
            ? scopedLease.leaseEpoch
            : 0;
    } else {
      resolvedAttemptId =
        input.attemptId !== undefined
          ? input.attemptId
          : isActiveLease
            ? activeLease.attemptId
            : null;
      resolvedLeaseEpoch =
        input.leaseEpoch !== undefined
          ? input.leaseEpoch
          : currentLeaseEpoch(state, member);
    }
  } else {
    resolvedAttemptId =
      input.attemptId !== undefined
        ? input.attemptId
        : isActiveLease
          ? activeLease.attemptId
          : null;
    resolvedTaskId = isActiveLease
      ? activeLease.taskId
      : (member.activeTaskId ?? null);
    resolvedLeaseEpoch =
      input.leaseEpoch !== undefined
        ? input.leaseEpoch
        : currentLeaseEpoch(state, member);
  }

  const ttlMs = input.ttlMs ?? MEMBER_PENDING_DELIVERY_TTL_MS;
  const unexpired = member.pendingDeliveries.filter(
    (entry) => entry.expiresAt > now,
  );
  const delivery: MemberPendingDelivery = {
    id: allocateDeliveryId(unexpired, targetRole, now, input.id),
    commSeq: input.commSeq ?? 0,
    from: input.from,
    text: input.text,
    refs: input.refs ? [...input.refs] : [],
    taskId: resolvedTaskId,
    attemptId: resolvedAttemptId,
    leaseEpoch: resolvedLeaseEpoch,
    createdAt: now,
    expiresAt: now + ttlMs,
    retryCount: 0,
  };

  const nextState: RunState = {
    ...state,
    members: {
      ...state.members,
      [targetRole]: {
        ...member,
        pendingDeliveries: [...unexpired, delivery],
      },
    },
    updatedAt: now,
  };

  return ok({ state: nextState, delivery });
}

export function drainMemberPendingDeliveries(
  state: RunState,
  role: string,
  now: number,
  opts?: { epochOverride?: number; attemptIdOverride?: string | null },
): {
  state: RunState;
  deliveries: MemberPendingDelivery[];
  expiredCount: number;
} {
  const member = state.members[role];
  if (!member || member.pendingDeliveries.length === 0) {
    return { state, deliveries: [], expiredCount: 0 };
  }

  const currentEpoch =
    opts?.epochOverride !== undefined
      ? opts.epochOverride
      : currentLeaseEpoch(state, member);
  const currentAttemptId =
    opts?.attemptIdOverride !== undefined
      ? opts.attemptIdOverride
      : member.activeAttemptId;
  const currentTaskId =
    currentAttemptId !== null
      ? (state.leases[currentAttemptId]?.taskId ?? member.activeTaskId ?? null)
      : (member.activeTaskId ?? null);

  const deliveries: MemberPendingDelivery[] = [];
  const remaining: MemberPendingDelivery[] = [];
  let expiredCount = 0;

  for (const item of member.pendingDeliveries) {
    if (item.expiresAt <= now) {
      expiredCount += 1;
      continue;
    }

    if (item.leaseEpoch === 0) {
      if (item.taskId === null && item.attemptId === null) {
        deliveries.push(item);
      } else {
        const attemptMatches =
          item.attemptId === null || item.attemptId === currentAttemptId;
        const taskMatches =
          item.taskId === null || item.taskId === currentTaskId;
        if (attemptMatches && taskMatches) {
          deliveries.push(item);
        } else {
          remaining.push(item);
        }
      }
      continue;
    }

    if (item.leaseEpoch !== currentEpoch) {
      remaining.push(item);
      continue;
    }

    if (item.attemptId !== null) {
      const attemptMatches = item.attemptId === currentAttemptId;
      const taskMatches = item.taskId === null || item.taskId === currentTaskId;
      if (attemptMatches && taskMatches) {
        deliveries.push(item);
      } else {
        remaining.push(item);
      }
      continue;
    }

    if (item.taskId !== null) {
      if (item.taskId === currentTaskId) {
        deliveries.push(item);
      } else {
        remaining.push(item);
      }
      continue;
    }

    deliveries.push(item);
  }

  if (deliveries.length === 0 && expiredCount === 0) {
    return { state, deliveries: [], expiredCount: 0 };
  }

  const nextState: RunState = {
    ...state,
    members: {
      ...state.members,
      [role]: {
        ...member,
        pendingDeliveries: remaining,
      },
    },
    updatedAt: now,
  };

  return { state: nextState, deliveries, expiredCount };
}

export function pruneStaleMemberDeliveries(
  state: RunState,
  role: string,
  attemptId: string,
  now: number,
): { state: RunState; prunedCount: number } {
  const member = state.members[role];
  if (!member || member.pendingDeliveries.length === 0) {
    return { state, prunedCount: 0 };
  }

  const remaining = member.pendingDeliveries.filter((item) => {
    if (item.expiresAt <= now) return false;
    if (item.attemptId !== null && item.attemptId === attemptId) return false;
    return true;
  });

  const prunedCount = member.pendingDeliveries.length - remaining.length;
  if (prunedCount === 0) {
    return { state, prunedCount: 0 };
  }

  return {
    state: {
      ...state,
      members: {
        ...state.members,
        [role]: {
          ...member,
          pendingDeliveries: remaining,
        },
      },
      updatedAt: now,
    },
    prunedCount,
  };
}

export function recordSharedNoteMeta(
  state: RunState,
  input: RecordSharedNoteMetaInput,
  now: number,
): KernelResult<{
  state: RunState;
  meta: SharedNoteMeta;
  events: OrchEvent[];
}> {
  const parsedKey = SharedNoteKeySchema.safeParse(input.key);
  if (!parsedKey.success) {
    return err("ERR_CONTRACT_VIOLATION", `Invalid shared note key: "${input.key}"`, {
      key: input.key,
      issues: parsedKey.error.issues.map((i) => i.message),
    });
  }
  const key = parsedKey.data;

  if (input.title.trim().length === 0) {
    return err("ERR_CONTRACT_VIOLATION", "Shared note title must not be blank", {
      key,
    });
  }
  if (input.authorRole.trim().length === 0) {
    return err("ERR_CONTRACT_VIOLATION", "Shared note authorRole must not be blank", {
      key,
    });
  }
  const maxBytes = input.maxBytes ?? SHARED_NOTE_MAX_BYTES;
  if (!Number.isInteger(maxBytes) || maxBytes <= 0) {
    return err(
      "ERR_CONTRACT_VIOLATION",
      `Shared note maxBytes must be a positive integer (got ${String(input.maxBytes)})`,
      { key, maxBytes: input.maxBytes },
    );
  }
  if (
    !Number.isInteger(input.bytes) ||
    input.bytes < 0 ||
    input.bytes > maxBytes
  ) {
    return err(
      "ERR_CONTRACT_VIOLATION",
      `Shared note "${key}" exceeds maximum size (${input.bytes} > ${maxBytes} bytes)`,
      { key, bytes: input.bytes, maxBytes },
    );
  }

  const prev = state.sharedNotes[key];
  if (input.expectedRevision !== undefined) {
    const actualRevision = prev?.revision ?? 0;
    if (!prev || prev.revision !== input.expectedRevision) {
      return err(
        "ERR_CONTRACT_VIOLATION",
        `Shared note "${key}" revision conflict (expected ${input.expectedRevision}, actual ${actualRevision})`,
        {
          key,
          expectedRevision: input.expectedRevision,
          actualRevision,
        },
      );
    }
  }

  const meta: SharedNoteMeta = {
    key,
    title: input.title,
    authorRole: prev ? prev.authorRole : input.authorRole,
    updatedByRole: input.authorRole,
    revision: prev ? prev.revision + 1 : 1,
    bytes: input.bytes,
    createdAt: prev ? prev.createdAt : now,
    updatedAt: now,
  };

  const eventSeq = state.eventSeq + 1;
  const event: OrchEvent = {
    seq: eventSeq,
    runId: state.runId,
    at: now,
    type: "note.updated",
    key: meta.key,
    title: meta.title,
    authorRole: input.authorRole,
    revision: meta.revision,
    bytes: meta.bytes,
  };

  const nextState: RunState = {
    ...state,
    sharedNotes: {
      ...state.sharedNotes,
      [key]: meta,
    },
    eventSeq,
    updatedAt: now,
  };

  return ok({ state: nextState, meta, events: [event] });
}
