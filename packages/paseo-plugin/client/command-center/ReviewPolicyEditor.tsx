import { Text, View } from "react-native";
import { useTranslation } from "@getpaseo/plugin/client";
import {
  computeReviewGateCapacity,
  resolveEffectiveReviewPolicy,
  validateReviewPolicyForTopology,
  type ReviewPolicy,
  type ReviewPolicyValidationIssue,
  type TeamRole,
} from "../../shared/contracts.js";
import { messages } from "../i18n.js";
import {
  resolveReadableTextOnSurface,
  TierChip,
  type UiLayout,
  type UiTheme,
} from "../ui-kit.js";

export type ReviewPolicyEditorScope = "all" | "team" | "contract";

export interface ReviewPolicyEditorProps {
  readonly theme: UiTheme;
  readonly layout: UiLayout;
  readonly roles: ReadonlyArray<Pick<TeamRole, "id" | "maxConcurrency" | "enabledInModes">>;
  readonly value: ReviewPolicy;
  readonly onChange: (next: ReviewPolicy) => void;
  /** Which mode blocks to render ("all" in TeamsScreen, "team" or "contract" in Wizard/Run modal). */
  readonly modeScope: ReviewPolicyEditorScope;
  /** Optional active-run enabled role mask for capacity calculations. */
  readonly enabledRolesMask?: ReadonlyArray<string>;
  /** Prefix for testIDs to keep them unique across screens. */
  readonly testIDPrefix?: string;
}

const FINAL_QUORUM_OPTIONS: readonly (0 | 1 | 2)[] = [0, 1, 2];
const SLICE_SCOPE_OPTIONS: readonly ("off" | "high-risk" | "all")[] = [
  "off",
  "high-risk",
  "all",
];
const SLICE_QUORUM_OPTIONS: readonly (1 | 2)[] = [1, 2];

function toggleRole(list: readonly string[], roleId: string): string[] {
  if (list.includes(roleId)) {
    return list.filter((id) => id !== roleId);
  }
  return [...list, roleId];
}

export function formatReviewPolicySummary(
  policy: ReviewPolicy,
  mode: "team" | "contract",
  t: (key: string, vars?: Record<string, string | number>) => string,
): string {
  const formatRoles = (roles: readonly string[]): string =>
    roles.length > 0 ? roles.join(", ") : t("reviewPolicy.noRolesSelected");
  if (mode === "team") {
    const gate = policy.l2.finalReview;
    if (gate.quorum === 0) {
      return t("reviewPolicy.summaryL2Off");
    }
    return t("reviewPolicy.summaryL2", {
      quorum: gate.quorum,
      roles: formatRoles(gate.allowedRoles),
    });
  }
  const slice = policy.l3.sliceReview;
  const finalGate = policy.l3.finalReview;
  const sliceText =
    slice.scope === "off"
      ? t("reviewPolicy.sliceScopeOff")
      : slice.scope === "all"
        ? t("reviewPolicy.sliceSummaryAll", { quorum: slice.quorum })
        : t("reviewPolicy.sliceSummaryHighRisk", { quorum: slice.quorum });
  const finalText =
    finalGate.quorum === 0
      ? t("reviewPolicy.finalOffShort")
      : t("reviewPolicy.finalShort", {
          quorum: finalGate.quorum,
          roles: formatRoles(finalGate.allowedRoles),
        });
  return t("reviewPolicy.summaryL3", {
    slice: sliceText,
    final: finalText,
  });
}

export function areReviewPoliciesEqual(
  a: ReviewPolicy,
  b: ReviewPolicy,
): boolean {
  const sameRoles = (x: readonly string[], y: readonly string[]): boolean => {
    const sx = [...new Set(x)].sort();
    const sy = [...new Set(y)].sort();
    return sx.length === sy.length && sx.every((v, idx) => v === sy[idx]);
  };
  return (
    a.l2.finalReview.quorum === b.l2.finalReview.quorum &&
    sameRoles(a.l2.finalReview.allowedRoles, b.l2.finalReview.allowedRoles) &&
    a.l3.sliceReview.scope === b.l3.sliceReview.scope &&
    a.l3.sliceReview.quorum === b.l3.sliceReview.quorum &&
    sameRoles(a.l3.sliceReview.allowedRoles, b.l3.sliceReview.allowedRoles) &&
    a.l3.finalReview.quorum === b.l3.finalReview.quorum &&
    sameRoles(a.l3.finalReview.allowedRoles, b.l3.finalReview.allowedRoles)
  );
}

