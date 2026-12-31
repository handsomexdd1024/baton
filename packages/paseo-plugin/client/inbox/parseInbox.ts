/**
 * Pure, synchronous parser for the Captain inbox batch XML emitted by
 * `formatCaptainInboxBatch`. It never keeps or returns the raw XML and is
 * designed to stay linear on adversarial input (no unbounded regexes).
 */

export const ORCH_INBOX_KIND = "orch-inbox" as const;
export const ORCH_INBOX_VERSION = 1 as const;
export const ORCH_INBOX_PREFIX = "<orchestrator_inbox";
export const MAX_ENTRIES_PER_SECTION = 12;
export const MAX_ENTRY_TEXT_CHARS = 400;
export const MAX_RAW_SCAN_CHARS = 65536;

const MAX_ID_CHARS = 256;
const MAX_KIND_CHARS = 64;
const MAX_ROLE_CHARS = 64;
const MAX_TASK_ID_CHARS = 128;
const MAX_REF_CHARS = 128;
export const MAX_REFS_PER_ENTRY = 24;
export const MAX_KEEPALIVE_GROUP_ENTRIES = 24;
export const MAX_KEEPALIVE_ACK_CHARS = 120;

const ROOT_CLOSE = "</orchestrator_inbox>";

export type InboxKind = "batch" | "keepalive";

export interface KeepaliveMeta {
  elapsedMs: number | null;
  diffLines: number | null;
  diffBytes: number | null;
  activeLeases: number | null;
  timestampMs: number | null;
}

export interface InboxEntry {
  seq: number | null;
  kind: string;
  role: string | null;
  taskId: string | null;
  leaseEpoch: number | null;
  refs: string[];
  text: string;
  fullText?: string;
}

export interface InboxOverflow {
  remaining: number;
  hint: string;
}

export interface ParsedInboxBatch {
  batchId: string | null;
  batchSize: number | null;
  runId: string | null;
  kernelEvents: InboxEntry[];
  memberReports: InboxEntry[];
  progressItems: InboxEntry[];
  progressCount: number | null;
  hasDirective: boolean;
  overflow: InboxOverflow | null;
  complete: boolean;
  truncated: boolean;
  rawChars: number;
  inboxKind: InboxKind;
  actionRequired: boolean;
  keepaliveMeta: KeepaliveMeta | null;
}

/**
 * Guardrail check: only complete, parse-clean keepalive batches with
 * `action_required="false"` and zero kernel events / member reports qualify
 * for compact keepalive bar rendering and consecutive folding.
 */
export function isPureKeepaliveBatch(data: {
  inboxKind?: string;
  actionRequired?: boolean;
  parseFailed?: boolean;
  complete?: boolean;
  kernelEvents?: readonly unknown[];
  memberReports?: readonly unknown[];
}): boolean {
  return (
    !data.parseFailed &&
    data.complete === true &&
    data.inboxKind === "keepalive" &&
    data.actionRequired === false &&
    (data.kernelEvents?.length ?? 0) === 0 &&
    (data.memberReports?.length ?? 0) === 0
  );
}

function isWhitespace(ch: string | undefined): boolean {
  return ch === " " || ch === "\n" || ch === "\r" || ch === "\t";
}

/** Decode XML entities exactly once in a single left-to-right pass. */
function decodeXmlEntities(input: string): string {
  const firstAmp = input.indexOf("&");
  if (firstAmp < 0) return input;
  let out = input.slice(0, firstAmp);
  let i = firstAmp;
  while (i < input.length) {
    const ch = input[i];
    if (ch !== "&") {
      out += ch;
      i += 1;
      continue;
    }
    const semi = input.indexOf(";", i + 1);
    if (semi < 0 || semi - i > 12) {
      out += "&";
      i += 1;
      continue;
    }
    const body = input.slice(i + 1, semi);
    let replacement: string | null = null;
    if (body === "amp") replacement = "&";
    else if (body === "lt") replacement = "<";
    else if (body === "gt") replacement = ">";
    else if (body === "quot") replacement = '"';
    else if (body === "apos") replacement = "'";
    else if (body.startsWith("#")) {
      const hex = body[1] === "x" || body[1] === "X";
      const digits = hex ? body.slice(2) : body.slice(1);
      let valid = digits.length > 0;
      for (let d = 0; d < digits.length && valid; d += 1) {
        const code = digits.charCodeAt(d);
        const isDigit = code >= 48 && code <= 57;
        const isHex = (code >= 97 && code <= 102) || (code >= 65 && code <= 70);
        if (!(isDigit || (hex && isHex))) valid = false;
      }
      if (valid) {
        const value = Number.parseInt(digits, hex ? 16 : 10);
        if (
          Number.isInteger(value) &&
          value > 0 &&
          value <= 0x10ffff &&
          !(value >= 0xd800 && value <= 0xdfff)
        ) {
          replacement = String.fromCodePoint(value);
        }
      }
    }
    if (replacement !== null) {
      out += replacement;
      i = semi + 1;
    } else {
      out += "&";
      i += 1;
    }
  }
  return out;
}

