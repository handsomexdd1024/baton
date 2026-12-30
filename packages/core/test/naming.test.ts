import { describe, expect, it } from "vitest";
import {
  DEFAULT_EN_DISPLAY_NAME_CODEPOINTS,
  DEFAULT_ZH_DISPLAY_NAME_CODEPOINTS,
  MAX_CUSTOM_DISPLAY_NAME_CODEPOINTS,
  codePointLength,
  deriveRunDisplayName,
  normalizeCustomDisplayName,
  sliceByCodePoints,
} from "../src/machine/naming.js";

function hasLoneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

describe("normalizeCustomDisplayName", () => {
  it("returns null for empty, whitespace-only, control-only, and nullish values", () => {
    expect(normalizeCustomDisplayName(undefined)).toBeNull();
    expect(normalizeCustomDisplayName(null)).toBeNull();
    expect(normalizeCustomDisplayName("")).toBeNull();
    expect(normalizeCustomDisplayName("   \t\r\n  ")).toBeNull();
    expect(normalizeCustomDisplayName("\u0000\u0007\u001f")).toBeNull();
  });

  it("collapses whitespace and strips control characters cleanly", () => {
    expect(normalizeCustomDisplayName("  My\n\tCustom   Team\r\nName  ")).toBe(
      "My Custom Team Name",
    );
    expect(normalizeCustomDisplayName("中文\u3000\u0007命名\n测试")).toBe("中文 命名 测试");
  });

  it("truncates safely by Unicode code points without splitting emoji surrogate pairs", () => {
    const emojis = "🚀".repeat(MAX_CUSTOM_DISPLAY_NAME_CODEPOINTS + 10);
    const normalized = normalizeCustomDisplayName(emojis)!;
    expect(codePointLength(normalized)).toBe(MAX_CUSTOM_DISPLAY_NAME_CODEPOINTS);
    expect(normalized.endsWith("…")).toBe(true);
    expect(hasLoneSurrogate(normalized)).toBe(false);

    const exact = "a".repeat(MAX_CUSTOM_DISPLAY_NAME_CODEPOINTS);
    expect(normalizeCustomDisplayName(exact)).toBe(exact);

    const sliced = sliceByCodePoints("A🚀B𠮷C", 4);
    expect(sliced).toBe("A🚀B𠮷");
    expect(hasLoneSurrogate(sliced)).toBe(false);
    expect(sliceByCodePoints("abc", 0)).toBe("");
  });
});

