import type { CaptainToolName } from "./tools-captain.js";
import type { MemberToolName } from "./tools-member.js";

export * from "./tools-captain.js";
export * from "./tools-member.js";

export interface ToolCallResult {
  isError?: boolean;
  text: string;
  data?: unknown;
}

export interface OrchestratorToolMetadata {
  readonly title: string;
  readonly description: string;
}

export const CAPTAIN_TOOL_METADATA: Readonly<
  Record<CaptainToolName, OrchestratorToolMetadata>
> = {
  orch_status: {
    title: "Orchestrator Status / 编排状态总览",
    description:
      "Inspect run state, task DAG, leases, merge queue, approvals, captain wake pause status, pending outbox counts, and shared note keys. 查询当前编排运行状态、任务 DAG、租约、合入队列、审批、唤醒暂停状态、待刷出队列及共享笔记索引。 Params: { runId?, includeTasks?, includeMembers?, includeMergeQueue? }.",
  },
  orch_run: {
    title: "Orchestrator Run Control / 运行控制",
    description:
      "Create, submit/confirm brief, change merge strategy, pause, resume, resume_wake, set integration smoke commands, complete, or close an orchestrator run (mode and enabled roles are immutable after creation; keep the run active and reuse team members by default). 创建运行、提交/确认 Brief、修改合并策略、暂停、恢复、恢复自动唤醒、设置集成冒烟命令、正常完结或关闭运行（创建后模式与启用角色不可变更）。Actions: create{teamName,mode,gate?,reviewPolicy?,mergeStrategy?,enabledRoles?,roleSkillMask?,testAuthorExempt?} | brief{runId,title,goal,acceptance[]} | kickoff{runId} | pause|resume|resume_wake{runId,reason?} | set_merge_strategy{runId,mergeStrategy} | set_integration_smoke_commands{runId,integrationSmokeCommands[]} | complete{runId,reason?} | close{runId,confirmDisband?,reason?}.",
  },
  orch_tasks: {
    title: "Orchestrator Task DAG / 任务编排",
    description:
      "Add contract-complete tasks, amend, park/unpark waiting_dependency in-place, renew stalled lease in-place, reassign, cancel, list, or inspect full detail/evidence/diff logs of tasks in the run DAG; legacy in-place promotion is rejected, so declare grade and scope at creation. 新增带完整契约的任务、修订范围、原位暂挂/恢复（waiting_dependency）、原位续约停滞租约、重派、取消、列出或查看单任务完整详情与证据；不要再请求原地升档。 Actions: add{runId,tasks:[{kind,title,objective,role,...}]} (create is an add alias) | amend{runId,taskId,...} | park{runId,taskId,reason,waitingForTaskIds?} | unpark{runId,taskId,reason?} | renew_lease{runId,taskId,reason?} | reassign{runId,taskId,targetRole,reason} | cancel{runId,taskId,reason} | list{runId,status?,role?} | detail{runId,taskId,includeDiffLogs?}.",
  },
  orch_message: {
    title: "Orchestrator Message / 单线成员通信",
    description:
      "Send a 1:1 direct message, task-scoped nudge, or fan-out broadcast to active team members (with optional shared note refs; use steer/interrupt to intercept an active delivery and queue for post-turn follow-ups). 向指定团队成员发送直连消息、任务催办或活跃成员批量下发（可附共享笔记指针；拦截当前交付请用 steer/interrupt，交付后追问用 queue）。 Actions: direct{runId,targetRole,text,busyBehavior?,refs?} | nudge{runId,targetRole,taskId,text,busyBehavior?,refs?} | broadcast{runId,text,refs?,targetStates?,busyBehavior?}.",
  },
  orch_note: {
    title: "Orchestrator Shared Notes / 共享笔记",
    description:
      "Write, read, or list pull-only shared run notes (no subscriptions, no push notifications; share via note:<key> refs). 写入、读取或列出无推送的共享笔记（无订阅/无推送，通过 note:<key> 指针共享）。 Actions: write{runId,key,title,body,expectedRevision?} | read{runId,key} | list{runId}.",
  },
  orch_merge: {
    title: "Orchestrator Merge Queue / 合入队列",
    description:
      "Enqueue, retry, resolve conflicts, or deliver verified branches to the target branch. 入队、重试、解决冲突或将已验证分支交付至目标分支。 Actions: status{runId} | enqueue{runId,taskId} | retry{runId,entryId} | resolve{runId,entryId,integratorRole?} | deliver{runId,targetBranch?,requireClean?,skipFullVerify?,skipReason?}.",
  },
  orch_approve: {
    title: "Orchestrator Approval / 审批门禁",
    description:
      "Request or resolve human approval gates for risky actions, plans, or user confirmation. 发起或处理风险操作、计划审批与用户确认门禁。 Actions: approve_plan|reject_plan{runId,taskId,feedback?} | approve_risk|reject_risk{runId,approvalId,feedback?} | request_user_confirm{runId,summary,taskId?}.",
  },
};

export const MEMBER_TOOL_METADATA: Readonly<
  Record<MemberToolName, OrchestratorToolMetadata>
> = {
  member_task: {
    title: "Member Task Lifecycle / 成员任务操作",
    description:
      "Claim, inspect, propose subtask, submit completion evidence, or release your leased task. 认领、查看、提议子任务、提交完成证据或释放当前租约任务。 Actions: claim|show{runId,taskId} | done{runId,taskId,attemptId,summary,assertions?,artifactPaths?} | release{runId,taskId,attemptId,reason} | propose_subtask{runId,parentTaskId,attemptId,title,objective,rationale}.",
  },
  member_report: {
    title: "Member Report / 向队长单线上报",
    description:
      "Report directly to the captain (blocker/question/conflict wake captain; progress/finding are logged for UI and piggybacked). Automatically bound to your active lease; attach note:<key> in refs for long context. 向队长单线上报（blocker/question/conflict 唤醒队长；progress/finding 记录到 UI 并搭车捎带）；自动绑定当前租约，长文资料请先写笔记并在 refs 附 note:<key>。 Params: { runId, kind, text, refs?, attemptId? }.",
  },
  member_note: {
    title: "Member Shared Notes / 共享笔记",
    description:
      "Write, read, or list pull-only shared run notes across hosts and worktrees (no push notifications; share note:<key> via member_report refs). 跨主机/Worktree 写入、读取或列出无推送共享笔记（通过 member_report 的 refs 传递 note:<key> 指针）。 Actions: write{runId,key,title,body,expectedRevision?} | read{runId,key} | list{runId}.",
  },
  member_plan: {
    title: "Member Plan / 执行计划",
    description:
      "Submit an implementation plan or check approval status for your leased task. 提交实现计划或查询当前任务的计划审批状态。 Actions: submit{runId,taskId,attemptId,planText} | status{runId,taskId}.",
  },
  member_verdict: {
    title: "Member Review Verdict / 独立审查裁决",
    description:
      "Submit an independent review verdict bound to the candidate tree hash. 提交绑定候选树哈希的独立审查或验收裁决。 Params: { runId, taskId, attemptId, verdict:\"pass\"|\"needs_revision\"|\"reject\", summary, findings? }.",
  },
  member_skill: {
    title: "Member Skills / 授权技能读取",
    description:
      "List skills authorized for your current role/task or read an authorized skill's SKILL.md or companion file inside its sandboxed directory by skill id (or alias name). 列出当前角色/任务获授权的 Skill 或按 skill id（兼容 name 别名）在沙盒内读取已授权 Skill 的 SKILL.md 及附属文件。 Actions: list{runId} | read{runId,id|name,file?}.",
  },
};