function parseAttrs(source: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  let i = 0;
  while (i < source.length) {
    while (i < source.length && isWhitespace(source[i])) i += 1;
    if (i >= source.length) break;
    if (source[i] === ">") break;
    const nameStart = i;
    while (
      i < source.length &&
      !isWhitespace(source[i]) &&
      source[i] !== "=" &&
      source[i] !== ">"
    ) {
      i += 1;
    }
    const name = source.slice(nameStart, i);
    if (name.length === 0) {
      i += 1;
      continue;
    }
    while (i < source.length && isWhitespace(source[i])) i += 1;
    if (source[i] !== "=") continue;
    i += 1;
    while (i < source.length && isWhitespace(source[i])) i += 1;
    const quote = source[i];
    let value = "";
    if (quote === '"' || quote === "'") {
      i += 1;
      const start = i;
      while (i < source.length && source[i] !== quote) i += 1;
      value = decodeXmlEntities(source.slice(start, i));
      if (source[i] === quote) i += 1;
    } else {
      const start = i;
      while (
        i < source.length &&
        !isWhitespace(source[i]) &&
        source[i] !== ">"
      ) {
        i += 1;
      }
      value = decodeXmlEntities(source.slice(start, i));
    }
    if (!(name in attrs)) attrs[name] = value;
  }
  return attrs;
}

function parseNonNegativeInt(value: string | undefined): number | null {
  if (value === undefined) return null;
  let start = 0;
  let end = value.length;
  while (start < end && isWhitespace(value[start])) start += 1;
  while (end > start && isWhitespace(value[end - 1])) end -= 1;
  if (start >= end) return null;
  let result = 0;
  for (let i = start; i < end; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 48 || code > 57) return null;
    result = result * 10 + (code - 48);
    if (result > Number.MAX_SAFE_INTEGER) return null;
  }
  return result;
}

function capText(
  raw: string,
  maxChars: number,
): { text: string; truncated: boolean } {
  if (raw.length <= maxChars) return { text: raw, truncated: false };
  if (maxChars <= 1) return { text: "…".slice(0, maxChars), truncated: true };
  return { text: `${raw.slice(0, maxChars - 1)}…`, truncated: true };
}

function capString(value: string | undefined, maxChars: number): string {
  if (value === undefined) return "";
  return value.length <= maxChars ? value : value.slice(0, maxChars);
}

function capNullableString(
  value: string | undefined,
  maxChars: number,
): string | null {
  if (value === undefined) return null;
  const capped = capString(value, maxChars);
  return capped.length > 0 ? capped : null;
}

/** Find `<tagName` (with a delimiter after the name) starting from `from`. */
function findOpenTag(source: string, tagName: string, from: number): number {
  const needle = `<${tagName}`;
  let pos = source.indexOf(needle, from);
  while (pos >= 0) {
    const next = source[pos + needle.length];
    if (
      next === undefined ||
      next === ">" ||
      isWhitespace(next) ||
      next === "/"
    ) {
      return pos;
    }
    pos = source.indexOf(needle, pos + 1);
  }
  return -1;
}

