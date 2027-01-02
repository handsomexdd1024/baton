import { z } from "zod";
import {
  HumanGateSchema,
  MergeStrategySchema,
  PromptLanguageSchema,
  ReviewPolicySchema,
  RoleSkillMaskSchema,
  RunModeSchema,
  RunOverlaySchema,
  TaskIsolationSchema,
  WorkspaceRoleSkillsSchema,
} from "./team.js";
import {
  DifficultySchema,
  ReviewQuorumSchema,
  TaskGradeSchema,
  TaskKindSchema,
  TaskStatusSchema,
} from "./task.js";
import { BudgetLimitsSchema } from "./run.js";
import { SharedNoteKeySchema } from "./comm.js";

export const NewTaskInputSchema = z
  .object({
    id: z.string().min(1).optional(),
    grade: TaskGradeSchema.default("contract"),
    kind: TaskKindSchema,
    title: z.string().min(1),
    objective: z.string().min(1),
    role: z.string().min(1),
    after: z.array(z.string()).default([]),
    difficulty: DifficultySchema.optional(),
    whyNotSplittable: z.string().optional(),
    inScope: z.array(z.string()).default([]),
    outOfScope: z.array(z.string()).default([]),
    acceptance: z.array(z.string()).default([]),
    verifyCommands: z.array(z.string()).default([]),
    /** Optional per-task skill id narrow-down subset (canonical directory `id`s; intersects with role allowed skills). */
    skills: z.array(z.string().min(1)).optional(),
    isolation: TaskIsolationSchema.optional(),
    reviewedTaskId: z.string().optional(),
    reviewQuorum: ReviewQuorumSchema.optional(),
    reviewScope: z.enum(["task", "run", "delivery"]).optional(),
    reviewTargetHead: z.string().min(1).optional(),
    testAuthor: z.boolean().optional(),
    mergeAfter: z.array(z.string().min(1)).default([]),
    riskGate: z.boolean().optional(),
    rootTaskId: z.string().trim().min(1).optional(),
    maxRepairRounds: z.number().int().min(0).default(2),
    planApprovalRequired: z.boolean().default(false),
  })
  .superRefine((val, ctx) => {
    if (
      val.difficulty === "X" &&
      (!val.whyNotSplittable || val.whyNotSplittable.trim().length === 0)
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["whyNotSplittable"],
        message: "whyNotSplittable is required when difficulty is 'X'",
      });
    }
  });
export type NewTaskInput = z.infer<typeof NewTaskInputSchema>;

export const TaskAmendInputSchema = z.object({
  runId: z.string().min(1),
  taskId: z.string().min(1),
  inScope: z.array(z.string()).optional(),
  outOfScope: z.array(z.string()).optional(),
  acceptance: z.array(z.string()).optional(),
  verifyCommands: z.array(z.string()).optional(),
  skills: z.array(z.string().min(1)).optional(),
  objective: z.string().min(1).optional(),
  after: z.array(z.string()).optional(),
  role: z.string().min(1).optional(),
});
export type TaskAmendInput = z.infer<typeof TaskAmendInputSchema>;

export const PromoteTaskInputSchema = z.object({
  runId: z.string().min(1),
  taskId: z.string().min(1),
  inScope: z.array(z.string()).min(1),
  outOfScope: z.array(z.string()).optional(),
  acceptance: z.array(z.string()).min(1),
  verifyCommands: z.array(z.string()).default([]),
  isolation: TaskIsolationSchema.optional(),
});
export type PromoteTaskInput = z.infer<typeof PromoteTaskInputSchema>;

export const OrchStatusInputSchema = z.object({
  runId: z.string().min(1).optional(),
  includeTasks: z.boolean().optional(),
  includeMembers: z.boolean().optional(),
  includeMergeQueue: z.boolean().optional(),
});
export type OrchStatusInput = z.infer<typeof OrchStatusInputSchema>;

export const OrchRunCreateInputSchema = z.object({
  action: z.literal("create"),
  teamName: z.string().min(1),
  displayName: z.string().min(1).optional(),
  mode: RunModeSchema,
  gate: HumanGateSchema.optional(),
  reviewPolicy: ReviewPolicySchema.optional(),
  mergeStrategy: MergeStrategySchema.optional(),
  language: PromptLanguageSchema.optional(),
  repoRoot: z.string().min(1).optional(),
  baseBranch: z.string().min(1).optional(),
  budget: BudgetLimitsSchema.optional(),
  runOverlay: RunOverlaySchema.optional(),
  integrationSmokeCommands: z.array(z.string()).optional(),
  enabledRoles: z.array(z.string().min(1)).optional(),
  /** Optional launch-time role-to-skill id allowlist mask override; empty/omitted means 0 skills. */
  roleSkillMask: RoleSkillMaskSchema.optional(),
  /** Optional per-workspace additive role skill mounts (merged with team defaults via `mergeSkillLists`). */
  workspaceRoleSkills: WorkspaceRoleSkillsSchema.optional(),
  testAuthorExempt: z.boolean().optional(),
});
export type OrchRunCreateInput = z.infer<typeof OrchRunCreateInputSchema>;