describe("deriveRunDisplayName", () => {
  it("always preserves explicit customName without overriding or adding mode suffix", () => {
    expect(
      deriveRunDisplayName({
        customName: "  Release v1.1 Hotfix  ",
        title: "Different Brief Title",
        goal: "Refactor everything across the repo",
        teamName: "Default Team",
        mode: "contract",
        language: "en",
      }),
    ).toBe("Release v1.1 Hotfix");

    expect(
      deriveRunDisplayName({
        customName: "我的专属运行名称",
        goal: "实现全新的登录流程并补充端到端回归测试",
        teamName: "默认团队",
        mode: "team",
        language: "zh",
      }),
    ).toBe("我的专属运行名称");
  });

  it("falls back smoothly to normalized teamName when title and goal are empty", () => {
    expect(
      deriveRunDisplayName({
        teamName: "  agy-team  ",
        mode: "contract",
        language: "en",
      }),
    ).toBe("agy-team");

    expect(
      deriveRunDisplayName({
        goal: "   \n\t  ",
        title: "",
        teamName: "默认研发团队",
        mode: "team",
        language: "zh",
      }),
    ).toBe("默认研发团队");

    expect(deriveRunDisplayName({ teamName: "   " })).toBe("Run");
  });

  it("derives concise deterministic Chinese names from goals and strips markdown/lead-ins", () => {
    const first = deriveRunDisplayName({
      goal: "- [ ] 请帮我修复登录接口超时重试问题。并补充完整的单元测试和监控指标。",
      teamName: "agy-team",
      mode: "contract",
      language: "zh",
    });
    const second = deriveRunDisplayName({
      goal: "- [ ] 请帮我修复登录接口超时重试问题。并补充完整的单元测试和监控指标。",
      teamName: "agy-team",
      mode: "contract",
      language: "zh",
    });
    expect(first).toBe(second);
    expect(first).toBe("修复登录接口超时重试问题 · L3");
    expect(codePointLength(first)).toBeLessThanOrEqual(DEFAULT_ZH_DISPLAY_NAME_CODEPOINTS);
  });

  it("derives concise English names with word-boundary truncation and respects mode badges", () => {
    const name = deriveRunDisplayName({
      goal: "Goal: Please help me implement deterministic prefix cache keepalive timers with full unit tests and documentation.",
      teamName: "core-team",
      mode: "team",
      language: "en",
    });
    expect(name.endsWith(" · L2")).toBe(true);
    expect(name.startsWith("implement deterministic")).toBe(true);
    expect(codePointLength(name)).toBeLessThanOrEqual(DEFAULT_EN_DISPLAY_NAME_CODEPOINTS);
    expect(name).toContain("…");

    const delegation = deriveRunDisplayName({
      title: "`Fix inbox folding`",
      goal: "Longer goal that should not override the concise title",
      teamName: "core-team",
      mode: "delegation",
      language: "en",
    });
    expect(delegation).toBe("Fix inbox folding · L1");

    const directMode = deriveRunDisplayName({
      title: "Quick lint cleanup",
      teamName: "core-team",
      mode: "none",
      language: "en",
    });
    expect(directMode).toBe("Quick lint cleanup");
  });

  it("handles emoji, CJK extension characters, and tiny maxLength without lone surrogates", () => {
    const input = {
      goal: "🚀🔥✨ 构建超长目标名称𠮷𠀀测试边界截断能力确保不拆分代理对",
      teamName: "fallback",
      mode: "contract" as const,
      language: "zh" as const,
      maxLength: 14,
    };
    const result = deriveRunDisplayName(input);
    expect(codePointLength(result)).toBeLessThanOrEqual(14);
    expect(hasLoneSurrogate(result)).toBe(false);
    expect(result.endsWith(" · L3")).toBe(true);

    // Tiny budget drops mode suffix cleanly instead of overflowing.
    const tiny = deriveRunDisplayName({
      goal: "🚀🔥✨🎯💯",
      teamName: "fallback",
      mode: "contract",
      maxLength: 3,
    });
    expect(codePointLength(tiny)).toBe(3);
    expect(tiny).toBe("🚀🔥…");
    expect(hasLoneSurrogate(tiny)).toBe(false);

    const minOne = deriveRunDisplayName({
      goal: "🚀🔥",
      teamName: "fallback",
      maxLength: 1,
    });
    expect(minOne).toBe("…");
  });

  it("auto-detects language and preserves technical versions like v1.1 inside clauses", () => {
    const enDetected = deriveRunDisplayName({
      title: "Ship v1.1 keepalive guardrails. Update docs later.",
      teamName: "team-a",
    });
    expect(enDetected).toBe("Ship v1.1 keepalive guardrails");

    const zhDetected = deriveRunDisplayName({
      goal: "目标：完成 v1.1 目标自动取名核心模块；稍后接入界面。",
      teamName: "team-a",
    });
    expect(zhDetected).toBe("完成 v1.1 目标自动取名核心模块");
  });

  it("preserves Chinese words starting with 请, hyphenated English terms, and dunder identifiers (F-01)", () => {
    expect(
      deriveRunDisplayName({
        goal: "请求超时重试优化",
        teamName: "agy-team",
        mode: "contract",
        language: "zh",
      }),
    ).toBe("请求超时重试优化 · L3");

    expect(
      deriveRunDisplayName({
        goal: "请假审批流改造",
        teamName: "agy-team",
        mode: "team",
        language: "zh",
      }),
    ).toBe("请假审批流改造 · L2");

    expect(
      deriveRunDisplayName({
        goal: "请教专家确认方案",
        teamName: "agy-team",
        mode: "team",
        language: "zh",
      }),
    ).toBe("请教专家确认方案 · L2");

    expect(
      deriveRunDisplayName({
        goal: "brief-confirm gate regression fix",
        teamName: "agy-team",
        mode: "contract",
        language: "en",
      }),
    ).toBe("brief-confirm gate regression… · L3");

    expect(
      deriveRunDisplayName({
        goal: "brief-confirm gate regression fix",
        teamName: "agy-team",
        mode: "contract",
        language: "en",
        maxLength: 40,
      }),
    ).toBe("brief-confirm gate regression fix · L3");

    expect(
      deriveRunDisplayName({
        goal: "task-123: fix auth timeout",
        teamName: "agy-team",
        mode: "contract",
        language: "en",
      }),
    ).toBe("task-123: fix auth timeout · L3");

    expect(
      deriveRunDisplayName({
        goal: "goal-driven planner refactor",
        teamName: "agy-team",
        mode: "team",
        language: "en",
      }),
    ).toBe("goal-driven planner refactor · L2");

    expect(
      deriveRunDisplayName({
        goal: "Task - fix auth timeout",
        teamName: "agy-team",
        mode: "contract",
        language: "en",
      }),
    ).toBe("fix auth timeout · L3");

    expect(
      deriveRunDisplayName({
        goal: "Fix __tests__ runner flakiness",
        teamName: "agy-team",
        mode: "team",
        language: "en",
      }),
    ).toBe("Fix __tests__ runner flakiness · L2");

    expect(
      deriveRunDisplayName({
        title: "__tests__",
        teamName: "agy-team",
        mode: "team",
        language: "en",
      }),
    ).toBe("__tests__ · L2");

    expect(
      deriveRunDisplayName({
        goal: "Use __bold emphasis__ in docs",
        teamName: "agy-team",
        mode: "team",
        language: "en",
      }),
    ).toBe("Use bold emphasis in docs · L2");
  });

  it("falls back to teamName on lead-in-only input and is idempotent on suffixed titles (F-01)", () => {
    expect(
      deriveRunDisplayName({
        goal: "Goal:",
        teamName: "agy-team",
        mode: "team",
        language: "en",
      }),
    ).toBe("agy-team");

    expect(
      deriveRunDisplayName({
        goal: "目标：",
        teamName: "默认团队",
        mode: "contract",
        language: "zh",
      }),
    ).toBe("默认团队");

    expect(
      deriveRunDisplayName({
        goal: "请帮我",
        teamName: "默认团队",
        mode: "contract",
        language: "zh",
      }),
    ).toBe("默认团队");

    const once = deriveRunDisplayName({
      goal: "修复登录接口超时重试问题",
      teamName: "agy-team",
      mode: "contract",
      language: "zh",
    });
    expect(once).toBe("修复登录接口超时重试问题 · L3");

    const twice = deriveRunDisplayName({
      title: once,
      teamName: "agy-team",
      mode: "contract",
      language: "zh",
    });
    expect(twice).toBe("修复登录接口超时重试问题 · L3");

    expect(
      deriveRunDisplayName({
        title: "修复登录接口超时重试问题 · L3 · L2",
        teamName: "agy-team",
        mode: "contract",
        language: "zh",
      }),
    ).toBe("修复登录接口超时重试问题 · L3");

    expect(
      deriveRunDisplayName({
        title: " · L3",
        teamName: "agy-team",
        mode: "contract",
        language: "en",
      }),
    ).toBe("agy-team");
  });
});