function makeEntry(
  attrs: Record<string, string>,
  text: string,
  fullText = text,
): InboxEntry {
  const seq = parseNonNegativeInt(attrs.seq);
  const leaseRaw = parseNonNegativeInt(attrs.leaseEpoch);
  const refsSource = attrs.refs;
  const refs: string[] = [];
  if (refsSource !== undefined) {
    for (const part of refsSource.split(",")) {
      const trimmed = part.trim();
      if (trimmed.length === 0) continue;
      refs.push(capString(trimmed, MAX_REF_CHARS));
      if (refs.length >= MAX_REFS_PER_ENTRY) break;
    }
  }
  return {
    seq,
    kind: capString(attrs.kind, MAX_KIND_CHARS),
    role: capNullableString(attrs.role, MAX_ROLE_CHARS),
    taskId: capNullableString(attrs.taskId, MAX_TASK_ID_CHARS),
    leaseEpoch: leaseRaw !== null && leaseRaw > 0 ? leaseRaw : null,
    refs,
    text,
    fullText,
  };
}

interface SectionState {
  truncated: boolean;
  complete: boolean;
}

function parseSectionEntries(
  section: string,
  itemTag: string,
  out: InboxEntry[],
  state: SectionState,
): void {
  const closeNeedle = `</${itemTag}>`;
  let cursor = 0;
  let parsed = 0;
  while (cursor < section.length && parsed < MAX_ENTRIES_PER_SECTION) {
    const open = findOpenTag(section, itemTag, cursor);
    if (open < 0) break;
    const openEnd = section.indexOf(">", open + itemTag.length + 1);
    if (openEnd < 0) {
      state.truncated = true;
      state.complete = false;
      break;
    }
    if (section[openEnd - 1] === "/") {
      cursor = openEnd + 1;
      continue;
    }
    const close = section.indexOf(closeNeedle, openEnd + 1);
    if (close < 0) {
      state.truncated = true;
      state.complete = false;
      break;
    }
    const attrs = parseAttrs(
      section.slice(open + itemTag.length + 1, openEnd),
    );
    const decoded = decodeXmlEntities(section.slice(openEnd + 1, close));
    const capped = capText(decoded, MAX_ENTRY_TEXT_CHARS);
    if (capped.truncated) state.truncated = true;
    out.push(makeEntry(attrs, capped.text, decoded));
    parsed += 1;
    cursor = close + closeNeedle.length;
  }
  if (
    parsed >= MAX_ENTRIES_PER_SECTION &&
    findOpenTag(section, itemTag, cursor) >= 0
  ) {
    state.truncated = true;
  }
}

type SectionTarget =
  | "kernelEvents"
  | "memberReports"
  | "progressItems";

function parseSection(
  body: string,
  sectionTag: string,
  itemTag: string,
  out: InboxEntry[],
  state: SectionState,
): { count: number | null } {
  const open = findOpenTag(body, sectionTag, 0);
  if (open < 0) return { count: null };
  const openEnd = body.indexOf(">", open + sectionTag.length + 1);
  if (openEnd < 0) {
    state.truncated = true;
    state.complete = false;
    return { count: null };
  }
  const openAttrs = parseAttrs(
    body.slice(open + sectionTag.length + 1, openEnd),
  );
  const closeNeedle = `</${sectionTag}>`;
  const close = body.indexOf(closeNeedle, openEnd + 1);
  if (close < 0) {
    state.truncated = true;
    state.complete = false;
  }
  const sectionEnd = close >= 0 ? close : body.length;
  parseSectionEntries(body.slice(openEnd + 1, sectionEnd), itemTag, out, state);
  return { count: parseNonNegativeInt(openAttrs.count) };
}

function parseKeepaliveMetaFromAttrs(
  attrs: Record<string, string>,
): KeepaliveMeta | null {
  const elapsedMs = parseNonNegativeInt(
    attrs.elapsed_ms ??
      attrs.elapsedMs ??
      attrs.in_flight_ms ??
      attrs.idle_ms ??
      attrs.idleMs,
  );
  const diffLines = parseNonNegativeInt(attrs.diff_lines ?? attrs.diffLines);
  const diffBytes = parseNonNegativeInt(
    attrs.diff_bytes ??
      attrs.diffBytes ??
      attrs.dirty_bytes ??
      attrs.dirtyBytes,
  );
  const activeLeases = parseNonNegativeInt(
    attrs.active_leases ?? attrs.activeLeases,
  );
  const timestampMs = parseNonNegativeInt(
    attrs.timestamp_ms ??
      attrs.timestampMs ??
      attrs.ts ??
      attrs.timestamp ??
      attrs.at,
  );
  if (
    elapsedMs === null &&
    diffLines === null &&
    diffBytes === null &&
    activeLeases === null &&
    timestampMs === null
  ) {
    return null;
  }
  return {
    elapsedMs,
    diffLines,
    diffBytes,
    activeLeases,
    timestampMs,
  };
}