export const OrchRunInputSchema = z.discriminatedUnion("action", [
  OrchRunCreateInputSchema,
  z.object({
    action: z.literal("brief"),
    runId: z.string().min(1),
    title: z.string().min(1),
    goal: z.string().min(1),
    displayName: z.string().min(1).optional(),
    acceptance: z.array(z.string()).min(1),
    estimatedRoles: z.array(z.string()).optional(),
    risks: z.array(z.string()).optional(),
  }),
  z.object({
    action: z.literal("kickoff"),
    runId: z.string().min(1),
    userConfirmation: z.string().optional(),
  }),
  z.object({
    action: z.literal("pause"),
    runId: z.string().min(1),
    reason: z.string().optional(),
  }),
  z.object({
    action: z.literal("resume"),
    runId: z.string().min(1),
    reason: z.string().optional(),
  }),
  z.object({
    action: z.literal("complete"),
    runId: z.string().min(1),
    reason: z.string().optional(),
  }).describe(
    "Complete and close the run only after all tasks settle, the active ReviewPolicy gate passes, and the merge queue is clean. 仅在全部任务完成、当前审查门禁通过且合入队列清空后正常完结运行。",
  ),
  z.object({
    action: z.literal("close"),
    runId: z.string().min(1),
    reason: z.string().optional(),
    confirmDisband: z
      .boolean()
      .optional()
      .describe(
        "Set true only when the user explicitly requests disbanding or rebuilding the team. 仅在用户明确要求解散或重建团队时传 true。",
      ),
  }).describe(
    "Only call close with confirmDisband=true when the user explicitly requests disbanding or rebuilding the team. 仅在用户明确要求解散或重建团队时才传 confirmDisband=true 调用 close。",
  ),
  z.object({
    action: z.literal("set_merge_strategy"),
    runId: z.string().min(1),
    mergeStrategy: MergeStrategySchema,
  }),
  z.object({
    action: z.literal("set_integration_smoke_commands"),
    runId: z.string().min(1),
    integrationSmokeCommands: z.array(z.string().min(1)).min(1),
  }).strict().describe(
    "Set or replace the run's L3 phase-2 integrationSmokeCommands (non-empty command list) on an active or paused run. 在 active/paused 运行上设置或替换 L3 阶段二的 integrationSmokeCommands（非空命令列表）。",
  ),
  z.object({
    action: z.literal("resume_wake"),
    runId: z.string().min(1),
    reason: z.string().optional(),
  }),
]);
export type OrchRunInput = z.infer<typeof OrchRunInputSchema>;

export const OrchTasksInputSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("add"),
    runId: z.string().min(1),
    tasks: z.array(NewTaskInputSchema).min(1),
  }),
  z
    .object({
      action: z.literal("create"),
      runId: z.string().min(1),
      tasks: z.array(NewTaskInputSchema).min(1),
    })
    .describe(
      "Alias for action=\"add\": create contract-complete tasks over the core DAG; no promotion/tier interface is implied.",
    ),
  TaskAmendInputSchema.extend({
    action: z.literal("amend"),
  }),
  z.object({
    action: z.literal("reassign"),
    runId: z.string().min(1),
    taskId: z.string().min(1),
    targetRole: z.string().min(1),
    reason: z.string().min(1),
  }),
  z.object({
    action: z.literal("cancel"),
    runId: z.string().min(1),
    taskId: z.string().min(1),
    reason: z.string().min(1),
  }),
  z.object({
    action: z.literal("park"),
    runId: z.string().min(1),
    taskId: z.string().min(1),
    reason: z.string().min(1),
    waitingForTaskIds: z.array(z.string().min(1)).optional(),
  }).describe(
    "Park an active task/lease in-place into waiting_dependency while waiting for prerequisite fixes or external blockers, pausing L1/L2 stall timers without revoking the lease. 将活跃任务/租约原位暂挂为 waiting_dependency（等待前置修复或外部阻塞），暂停 L1/L2 停滞计时且不吊销租约。",
  ),
  z.object({
    action: z.literal("unpark"),
    runId: z.string().min(1),
    taskId: z.string().min(1),
    reason: z.string().min(1).optional(),
  }).describe(
    "Resume a parked waiting_dependency task/lease in-place back to active, preserving attemptId/leaseEpoch, refreshing lastActivityAt, and notifying the original member. 将处于 waiting_dependency 的暂挂任务/租约原位恢复为 active，保留原 attemptId/leaseEpoch、刷新 lastActivityAt 并通知原成员续跑。",
  ),
  z.object({
    action: z.literal("renew_lease"),
    runId: z.string().min(1),
    taskId: z.string().min(1),
    reason: z.string().min(1).optional(),
  }).strict().describe(
    "Renew an escalated/stalled task lease in place: issue a fresh active attempt lease (incremented leaseEpoch) reusing the prior worktreePath/branchName/baseCommit/agentRef and rebind the original member. 原位续约 escalated/stalled 任务：签发新的 active 实验租约（leaseEpoch 递增），复用原 worktreePath/branchName/baseCommit/agentRef 并重绑原成员。",
  ),
  PromoteTaskInputSchema.extend({
    action: z.literal("promote"),
  }),
  z.object({
    action: z.literal("list"),
    runId: z.string().min(1),
    status: TaskStatusSchema.optional(),
    role: z.string().min(1).optional(),
  }),
  z.object({
    action: z.literal("detail"),
    runId: z.string().min(1),
    taskId: z.string().min(1),
    includeDiffLogs: z.boolean().optional(),
  }),
]);
export type OrchTasksInput = z.infer<typeof OrchTasksInputSchema>;