export function ReviewPolicyEditor({
  theme,
  layout,
  roles,
  value,
  onChange,
  modeScope,
  enabledRolesMask,
  testIDPrefix = "review-policy",
}: ReviewPolicyEditorProps) {
  const { t } = useTranslation(messages);
  const compact = layout.compact;
  const smallFs = theme.fontSize?.sm ?? 12;
  const mutedFg = resolveReadableTextOnSurface(
    theme.colors.foregroundMuted,
    theme.colors.surface2,
    { fallback: theme.colors.foreground },
  );
  const dangerFg = resolveReadableTextOnSurface(
    theme.colors.statusDanger,
    theme.colors.surface2,
  );

  const policy = resolveEffectiveReviewPolicy(value, roles);
  const modesToValidate: ("team" | "contract")[] =
    modeScope === "all" ? ["team", "contract"] : [modeScope];
  const issues = validateReviewPolicyForTopology(
    policy,
    { roles: roles as TeamRole[] },
    {
      modes: modesToValidate,
      ...(enabledRolesMask ? { enabledRolesMask } : {}),
    },
  );
  const issueForGate = (
    gate: ReviewPolicyValidationIssue["gate"],
  ): ReviewPolicyValidationIssue | undefined =>
    issues.find((item) => item.gate === gate);

  const renderIssue = (
    gate: ReviewPolicyValidationIssue["gate"],
    testID: string,
  ) => {
    const issue = issueForGate(gate);
    if (!issue) return null;
    const text =
      issue.code === "allowed_roles_empty"
        ? t("reviewPolicy.errAllowedRolesEmpty")
        : t("reviewPolicy.errInsufficientCapacity", {
            required: issue.required,
            available: issue.available,
          });
    return (
      <Text
        testID={testID}
        accessibilityRole="alert"
        style={{
          color: dangerFg,
          fontSize: smallFs,
          lineHeight: Math.round(smallFs * 1.35),
          fontWeight: "600",
        }}
      >
        {text}
      </Text>
    );
  };

  const renderRoleChips = (
    gateKey: "l2-final" | "l3-slice" | "l3-final",
    mode: "team" | "contract",
    selectedRoles: readonly string[],
    onToggle: (roleId: string) => void,
  ) => {
    const capacity = computeReviewGateCapacity(
      selectedRoles,
      roles,
      mode,
      enabledRolesMask,
    );
    return (
      <View style={{ gap: 4 }}>
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
          {roles.map((role) => {
            const selected = selectedRoles.includes(role.id);
            const enabledInMode = enabledRolesMask
              ? enabledRolesMask.includes(role.id)
              : role.enabledInModes.includes(mode);
            const label = enabledInMode
              ? role.id
              : `${role.id} (${t("reviewPolicy.roleDisabledTag")})`;
            return (
              <TierChip
                key={role.id}
                theme={theme}
                layout={layout}
                testID={`${testIDPrefix}-${gateKey}-role-${role.id}`}
                label={label}
                selected={selected}
                onPress={() => onToggle(role.id)}
              />
            );
          })}
        </View>
        {selectedRoles.length > 0 ? (
          <Text
            style={{
              color: mutedFg,
              fontSize: smallFs,
              lineHeight: Math.round(smallFs * 1.3),
            }}
          >
            {t("reviewPolicy.capacityHint", { count: capacity })}
          </Text>
        ) : null}
      </View>
    );
  };

  const showL2 = modeScope === "all" || modeScope === "team";
  const showL3 = modeScope === "all" || modeScope === "contract";

  return (
    <View testID={`${testIDPrefix}-editor`} style={{ gap: compact ? 8 : 10 }}>
      {showL2 ? (
        <View testID={`${testIDPrefix}-l2-section`} style={{ gap: 6 }}>
          <Text
            style={{
              color: theme.colors.foreground,
              fontSize: smallFs,
              fontWeight: "600",
            }}
          >
            {t("reviewPolicy.l2FinalLabel")}
          </Text>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
            {FINAL_QUORUM_OPTIONS.map((q) => (
              <TierChip
                key={q}
                theme={theme}
                layout={layout}
                testID={`${testIDPrefix}-l2-final-quorum-${q}`}
                label={
                  q === 0
                    ? t("reviewPolicy.quorum0")
                    : q === 1
                      ? t("reviewPolicy.quorum1")
                      : t("reviewPolicy.quorum2")
                }
                selected={policy.l2.finalReview.quorum === q}
                onPress={() =>
                  onChange({
                    ...policy,
                    l2: {
                      finalReview: {
                        ...policy.l2.finalReview,
                        quorum: q,
                      },
                    },
                  })
                }
              />
            ))}
          </View>
          {policy.l2.finalReview.quorum > 0 ? (
            <>
              {renderRoleChips(
                "l2-final",
                "team",
                policy.l2.finalReview.allowedRoles,
                (roleId) =>
                  onChange({
                    ...policy,
                    l2: {
                      finalReview: {
                        ...policy.l2.finalReview,
                        allowedRoles: toggleRole(
                          policy.l2.finalReview.allowedRoles,
                          roleId,
                        ),
                      },
                    },
                  }),
              )}
              {renderIssue("l2.finalReview", `${testIDPrefix}-l2-final-error`)}
            </>
          ) : null}
        </View>
      ) : null}

      {showL3 ? (
        <>
          <View testID={`${testIDPrefix}-l3-slice-section`} style={{ gap: 6 }}>
            <Text
              style={{
                color: theme.colors.foreground,
                fontSize: smallFs,
                fontWeight: "600",
              }}
            >
              {t("reviewPolicy.l3SliceLabel")}
            </Text>
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
              {SLICE_SCOPE_OPTIONS.map((scope) => (
                <TierChip
                  key={scope}
                  theme={theme}
                  layout={layout}
                  testID={`${testIDPrefix}-l3-slice-scope-${scope}`}
                  label={
                    scope === "off"
                      ? t("reviewPolicy.sliceScopeOff")
                      : scope === "all"
                        ? t("reviewPolicy.sliceScopeAll")
                        : t("reviewPolicy.sliceScopeHighRisk")
                  }
                  selected={policy.l3.sliceReview.scope === scope}
                  onPress={() =>
                    onChange({
                      ...policy,
                      l3: {
                        ...policy.l3,
                        sliceReview: {
                          ...policy.l3.sliceReview,
                          scope,
                        },
                      },
                    })
                  }
                />
              ))}
              {policy.l3.sliceReview.scope !== "off"
                ? SLICE_QUORUM_OPTIONS.map((q) => (
                    <TierChip
                      key={`slice-q-${q}`}
                      theme={theme}
                      layout={layout}
                      testID={`${testIDPrefix}-l3-slice-quorum-${q}`}
                      label={
                        q === 1
                          ? t("reviewPolicy.quorum1")
                          : t("reviewPolicy.quorum2")
                      }
                      selected={policy.l3.sliceReview.quorum === q}
                      onPress={() =>
                        onChange({
                          ...policy,
                          l3: {
                            ...policy.l3,
                            sliceReview: {
                              ...policy.l3.sliceReview,
                              quorum: q,
                            },
                          },
                        })
                      }
                    />
                  ))
                : null}
            </View>
            {policy.l3.sliceReview.scope !== "off" ? (
              <>
                {renderRoleChips(
                  "l3-slice",
                  "contract",
                  policy.l3.sliceReview.allowedRoles,
                  (roleId) =>
                    onChange({
                      ...policy,
                      l3: {
                        ...policy.l3,
                        sliceReview: {
                          ...policy.l3.sliceReview,
                          allowedRoles: toggleRole(
                            policy.l3.sliceReview.allowedRoles,
                            roleId,
                          ),
                        },
                      },
                    }),
                )}
                {renderIssue("l3.sliceReview", `${testIDPrefix}-l3-slice-error`)}
              </>
            ) : null}
          </View>

          <View testID={`${testIDPrefix}-l3-final-section`} style={{ gap: 6 }}>
            <Text
              style={{
                color: theme.colors.foreground,
                fontSize: smallFs,
                fontWeight: "600",
              }}
            >
              {t("reviewPolicy.l3FinalLabel")}
            </Text>
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
              {FINAL_QUORUM_OPTIONS.map((q) => (
                <TierChip
                  key={q}
                  theme={theme}
                  layout={layout}
                  testID={`${testIDPrefix}-l3-final-quorum-${q}`}
                  label={
                    q === 0
                      ? t("reviewPolicy.quorum0")
                      : q === 1
                        ? t("reviewPolicy.quorum1")
                        : t("reviewPolicy.quorum2")
                  }
                  selected={policy.l3.finalReview.quorum === q}
                  onPress={() =>
                    onChange({
                      ...policy,
                      l3: {
                        ...policy.l3,
                        finalReview: {
                          ...policy.l3.finalReview,
                          quorum: q,
                        },
                      },
                    })
                  }
                />
              ))}
            </View>
            {policy.l3.finalReview.quorum > 0 ? (
              <>
                {renderRoleChips(
                  "l3-final",
                  "contract",
                  policy.l3.finalReview.allowedRoles,
                  (roleId) =>
                    onChange({
                      ...policy,
                      l3: {
                        ...policy.l3,
                        finalReview: {
                          ...policy.l3.finalReview,
                          allowedRoles: toggleRole(
                            policy.l3.finalReview.allowedRoles,
                            roleId,
                          ),
                        },
                      },
                    }),
                )}
                {renderIssue("l3.finalReview", `${testIDPrefix}-l3-final-error`)}
              </>
            ) : null}
          </View>
        </>
      ) : null}
    </View>
  );
}