/**
 * Parse `keepalive_leases` sections with child `lease` entries emitted by
 * `formatCaptainKeepaliveInbox` into bounded `progressItems` and aggregate
 * keepalive metadata (`elapsedSec` -> `elapsedMs`, `dirtyBytes` ->
 * `diffBytes`, `count` -> `activeLeases`).
 */
function parseKeepaliveLeasesSection(
  body: string,
  out: InboxEntry[],
  state: SectionState,
): { count: number | null; meta: KeepaliveMeta | null } {
  const open = findOpenTag(body, "keepalive_leases", 0);
  if (open < 0) return { count: null, meta: null };
  const openEnd = body.indexOf(">", open + "keepalive_leases".length + 1);
  if (openEnd < 0) {
    state.truncated = true;
    state.complete = false;
    return { count: null, meta: null };
  }
  const openAttrs = parseAttrs(
    body.slice(open + "keepalive_leases".length + 1, openEnd),
  );
  const sectionCount = parseNonNegativeInt(openAttrs.count);
  const closeNeedle = "</keepalive_leases>";
  const close = body.indexOf(closeNeedle, openEnd + 1);
  if (close < 0) {
    state.truncated = true;
    state.complete = false;
  }
  const section = body.slice(openEnd + 1, close >= 0 ? close : body.length);
  const itemTag = "lease";
  const itemCloseNeedle = `</${itemTag}>`;
  let cursor = 0;
  let parsed = 0;
  let maxElapsedMs: number | null = null;
  let totalDirtyBytes = 0;
  let hasDirtyBytes = false;

  while (cursor < section.length && out.length < MAX_ENTRIES_PER_SECTION) {
    const itemOpen = findOpenTag(section, itemTag, cursor);
    if (itemOpen < 0) break;
    const itemOpenEnd = section.indexOf(">", itemOpen + itemTag.length + 1);
    if (itemOpenEnd < 0) {
      state.truncated = true;
      state.complete = false;
      break;
    }
    if (section[itemOpenEnd - 1] === "/") {
      cursor = itemOpenEnd + 1;
      continue;
    }
    const itemClose = section.indexOf(itemCloseNeedle, itemOpenEnd + 1);
    if (itemClose < 0) {
      state.truncated = true;
      state.complete = false;
      break;
    }
    const attrs = parseAttrs(
      section.slice(itemOpen + itemTag.length + 1, itemOpenEnd),
    );
    const decoded = decodeXmlEntities(section.slice(itemOpenEnd + 1, itemClose));
    const capped = capText(decoded, MAX_ENTRY_TEXT_CHARS);
    if (capped.truncated) state.truncated = true;
    const entry = makeEntry(
      attrs.kind ? attrs : { ...attrs, kind: "lease" },
      capped.text,
    );
    out.push(entry);

    const elapsedSec = parseNonNegativeInt(attrs.elapsedSec ?? attrs.elapsed_sec);
    if (elapsedSec !== null) {
      const elapsedMs = Math.min(Number.MAX_SAFE_INTEGER, elapsedSec * 1000);
      if (maxElapsedMs === null || elapsedMs > maxElapsedMs) {
        maxElapsedMs = elapsedMs;
      }
    }
    const dirtyBytes = parseNonNegativeInt(
      attrs.dirtyBytes ?? attrs.dirty_bytes ?? attrs.diffBytes ?? attrs.diff_bytes,
    );
    if (dirtyBytes !== null) {
      hasDirtyBytes = true;
      totalDirtyBytes = Math.min(
        Number.MAX_SAFE_INTEGER,
        totalDirtyBytes + dirtyBytes,
      );
    }

    parsed += 1;
    cursor = itemClose + itemCloseNeedle.length;
  }

  if (
    out.length >= MAX_ENTRIES_PER_SECTION &&
    findOpenTag(section, itemTag, cursor) >= 0
  ) {
    state.truncated = true;
  }

  const activeLeases = sectionCount ?? (parsed > 0 ? parsed : null);
  const meta: KeepaliveMeta | null =
    maxElapsedMs !== null || hasDirtyBytes || activeLeases !== null
      ? {
          elapsedMs: maxElapsedMs,
          diffLines: null,
          diffBytes: hasDirtyBytes ? totalDirtyBytes : null,
          activeLeases,
          timestampMs: null,
        }
      : null;

  return { count: sectionCount, meta };
}

