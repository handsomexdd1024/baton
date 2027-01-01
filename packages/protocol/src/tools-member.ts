import { z } from "zod";
import {
  AssertionResultSchema,
  ReviewFindingSchema,
  VerdictValueSchema,
} from "./task.js";
import { MemberReportKindSchema, SharedNoteKeySchema } from "./comm.js";

export const MemberTaskInputSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("claim"),
    runId: z.string().min(1),
    taskId: z.string().min(1),
  }),
  z.object({
    action: z.literal("done"),
    runId: z.string().min(1),
    taskId: z.string().min(1),
    attemptId: z.string().min(1),
    summary: z.string().min(1),
    assertions: z.array(AssertionResultSchema).optional(),
    artifactPaths: z.array(z.string().min(1)).optional(),
  }),
  z.object({
    action: z.literal("release"),
    runId: z.string().min(1),
    taskId: z.string().min(1),
    attemptId: z.string().min(1),
    reason: z.string().min(1),
  }),
  z.object({
    action: z.literal("show"),
    runId: z.string().min(1),
    taskId: z.string().min(1),
  }),
  z.object({
    action: z.literal("propose_subtask"),
    runId: z.string().min(1),
    parentTaskId: z.string().min(1),
    attemptId: z.string().min(1),
    title: z.string().min(1),
    objective: z.string().min(1),
    suggestedRole: z.string().min(1).optional(),
    inScope: z.array(z.string()).optional(),
    rationale: z.string().min(1),
  }),
]);
export type MemberTaskInput = z.infer<typeof MemberTaskInputSchema>;

export const MemberReportInputSchema = z.object({
  runId: z.string().min(1),
  kind: MemberReportKindSchema,
  text: z.string().min(1),
  refs: z.array(z.string()).optional(),
  attemptId: z.string().min(1).optional(),
});
export type MemberReportInput = z.infer<typeof MemberReportInputSchema>;

export const MemberNoteInputSchema = z.discriminatedUnion("action", [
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
export type MemberNoteInput = z.infer<typeof MemberNoteInputSchema>;

export const MemberPlanInputSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("submit"),
    runId: z.string().min(1),
    taskId: z.string().min(1),
    attemptId: z.string().min(1),
    planText: z.string().min(1),
  }),
  z.object({
    action: z.literal("status"),
    runId: z.string().min(1),
    taskId: z.string().min(1),
  }),
]);
export type MemberPlanInput = z.infer<typeof MemberPlanInputSchema>;

export const MemberVerdictInputSchema = z.object({
  runId: z.string().min(1),
  taskId: z.string().min(1),
  attemptId: z.string().min(1),
  verdict: VerdictValueSchema,
  summary: z.string().min(1),
  findings: z.array(ReviewFindingSchema).optional(),
});
export type MemberVerdictInput = z.infer<typeof MemberVerdictInputSchema>;

export const MemberSkillInputSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("list"),
    runId: z.string().min(1),
  }),
  z
    .object({
      action: z.literal("read"),
      runId: z.string().min(1),
      /** Canonical skill directory identifier (`id`), matching `member_skill(list)` and role/task allowlists. */
      id: z.string().min(1).optional(),
      /** Backward-compatible alias for `id`, normalized to canonical skill `id` by the router. */
      name: z.string().min(1).optional(),
      file: z.string().min(1).optional(),
    })
    .superRefine((val, ctx) => {
      const id = val.id?.trim() ?? "";
      const name = val.name?.trim() ?? "";
      if (id.length === 0 && name.length === 0) {
        ctx.addIssue({
          code: "custom",
          path: ["id"],
          message:
            'Provide canonical skill "id" (or alias "name") for member_skill(read)',
        });
      } else if (id.length > 0 && name.length > 0 && id !== name) {
        ctx.addIssue({
          code: "custom",
          path: ["name"],
          message: `Conflicting skill identifiers: id="${id}" and alias name="${name}" must match when both are provided`,
        });
      }
    }),
]);
export type MemberSkillInput = z.infer<typeof MemberSkillInputSchema>;

/** Normalize `member_skill(action="read")` `id` / alias `name` into canonical skill directory `id`. */
export function resolveMemberSkillReadId(
  input: Extract<MemberSkillInput, { action: "read" }>,
): string {
  return input.id?.trim() || input.name?.trim() || "";
}

export const MEMBER_TOOL_NAMES = [
  "member_task",
  "member_report",
  "member_note",
  "member_plan",
  "member_verdict",
  "member_skill",
] as const;
export type MemberToolName = (typeof MEMBER_TOOL_NAMES)[number];

export const MEMBER_TOOL_SCHEMAS = {
  member_task: MemberTaskInputSchema,
  member_report: MemberReportInputSchema,
  member_note: MemberNoteInputSchema,
  member_plan: MemberPlanInputSchema,
  member_verdict: MemberVerdictInputSchema,
  member_skill: MemberSkillInputSchema,
} as const;
