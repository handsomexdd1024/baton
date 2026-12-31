import type { InboxEntryData } from "./schema.js";

/** Remove only the exact machine wrapper; never truncate or rewrite the report body. */
export function stripInboxMachinePrefix(text: string): string {
  return text.replace(
    /^\[task_completed\]\s+Task\s+"[^"\r\n]+"\s+completed\s+by\s+"[^"\r\n]+"(?:\s+\(enqueued for merge\))?\.\s*Summary:\s*/i,
    "",
  );
}

export function inboxEntryFullText(entry: InboxEntryData): string {
  return stripInboxMachinePrefix(entry.fullText ?? entry.text);
}

export type InboxTextToken =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "note"; readonly key: string };

/** Preserve every byte outside citations; keys mirror SharedNoteKeySchema (<=80). */
export function tokenizeInboxTextAndNotes(text: string): InboxTextToken[] {
  const tokens: InboxTextToken[] = [];
  const matcher = /note:([a-zA-Z0-9][a-zA-Z0-9._-]{0,79})/g;
  let offset = 0;
  for (let match = matcher.exec(text); match !== null; match = matcher.exec(text)) {
    const start = match.index;
    if (start > offset) tokens.push({ kind: "text", text: text.slice(offset, start) });
    tokens.push({ kind: "note", key: match[1]! });
    offset = start + match[0].length;
  }
  if (offset < text.length) tokens.push({ kind: "text", text: text.slice(offset) });
  return tokens;
}