function mergeKeepaliveMeta(
  primary: KeepaliveMeta | null,
  secondary: KeepaliveMeta | null,
): KeepaliveMeta | null {
  if (!primary) return secondary;
  if (!secondary) return primary;
  return {
    elapsedMs: primary.elapsedMs ?? secondary.elapsedMs,
    diffLines: primary.diffLines ?? secondary.diffLines,
    diffBytes: primary.diffBytes ?? secondary.diffBytes,
    activeLeases: primary.activeLeases ?? secondary.activeLeases,
    timestampMs: primary.timestampMs ?? secondary.timestampMs,
  };
}

function parseChildTagAttrs(
  body: string,
  tagName: string,
): Record<string, string> | null {
  const open = findOpenTag(body, tagName, 0);
  if (open < 0) return null;
  const openEnd = body.indexOf(">", open + tagName.length + 1);
  if (openEnd < 0) return null;
  const attrEnd = body[openEnd - 1] === "/" ? openEnd - 1 : openEnd;
  return parseAttrs(body.slice(open + tagName.length + 1, attrEnd));
}

function parseInboxKind(value: string | undefined): InboxKind {
  return value?.trim().toLowerCase() === "keepalive" ? "keepalive" : "batch";
}

function parseActionRequired(value: string | undefined): boolean {
  if (value === undefined) return true;
  return value.trim().toLowerCase() !== "false";
}

function parseOverflowTag(body: string): InboxOverflow | null {
  const attrs = parseChildTagAttrs(body, "inbox_overflow");
  if (!attrs) return null;
  const remaining = parseNonNegativeInt(attrs.remaining);
  if (remaining === null || remaining <= 0) return null;
  const capped = capText(attrs.hint ?? "", MAX_ENTRY_TEXT_CHARS);
  return { remaining, hint: capped.text };
}

function emptyBatch(rawChars: number): ParsedInboxBatch {
  return {
    batchId: null,
    batchSize: null,
    runId: null,
    kernelEvents: [],
    memberReports: [],
    progressItems: [],
    progressCount: null,
    hasDirective: false,
    overflow: null,
    complete: false,
    truncated: true,
    rawChars,
    inboxKind: "batch",
    actionRequired: true,
    keepaliveMeta: null,
  };
}

export function isOrchestratorInboxText(raw: string): boolean {
  return typeof raw === "string" && raw.trimStart().startsWith(ORCH_INBOX_PREFIX);
}

