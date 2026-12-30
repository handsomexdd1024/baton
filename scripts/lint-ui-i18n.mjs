import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import ts from "typescript";

const root = process.cwd();
const CJK_PATTERN = /[\u4e00-\u9fff]/;
const SOURCE_EXT = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const JSX_EXT = /\.(tsx|jsx)$/;

const DEFAULT_TARGETS = [
  "packages/paseo-plugin/client",
  "packages/paseo-plugin/index.client.tsx",
];

function normalizeRel(filePath) {
  return path.relative(root, filePath).split(path.sep).join("/");
}

function isExcluded(filePath) {
  const rel = normalizeRel(filePath);
  if (rel.endsWith("packages/paseo-plugin/client/i18n.ts") || rel.endsWith("client/i18n.ts")) {
    return true;
  }
  if (/\.test\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/.test(rel)) return true;
  if (/\.spec\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/.test(rel)) return true;
  if (/\.fixture\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/.test(rel)) return true;
  if (/(^|\/)(test|tests|fixtures|__fixtures__|__tests__)\//.test(rel)) return true;
  return false;
}

function collectFiles(targetPath, missingPaths) {
  const resolved = path.isAbsolute(targetPath)
    ? targetPath
    : path.resolve(root, targetPath);
  if (!existsSync(resolved)) {
    missingPaths.push(targetPath);
    return [];
  }
  const st = statSync(resolved);
  if (st.isFile()) {
    return SOURCE_EXT.test(resolved) ? [resolved] : [];
  }
  if (!st.isDirectory()) return [];
  const results = [];
  for (const entry of readdirSync(resolved)) {
    const full = path.join(resolved, entry);
    const childStat = statSync(full);
    if (childStat.isDirectory()) {
      results.push(...collectFiles(full, missingPaths));
    } else if (SOURCE_EXT.test(entry)) {
      results.push(full);
    }
  }
  return results;
}

function scriptKindForFile(filePath) {
  if (JSX_EXT.test(filePath)) return ts.ScriptKind.TSX;
  if (/\.(js|mjs|cjs)$/.test(filePath)) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

/**
 * Strip only true JS/TS/JSX single-line and multi-line comments using
 * TypeScript's own parser AST (`ts.createSourceFile` with `ScriptKind.TSX` for
 * `.tsx`/`.jsx` and `ScriptKind.TS`/`JS` otherwise).
 *
 * This accurately preserves:
 * - Comments inside template literal `${ ... }` interpolations (stripped)
 * - Nested template literals containing `/*` or `//` (not misparsed as comments)
 * - Regex literals containing `//` or `/*` (not misparsed as comments)
 * - JSX text with apostrophes like `<Text>Don't fail</Text>`
 * - Exact line numbers (newlines inside stripped comments are preserved)
 */
function stripCommentsPreservingLines(source, filePath = "file.tsx") {
  const sourceFile = ts.createSourceFile(
    filePath,
    source,
    ts.ScriptTarget.Latest,
    false,
    scriptKindForFile(filePath),
  );

  const rangeMap = new Map();
  const jsxTextSpans = [];
  const addRanges = (ranges) => {
    if (!ranges) return;
    for (const r of ranges) {
      if (!rangeMap.has(r.pos)) {
        rangeMap.set(r.pos, r.end);
      } else if (r.end > rangeMap.get(r.pos)) {
        rangeMap.set(r.pos, r.end);
      }
    }
  };

  const visit = (node) => {
    if (node.kind === ts.SyntaxKind.JsxText) {
      jsxTextSpans.push({ pos: node.pos, end: node.end });
    }
    addRanges(ts.getLeadingCommentRanges(source, node.pos));
    addRanges(ts.getTrailingCommentRanges(source, node.end));
    const children = node.getChildren(sourceFile);
    for (const child of children) {
      visit(child);
    }
  };
  visit(sourceFile);

  if (rangeMap.size === 0) return source;

  const isInsideJsxText = (pos) =>
    jsxTextSpans.some((span) => pos >= span.pos && pos < span.end);

  const ranges = [...rangeMap.entries()]
    .map(([pos, end]) => ({ pos, end }))
    .filter((r) => !isInsideJsxText(r.pos))
    .sort((a, b) => a.pos - b.pos);

  if (ranges.length === 0) return source;

  let out = "";
  let cursor = 0;
  for (const { pos, end } of ranges) {
    if (pos < cursor) continue;
    out += source.slice(cursor, pos);
    const commentText = source.slice(pos, end);
    // Preserve newline characters so reported line numbers always match the original file.
    out += commentText.replace(/[^\n]/g, " ");
    cursor = end;
  }
  out += source.slice(cursor);
  return out;
}

const args = process.argv.slice(2).filter((arg) => arg.length > 0);
const hasExplicitTargets = args.length > 0;
const targets = hasExplicitTargets ? args : DEFAULT_TARGETS;
const missingPaths = [];
const files = [...new Set(targets.flatMap((target) => collectFiles(target, missingPaths)))].filter(
  (f) => !isExcluded(f),
);

if (hasExplicitTargets && missingPaths.length > 0) {
  for (const missing of missingPaths) {
    console.error(`[lint:ui-i18n] Target path does not exist: ${missing}`);
  }
  process.exit(1);
}

const violations = [];
for (const file of files) {
  const raw = readFileSync(file, "utf8");
  const stripped = stripCommentsPreservingLines(raw, file);
  const lines = stripped.split("\n");
  for (let idx = 0; idx < lines.length; idx += 1) {
    if (CJK_PATTERN.test(lines[idx])) {
      violations.push({
        file: normalizeRel(file),
        line: idx + 1,
        text: lines[idx].trim(),
      });
    }
  }
}

if (violations.length > 0) {
  for (const v of violations) {
    console.error(`[lint:ui-i18n] ${v.file}:${v.line}: ${v.text}`);
  }
  console.error(`UI i18n check failed (${violations.length} hardcoded CJK line(s)).`);
  process.exit(1);
}

console.log(`UI i18n check passed (0 violations across ${files.length} file(s)).`);
