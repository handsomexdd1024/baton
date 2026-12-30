import type { PromptLanguage, RunMode } from "@baton/protocol";

export const MAX_CUSTOM_DISPLAY_NAME_CODEPOINTS = 64;
export const DEFAULT_ZH_DISPLAY_NAME_CODEPOINTS = 24;
export const DEFAULT_EN_DISPLAY_NAME_CODEPOINTS = 36;
const MIN_SUBJECT_CODEPOINTS_FOR_MODE_SUFFIX = 4;

const CJK_PATTERN = /[\u3400-\u9fff\uf900-\ufaff]/;
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]+/g;
const WHITESPACE_PATTERN = /\s+/g;

const MARKDOWN_LIST_PREFIX_PATTERN =
  /^(?:(?:#{1,6}\s+)|(?:>\s+)|(?:[-*+]\s+(?:\[[ xX]\]\s+)?)|(?:\d+[.)]\s+))+/;

const LEAD_IN_PATTERNS: readonly RegExp[] = [
  /^(?:goal|task|objective|brief|title|summary)(?:\s*[:：]\s*|\s+[-–—]\s+)/i,
  /^(?:目标|任务|需求|标题|简介)\s*[:：]\s*/,
  /^(?:please\s+(?:help\s+me\s+)?|help\s+me\s+|we\s+need\s+to\s+|i\s+want\s+to\s+|can\s+you\s+)/i,
  /^(?:请帮我|请协助我?|帮我|麻烦帮我|麻烦|请(?![求假示教柬客问勿])|我们需要|我想|目标是要|目标是)\s*/,
];

const MODE_SUFFIX_PATTERN = /(?:^|\s+)·\s+L[123](?:\s+·\s+L[123])*$/;

const MODE_BADGE: Readonly<Record<Exclude<RunMode, "none">, string>> = {
  delegation: "L1",
  team: "L2",
  contract: "L3",
};

export interface DeriveRunDisplayNameInput {
  readonly customName?: string | null;
  readonly goal?: string | null;
  readonly title?: string | null;
  readonly teamName: string;
  readonly mode?: RunMode | null;
  readonly language?: PromptLanguage | null;
  readonly maxLength?: number;
}

/** Count Unicode code points (safe for CJK Extension B and emoji surrogate pairs). */
export function codePointLength(input: string): number {
  return Array.from(input).length;
}

/** Slice a string to at most `maxCodePoints` Unicode code points without splitting surrogates. */
export function sliceByCodePoints(input: string, maxCodePoints: number): string {
  if (maxCodePoints <= 0) return "";
  const points = Array.from(input);
  if (points.length <= maxCodePoints) return input;
  return points.slice(0, maxCodePoints).join("");
}

function truncateDisplayText(
  input: string,
  maxCodePoints: number,
  preferWordBoundary: boolean,
): string {
  const limit = Math.max(1, Math.floor(maxCodePoints));
  const points = Array.from(input);
  if (points.length <= limit) return input;
  if (limit === 1) return "…";

  const budget = limit - 1;
  let candidatePoints = points.slice(0, budget);

  if (preferWordBoundary) {
    const rawSlice = candidatePoints.join("");
    const lastSpace = rawSlice.lastIndexOf(" ");
    const minKeep = Math.ceil(budget * 0.6);
    if (lastSpace > 0) {
      const beforeSpace = rawSlice.slice(0, lastSpace).trimEnd();
      if (codePointLength(beforeSpace) >= minKeep) {
        candidatePoints = Array.from(beforeSpace);
      }
    }
  }

  const trimmed = candidatePoints.join("").trimEnd();
  if (trimmed.length === 0) return "…";
  return `${trimmed}…`;
}

function collapseWhitespace(raw: string): string {
  return raw
    .replace(CONTROL_CHAR_PATTERN, " ")
    .replace(WHITESPACE_PATTERN, " ")
    .trim();
}

function stripOuterDecorations(raw: string): string {
  let text = raw.trim();
  // Strip repeated matching outer wrappers (quotes, backticks, markdown emphasis).
  let changed = true;
  while (changed && text.length >= 2) {
    changed = false;
    const wrappers: readonly (readonly [string, string])[] = [
      ["**", "**"],
      ["__", "__"],
      ['"', '"'],
      ["'", "'"],
      ["`", "`"],
      ["“", "”"],
      ["「", "」"],
      ["『", "』"],
      ["《", "》"],
    ];
    for (const [open, close] of wrappers) {
      if (text.startsWith(open) && text.endsWith(close) && text.length > open.length + close.length) {
        const inner = text.slice(open.length, text.length - close.length);
        // Preserve standalone dunder identifiers like "__tests__" or "__init__".
        if (open === "__" && !/\s/.test(inner)) continue;
        text = inner.trim();
        changed = true;
        break;
      }
    }
  }
  return text;
}

function stripInlineMarkdown(raw: string): string {
  return raw
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    // Require token boundaries and internal whitespace so dunder identifiers like "__tests__" stay intact.
    .replace(
      /(^|[\s([{"'“「『《])__([^_]*\s+[^_]*)__(?=$|[\s.,!?;:)\]}"'”」』》])/g,
      "$1$2",
    )
    .replace(/`([^`]+)`/g, "$1");
}

function pickFirstMeaningfulLine(raw: string): string {
  const lines = raw.split(/\r?\n/);
  for (const line of lines) {
    const cleaned = line
      .replace(CONTROL_CHAR_PATTERN, " ")
      .trim()
      .replace(MARKDOWN_LIST_PREFIX_PATTERN, "")
      .trim();
    if (cleaned.length > 0 && cleaned !== "---" && cleaned !== "***") {
      return cleaned;
    }
  }
  return "";
}

function stripLeadIn(raw: string): string {
  let text = raw.trim();
  let changed = true;
  while (changed && text.length > 0) {
    changed = false;
    for (const pattern of LEAD_IN_PATTERNS) {
      const next = text.replace(pattern, "").trim();
      if (next !== text) {
        text = next;
        changed = true;
        break;
      }
    }
  }
  return text;
}

function extractFirstClause(raw: string, language: PromptLanguage): string {
  const minClausePoints = language === "zh" ? 4 : 8;
  // Split at CJK terminal/clause punctuation or ASCII sentence punctuation followed by whitespace/end.
  const zhBoundary = raw.search(/[。！？；]/);
  const asciiBoundary = raw.search(/[.!?;](?:\s+|$)/);

  let cut = -1;
  if (zhBoundary >= 0 && asciiBoundary >= 0) {
    cut = Math.min(zhBoundary, asciiBoundary);
  } else if (zhBoundary >= 0) {
    cut = zhBoundary;
  } else if (asciiBoundary >= 0) {
    cut = asciiBoundary;
  }

  if (cut >= 0) {
    const candidate = raw.slice(0, cut).trim();
    if (codePointLength(candidate) >= minClausePoints) {
      return candidate;
    }
  }

  // Also strip trailing sentence punctuation when keeping the full line.
  return raw.replace(/[。！？；.!?;]+$/, "").trim();
}

function detectLanguage(text: string, preferred?: PromptLanguage | null): PromptLanguage {
  if (preferred === "zh" || preferred === "en") return preferred;
  return CJK_PATTERN.test(text) ? "zh" : "en";
}

function cleanSemanticSource(raw: string | null | undefined, preferred?: PromptLanguage | null): string | null {
  if (typeof raw !== "string") return null;
  const firstLine = pickFirstMeaningfulLine(raw);
  if (firstLine.length === 0) return null;
  const normalized = collapseWhitespace(stripInlineMarkdown(stripOuterDecorations(firstLine)));
  if (normalized.length === 0) return null;
  const withoutLeadIn = stripOuterDecorations(stripLeadIn(normalized));
  if (withoutLeadIn.length === 0) return null;
  const candidate = withoutLeadIn;
  const language = detectLanguage(candidate, preferred);
  const clause = collapseWhitespace(extractFirstClause(candidate, language));
  return clause.length > 0 ? clause : null;
}

/**
 * Normalize a user-supplied custom display name. Returns `null` when absent or
 * blank after stripping control characters and collapsing whitespace; truncates
 * safely by Unicode code points when exceeding `maxCodePoints`.
 */
export function normalizeCustomDisplayName(
  raw?: string | null,
  maxCodePoints = MAX_CUSTOM_DISPLAY_NAME_CODEPOINTS,
): string | null {
  if (typeof raw !== "string") return null;
  const normalized = collapseWhitespace(raw);
  if (normalized.length === 0) return null;
  const limit = Number.isFinite(maxCodePoints)
    ? Math.max(1, Math.floor(maxCodePoints))
    : MAX_CUSTOM_DISPLAY_NAME_CODEPOINTS;
  return truncateDisplayText(normalized, limit, !CJK_PATTERN.test(normalized));
}

/**
 * Deterministically derive a concise, readable, code-point-safe display name
 * for a Run / Team from optional custom override, brief title, goal text,
 * fallback team name, collaboration mode, and language.
 *
 * Precedence:
 * 1. Explicit `customName` (never overwritten by auto-naming).
 * 2. Cleaned `title` or first meaningful clause of `goal` (with optional compact
 *    topology badge `· L1` / `· L2` / `· L3` when `mode` is active and fits).
 * 3. Smooth fallback to normalized `teamName` (or `"Run"` if blank).
 */
export function deriveRunDisplayName(input: DeriveRunDisplayNameInput): string {
  const explicit = normalizeCustomDisplayName(input.customName);
  if (explicit !== null) return explicit;

  const fallbackTeam = normalizeCustomDisplayName(input.teamName) ?? "Run";
  const semantic =
    cleanSemanticSource(input.title, input.language) ??
    cleanSemanticSource(input.goal, input.language);

  if (semantic === null) return fallbackTeam;

  const language = detectLanguage(semantic, input.language);
  const defaultLimit =
    language === "zh"
      ? DEFAULT_ZH_DISPLAY_NAME_CODEPOINTS
      : DEFAULT_EN_DISPLAY_NAME_CODEPOINTS;
  const maxLength =
    typeof input.maxLength === "number" && Number.isFinite(input.maxLength)
      ? Math.max(1, Math.floor(input.maxLength))
      : defaultLimit;

  const modeBadge =
    input.mode && input.mode !== "none" ? MODE_BADGE[input.mode] : null;
  const suffix = modeBadge ? ` · ${modeBadge}` : "";
  const subjectSource = modeBadge
    ? semantic.replace(MODE_SUFFIX_PATTERN, "").trim()
    : semantic;
  if (subjectSource.length === 0) return fallbackTeam;
  const suffixPoints = codePointLength(suffix);

  if (suffixPoints > 0 && maxLength >= suffixPoints + MIN_SUBJECT_CODEPOINTS_FOR_MODE_SUFFIX) {
    const subjectBudget = maxLength - suffixPoints;
    const subject = truncateDisplayText(
      subjectSource,
      subjectBudget,
      language === "en" && !CJK_PATTERN.test(subjectSource),
    );
    return `${subject}${suffix}`;
  }

  return truncateDisplayText(
    subjectSource,
    maxLength,
    language === "en" && !CJK_PATTERN.test(subjectSource),
  );
}