function parseInboxInternal(raw: string): ParsedInboxBatch | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trimStart();
  if (!trimmed.startsWith(ORCH_INBOX_PREFIX)) return null;
  const afterPrefix = trimmed.charAt(ORCH_INBOX_PREFIX.length);
  // Reject tag-like names that merely share the prefix (e.g. <orchestrator_inbox_x).
  if (afterPrefix.length > 0) {
    const code = afterPrefix.charCodeAt(0);
    const isNameChar =
      (code >= 48 && code <= 57) ||
      (code >= 65 && code <= 90) ||
      (code >= 97 && code <= 122) ||
      code === 95 ||
      code === 45;
    if (isNameChar) return null;
  }

  const scanLimit = Math.min(raw.length, MAX_RAW_SCAN_CHARS);
  const scan = raw.slice(0, scanLimit);
  const prefixPos = raw.length - trimmed.length;
  const rootTagEnd = scan.indexOf(">", prefixPos + ORCH_INBOX_PREFIX.length);
  const headerEnd =
    rootTagEnd >= 0 ? rootTagEnd : Math.min(scanLimit, raw.length);
  const rootAttrs = parseAttrs(
    scan.slice(prefixPos + ORCH_INBOX_PREFIX.length, headerEnd),
  );
  const batchId = capNullableString(rootAttrs.batch_id, MAX_ID_CHARS);
  const batchSize = parseNonNegativeInt(rootAttrs.batch_size);
  const runId = capNullableString(rootAttrs.run_id, MAX_ID_CHARS);
  const inboxKind = parseInboxKind(rootAttrs.kind);
  const actionRequired = parseActionRequired(rootAttrs.action_required);
  const rootKeepaliveMeta =
    inboxKind === "keepalive" ? parseKeepaliveMetaFromAttrs(rootAttrs) : null;

  const state: SectionState = {
    truncated: raw.length > MAX_RAW_SCAN_CHARS,
    complete: false,
  };

  if (rootTagEnd < 0) {
    state.truncated = true;
    state.complete = false;
    return {
      batchId,
      batchSize,
      runId,
      kernelEvents: [],
      memberReports: [],
      progressItems: [],
      progressCount: null,
      hasDirective: false,
      overflow: null,
      complete: false,
      truncated: true,
      rawChars: scanLimit,
      inboxKind,
      actionRequired,
      keepaliveMeta: rootKeepaliveMeta,
    };
  }

  const closeIdx = scan.indexOf(ROOT_CLOSE, rootTagEnd + 1);
  if (closeIdx < 0) {
    state.truncated = true;
    state.complete = false;
  } else {
    state.complete = !state.truncated;
  }
  const bodyEnd = closeIdx >= 0 ? closeIdx : scan.length;
  const body = scan.slice(rootTagEnd + 1, bodyEnd);

  const kernelEvents: InboxEntry[] = [];
  const memberReports: InboxEntry[] = [];
  const progressItems: InboxEntry[] = [];

  parseSection(body, "kernel_events", "event", kernelEvents, state);
  parseSection(body, "member_reports", "report", memberReports, state);
  const progress = parseSection(
    body,
    "progress_summary",
    "item",
    progressItems,
    state,
  );
  const hasDirective = findOpenTag(body, "handling_directive", 0) >= 0;
  const overflow = parseOverflowTag(body);

  let keepaliveMeta = rootKeepaliveMeta;
  let progressCount = progress.count;
  if (inboxKind === "keepalive") {
    const keepaliveChildAttrs = parseChildTagAttrs(body, "keepalive");
    if (keepaliveChildAttrs) {
      keepaliveMeta = mergeKeepaliveMeta(
        keepaliveMeta,
        parseKeepaliveMetaFromAttrs(keepaliveChildAttrs),
      );
    }
    const heartbeatChildAttrs = parseChildTagAttrs(body, "heartbeat");
    if (heartbeatChildAttrs) {
      keepaliveMeta = mergeKeepaliveMeta(
        keepaliveMeta,
        parseKeepaliveMetaFromAttrs(heartbeatChildAttrs),
      );
    }
    const leases = parseKeepaliveLeasesSection(body, progressItems, state);
    if (leases.meta) {
      keepaliveMeta = mergeKeepaliveMeta(keepaliveMeta, leases.meta);
    }
    if (progressCount === null && leases.count !== null) {
      progressCount = leases.count;
    }
  }

  return {
    batchId,
    batchSize,
    runId,
    kernelEvents,
    memberReports,
    progressItems,
    progressCount,
    hasDirective,
    overflow,
    complete: state.complete,
    truncated: state.truncated,
    rawChars: scanLimit,
    inboxKind,
    actionRequired,
    keepaliveMeta,
  };
}

/**
 * Parse an `<orchestrator_inbox ...>` batch. Returns `null` when the text does
 * not begin with the inbox tag. Malformed or truncated input yields a partial
 * structured batch with `complete: false` and `truncated: true`; this function
 * never throws and never stores the raw XML.
 */
export function parseOrchestratorInbox(raw: string): ParsedInboxBatch | null {
  try {
    return parseInboxInternal(raw);
  } catch {
    if (typeof raw !== "string" || !isOrchestratorInboxText(raw)) return null;
    return emptyBatch(Math.min(raw.length, MAX_RAW_SCAN_CHARS));
  }
}

export type { SectionTarget };
