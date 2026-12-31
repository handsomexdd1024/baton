import { describe, expect, it } from "vitest";
import {
  DEFAULT_ERROR_REMEDIATION,
  ERROR_HINT_MAX_CHARS,
  ERROR_NEXT_STEPS_MAX,
  ERROR_NEXT_STEP_MAX_CHARS,
  OrchErrorCodeSchema,
  buildErrorPayload,
  getDefaultRemediation,
  sanitizeHintText,
  sanitizeRemediation,
} from "../src/index.js";

describe("error remediation contract", () => {
  it("provides defaults for every OrchErrorCode and ERR_INTERNAL within limits", () => {
    const codes = [...OrchErrorCodeSchema.options, "ERR_INTERNAL"] as const;
    for (const code of codes) {
      const entry = DEFAULT_ERROR_REMEDIATION[code];
      expect(entry, `missing default for ${code}`).toBeDefined();
      expect(entry.hint.trim().length).toBeGreaterThan(0);
      expect(entry.hint.length).toBeLessThanOrEqual(ERROR_HINT_MAX_CHARS);
      expect(entry.nextSteps.length).toBeGreaterThan(0);
      expect(entry.nextSteps.length).toBeLessThanOrEqual(ERROR_NEXT_STEPS_MAX);
      for (const step of entry.nextSteps) {
        expect(step.trim().length).toBeGreaterThan(0);
        expect(step.length).toBeLessThanOrEqual(ERROR_NEXT_STEP_MAX_CHARS);
      }
      const remediation = getDefaultRemediation(code);
      expect(remediation.hint).toBe(entry.hint);
      expect(remediation.nextSteps).toEqual(entry.nextSteps);
    }
    const unknown = getDefaultRemediation("ERR_SOMETHING_NEW");
    expect(unknown.hint).toContain("ERR_SOMETHING_NEW");
    expect(unknown.nextSteps.length).toBeGreaterThan(0);

    const tierLimit = getDefaultRemediation("ERR_TIER_LIMIT");
    expect(tierLimit.hint).toContain("immutable");
    expect(JSON.stringify(tierLimit)).not.toContain("set_mode");
  });

  it("builds compatible payloads with defaults, details.nextHint mirroring, and no stack", () => {
    const payload = buildErrorPayload({
      code: "ERR_NOT_FOUND",
      message: 'Task "t-9" not found',
      details: {
        taskId: "t-9",
        nextHint: "Use an exact task id from member_task(show).",
        stack: "Error: boom\n    at hidden (/srv/app.js:1:2)",
        nested: { keep: true, stack: "nested stack" },
      },
    });
    expect(payload.ok).toBe(false);
    expect(payload.code).toBe("ERR_NOT_FOUND");
    expect(payload.message).toBe('Task "t-9" not found');
    expect(payload.hint).toBe("Use an exact task id from member_task(show).");
    expect(payload.nextSteps.length).toBeGreaterThan(0);
    expect(payload.details).toMatchObject({ taskId: "t-9", nested: { keep: true } });
    expect(JSON.stringify(payload)).not.toContain("stack");
    expect(JSON.stringify(payload)).not.toContain("at hidden");

    const explicit = buildErrorPayload({
      code: "ERR_PERMISSION_DENIED",
      message: "denied",
      details: { nextHint: "ignored because explicit hint wins" },
      hint: "Use the bound runId.",
      nextSteps: ["Inspect binding.", "Retry with bound id."],
    });
    expect(explicit.hint).toBe("Use the bound runId.");
    expect(explicit.nextSteps).toEqual(["Inspect binding.", "Retry with bound id."]);
  });

  it("sanitizes control chars, newlines, stacks, secrets, and enforces caps", () => {
    const raw = [
      "Lease expired\n    at verifyToken (/srv/auth.ts:42:7)",
      "Stack: Error: unexpected\r\nAuthorization: Bearer super-secret-token",
      "token=abc123secret\u0007\u001b[31mred\u001b[0m",
      `ghp_${"a".repeat(30)} ${"0123456789abcdef".repeat(4)}`,
      `eyJhbGciOiJIUzI1NiJ9.${"x".repeat(30)}.${"y".repeat(20)}`,
    ].join("\n");
    const cleaned = sanitizeHintText(raw);
    expect(cleaned).not.toMatch(/[\r\n\u0000-\u001f\u007f-\u009f]/);
    expect(cleaned).not.toContain("at verifyToken");
    expect(cleaned).not.toContain("Stack:");
    expect(cleaned).not.toContain("super-secret-token");
    expect(cleaned).not.toContain("abc123secret");
    expect(cleaned).not.toContain("0123456789abcdef0123456789abcdef");
    expect(cleaned).toContain("[REDACTED]");
    expect(cleaned.length).toBeLessThanOrEqual(ERROR_HINT_MAX_CHARS);

    const long = sanitizeHintText("word ".repeat(150));
    expect(long.length).toBeLessThanOrEqual(ERROR_HINT_MAX_CHARS);
    expect(long.endsWith("…")).toBe(true);

    const remediation = sanitizeRemediation({
      hint: "line one\nline two\t\twith control\u0000",
      nextSteps: [
        "step one\nwith newline",
        "step two " + "y".repeat(ERROR_NEXT_STEP_MAX_CHARS + 50),
        "step three",
        "step four should be dropped",
        "step five should be dropped",
      ],
    });
    expect(remediation.hint).toBe("line one line two with control");
    expect(remediation.nextSteps).toHaveLength(ERROR_NEXT_STEPS_MAX);
    expect(remediation.nextSteps[0]).toBe("step one with newline");
    for (const step of remediation.nextSteps) {
      expect(step.length).toBeLessThanOrEqual(ERROR_NEXT_STEP_MAX_CHARS);
      expect(step).not.toMatch(/[\r\n\u0000-\u001f\u007f-\u009f]/);
    }
  });

  it("falls back to defaults when provided remediation is empty", () => {
    const payload = buildErrorPayload({
      code: "ERR_INTERNAL",
      message: "boom",
      hint: "   \n  ",
      nextSteps: [],
    });
    expect(payload.hint).toBe(DEFAULT_ERROR_REMEDIATION.ERR_INTERNAL.hint);
    expect(payload.nextSteps).toEqual(DEFAULT_ERROR_REMEDIATION.ERR_INTERNAL.nextSteps);
  });

  it("covers supplemental codes, defensive copies, full secret redaction, inline stacks, and details stripping", () => {
    // Mutating returned remediation must not mutate DEFAULT_ERROR_REMEDIATION.
    const copied = getDefaultRemediation("ERR_NOT_FOUND");
    copied.nextSteps.push("mutated");
    expect(DEFAULT_ERROR_REMEDIATION.ERR_NOT_FOUND.nextSteps).not.toContain("mutated");

    // Supplemental transport codes return specific defaults.
    for (const code of ["ERR_METHOD_NOT_ALLOWED", "ERR_INVALID_ARGUMENT"] as const) {
      const rem = getDefaultRemediation(code);
      expect(rem.hint.length).toBeGreaterThan(0);
      expect(rem.hint.length).toBeLessThanOrEqual(ERROR_HINT_MAX_CHARS);
      expect(rem.nextSteps.length).toBeGreaterThan(0);
      expect(rem.nextSteps.length).toBeLessThanOrEqual(ERROR_NEXT_STEPS_MAX);
    }

    // All documented secret classes and inline stack frames are redacted/stripped.
    const secretCases = [
      `sk-${"aB1".repeat(8)}`,
      `xoxb-${"123456-abcdef"}`,
      "api_key=supersecretvalue",
      "access_token=\"quoted-access\"",
      "refresh_token='quoted-refresh'",
      "id_token=id-tok-value",
      "secret=my-hidden-secret",
      "password=hunter2password",
      "passwd=legacy-pass",
      "ipcToken=ipc-secret-val",
      `Bearer ${"tok".repeat(6)}`,
      "Authorization: Basic dXNlcjpwYXNz",
      `${"AbCdEf0123".repeat(4)}==`,
      "AbCdEf0123GhIjKl4567MnOpQr8901StUvWx2345Yz",
      `${"deadbeef".repeat(4)}`,
    ];
    for (const secret of secretCases) {
      const sanitized = sanitizeHintText(`retry failed with ${secret} now`);
      expect(sanitized, `secret should be redacted: ${secret}`).toContain("[REDACTED]");
      expect(sanitized).not.toContain(secret.replace(/^["']|["']$/g, ""));
    }

    const inlineStack = sanitizeHintText(
      "boom at verifyLease (/srv/app/lease.ts:42:7) please fix input",
    );
    expect(inlineStack).not.toContain("at verifyLease");
    expect(inlineStack).not.toContain("/srv/app/lease.ts:42:7");
    expect(inlineStack).toContain("please fix input");

    // Non-string inputs and empty array entries are handled safely.
    expect(sanitizeHintText(null)).toBe("");
    expect(sanitizeHintText(undefined)).toBe("");
    expect(sanitizeHintText(404)).toBe("404");
    const nonStringSteps = sanitizeRemediation({
      hint: "😀".repeat(ERROR_HINT_MAX_CHARS + 20),
      nextSteps: ["", "   ", null, 123, "valid step"],
    });
    expect(Array.from(nonStringSteps.hint).length).toBeLessThanOrEqual(ERROR_HINT_MAX_CHARS);
    expect(nonStringSteps.hint.endsWith("…")).toBe(true);
    expect(nonStringSteps.nextSteps).toEqual(["123", "valid step"]);

    // Truncation counts Unicode code points, so 250 emoji fit without a spurious ellipsis
    // and overlong surrogate-pair text stays within the code-point cap.
    const emoji250 = "😀".repeat(250);
    const emojiHint = sanitizeHintText(emoji250);
    expect(emojiHint).toBe(emoji250);
    expect(emojiHint.endsWith("…")).toBe(false);
    expect(Array.from(emojiHint).length).toBe(250);
    expect(Array.from(emojiHint).length).toBeLessThanOrEqual(ERROR_HINT_MAX_CHARS);
    const emojiOverlong = sanitizeHintText("😀".repeat(ERROR_HINT_MAX_CHARS + 10));
    expect(Array.from(emojiOverlong).length).toBe(ERROR_HINT_MAX_CHARS);
    expect(emojiOverlong.endsWith("…")).toBe(true);
    expect(emojiOverlong).toBe(`${"😀".repeat(ERROR_HINT_MAX_CHARS - 1)}…`);
    expect(emojiOverlong.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g, "")).not.toMatch(
      /[\uD800-\uDFFF]/,
    );

    // buildErrorPayload strips stack recursively (including inside arrays), omits empty details,
    // and sanitizes/redacts details.nextHint.
    const stackOnly = buildErrorPayload({
      code: "ERR_INTERNAL",
      message: "boom",
      details: { stack: "Error: boom\n    at secret (/srv/x.ts:1:1)" },
    });
    expect(stackOnly.details).toBeUndefined();
    expect(JSON.stringify(stackOnly)).not.toContain("secret (/srv/x.ts");

    const arrayStack = buildErrorPayload({
      code: "ERR_VERIFY_FAILED",
      message: "failed",
      details: {
        items: [{ ok: false, stack: "Error: inner\n    at inner (/a.ts:9:9)" }],
        nextHint: "Retry without token=leak999\n    at helper (/b.ts:2:3)",
      },
    });
    expect(arrayStack.hint).toBe("Retry without token=[REDACTED]");
    expect(arrayStack.details?.items).toEqual([{ ok: false }]);
    expect(JSON.stringify(arrayStack)).not.toContain("leak999");
    expect(JSON.stringify(arrayStack)).not.toContain("at helper");
    expect(JSON.stringify(arrayStack)).not.toContain("at inner");

    // Stack/control/whitespace-only details.nextHint is removed, empty details omitted, and fallback hint used.
    const emptyNextHintOnly = buildErrorPayload({
      code: "ERR_NOT_FOUND",
      message: "missing",
      details: { nextHint: "   \n    at onlyFrame (/srv/only.ts:1:2)\nStack: Error: x\u0007   " },
    });
    expect(emptyNextHintOnly.details).toBeUndefined();
    expect(emptyNextHintOnly.hint).toBe(DEFAULT_ERROR_REMEDIATION.ERR_NOT_FOUND.hint);
    expect(JSON.stringify(emptyNextHintOnly)).not.toContain("onlyFrame");

    // Explicit input.hint wins while details.nextHint is still sanitized (and nested/array nextHint too).
    const explicitOverride = buildErrorPayload({
      code: "ERR_VERIFY_FAILED",
      message: "failed",
      hint: "Fix caller input",
      details: {
        nextHint: "Avoid Bearer explicit-override-secret\n    at override (/srv/o.ts:3:4)",
        nested: {
          nextHint: "Use password=nested-secret at fn (/srv/n.ts:5:6)",
          emptyWrap: { nextHint: "   at dropMe (/srv/d.ts:7:8)" },
        },
        items: [
          { nextHint: "No api_key=array-secret" },
          { nextHint: "   \n\t  " },
        ],
      },
    });
    expect(explicitOverride.hint).toBe("Fix caller input");
    const overrideDetails = explicitOverride.details as Record<string, unknown>;
    expect(overrideDetails.nextHint).toBe("Avoid Bearer [REDACTED]");
    expect(overrideDetails.nested).toEqual({
      nextHint: "Use password=[REDACTED]",
      emptyWrap: {},
    });
    expect(overrideDetails.items).toEqual([{ nextHint: "No api_key=[REDACTED]" }, {}]);
    const serializedOverride = JSON.stringify(explicitOverride);
    expect(serializedOverride).not.toContain("explicit-override-secret");
    expect(serializedOverride).not.toContain("nested-secret");
    expect(serializedOverride).not.toContain("array-secret");
    expect(serializedOverride).not.toContain("at override");
    expect(serializedOverride).not.toContain("at fn");
    expect(serializedOverride).not.toContain("dropMe");

    // Whitespace-only explicit hint falls back to the sanitized details.nextHint payload hint.
    const whitespaceHintFallback = buildErrorPayload({
      code: "ERR_VERIFY_FAILED",
      message: "failed",
      hint: "   \n\t ",
      details: { nextHint: "Use payload hint token=payload-leak" },
    });
    expect(whitespaceHintFallback.hint).toBe("Use payload hint token=[REDACTED]");
    expect(whitespaceHintFallback.hint.endsWith("…")).toBe(false);
    expect(JSON.stringify(whitespaceHintFallback)).not.toContain("payload-leak");

    // Overlong details.nextHint is truncated cleanly in both payload.hint and payload.details.nextHint.
    const longDetailsHint = buildErrorPayload({
      code: "ERR_INVALID_STATE",
      message: "bad state",
      details: { nextHint: `token=long-leak ${"word ".repeat(150)}` },
    });
    expect(longDetailsHint.hint.length).toBeLessThanOrEqual(ERROR_HINT_MAX_CHARS);
    expect(longDetailsHint.hint.endsWith("…")).toBe(true);
    expect(longDetailsHint.details?.nextHint).toBe(longDetailsHint.hint);
    expect(JSON.stringify(longDetailsHint)).not.toContain("long-leak");
  });
});