export const BusyDeliveryBehaviorSchema = z.enum(["steer", "queue", "interrupt"]);
export type BusyDeliveryBehavior = z.infer<typeof BusyDeliveryBehaviorSchema>;

export const OrchMessageInputSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("direct"),
    runId: z.string().min(1),
    targetRole: z.string().min(1),
    text: z.string().min(1),
    busyBehavior: BusyDeliveryBehaviorSchema.optional(),
    refs: z.array(z.string()).optional(),
  }),
  z.object({
    action: z.literal("nudge"),
    runId: z.string().min(1),
    targetRole: z.string().min(1),
    taskId: z.string().min(1),
    text: z.string().min(1),
    busyBehavior: BusyDeliveryBehaviorSchema.optional(),
    refs: z.array(z.string()).optional(),
  }),
  z.object({
    action: z.literal("broadcast"),
    runId: z.string().min(1),
    text: z.string().min(1),
    refs: z.array(z.string()).optional(),
    targetStates: z.array(z.enum(["working", "idle"])).optional(),
    busyBehavior: BusyDeliveryBehaviorSchema.optional(),
  }),
]);
export type OrchMessageInput = z.infer<typeof OrchMessageInputSchema>;

export const OrchNoteInputSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("write"),
    runId: z.string().min(1),
    key: SharedNoteKeySchema,
    title: z.string().min(1),
    body: z.string().min(1),
    expectedRevision: z.number().int().positive().optional(),
  }),
  z.object({
    action: z.literal("read"),
    runId: z.string().min(1),
    key: SharedNoteKeySchema,
  }),
  z.object({
    action: z.literal("list"),
    runId: z.string().min(1),
  }),
]);
export type OrchNoteInput = z.infer<typeof OrchNoteInputSchema>;

export const OrchMergeInputSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("status"),
    runId: z.string().min(1),
  }),
  z.object({
    action: z.literal("enqueue"),
    runId: z.string().min(1),
    taskId: z.string().min(1),
  }),
  z.object({
    action: z.literal("retry"),
    runId: z.string().min(1),
    entryId: z.string().min(1),
  }),
  z.object({
    action: z.literal("resolve"),
    runId: z.string().min(1),
    entryId: z.string().min(1),
    integratorRole: z.string().min(1).optional(),
  }),
  z.object({
    action: z.literal("deliver"),
    runId: z.string().min(1),
    targetBranch: z.string().min(1).optional(),
    requireClean: z.boolean().optional(),
    skipFullVerify: z.boolean().optional(),
    skipReason: z.string().optional(),
  }),
]);
export type OrchMergeInput = z.infer<typeof OrchMergeInputSchema>;

export const OrchApproveInputSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("approve_plan"),
    runId: z.string().min(1),
    taskId: z.string().min(1),
    feedback: z.string().optional(),
  }),
  z.object({
    action: z.literal("reject_plan"),
    runId: z.string().min(1),
    taskId: z.string().min(1),
    feedback: z.string().optional(),
  }),
  z.object({
    action: z.literal("approve_risk"),
    runId: z.string().min(1),
    approvalId: z.string().min(1),
    feedback: z.string().optional(),
  }),
  z.object({
    action: z.literal("reject_risk"),
    runId: z.string().min(1),
    approvalId: z.string().min(1),
    feedback: z.string().optional(),
  }),
  z.object({
    action: z.literal("request_user_confirm"),
    runId: z.string().min(1),
    summary: z.string().min(1),
    taskId: z.string().min(1).optional(),
  }),
]);
export type OrchApproveInput = z.infer<typeof OrchApproveInputSchema>;

export const CAPTAIN_TOOL_NAMES = [
  "orch_status",
  "orch_run",
  "orch_tasks",
  "orch_message",
  "orch_note",
  "orch_merge",
  "orch_approve",
] as const;
export type CaptainToolName = (typeof CAPTAIN_TOOL_NAMES)[number];

export const CAPTAIN_TOOL_SCHEMAS = {
  orch_status: OrchStatusInputSchema,
  orch_run: OrchRunInputSchema,
  orch_tasks: OrchTasksInputSchema,
  orch_message: OrchMessageInputSchema,
  orch_note: OrchNoteInputSchema,
  orch_merge: OrchMergeInputSchema,
  orch_approve: OrchApproveInputSchema,
} as const;
