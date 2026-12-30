import { randomBytes } from "node:crypto";
import { agentRefEquals, type AgentRef } from "@baton/protocol";

export const SESSION_TOKEN_PREFIX = "msess_";

export interface DynamicLeasePointer {
  attemptId: string;
  taskId: string;
  leaseEpoch: number;
  status: "active" | "waiting_dependency";
}

export interface MemberSessionRecord {
  sessionId: string;
  runId: string;
  role: string;
  agentRef: AgentRef | null;
  cwd: string | null;
  provider: string | null;
  model: string | null;
  lastTaskId: string | null;
  lastLineageRoot: string | null;
  lastReviewedLineageRoot: string | null;
  idleSince: number | null;
  activeLease: DynamicLeasePointer | null;
  revoked: boolean;
  revokedReason?: string;
  revokedAt?: number;
  createdAt: number;
}

export interface IssueMemberSessionParams {
  sessionId?: string;
  runId: string;
  role: string;
  agentRef?: AgentRef | null;
  cwd?: string | null;
  provider?: string | null;
  model?: string | null;
  lastTaskId?: string | null;
  lastLineageRoot?: string | null;
  lastReviewedLineageRoot?: string | null;
  idleSince?: number | null;
  activeLease?: DynamicLeasePointer | null;
  now?: number;
}

export interface BindLeaseMeta {
  agentRef?: AgentRef;
  cwd?: string | null;
  provider?: string | null;
  model?: string | null;
  lastTaskId?: string | null;
  lastLineageRoot?: string | null;
  lastReviewedLineageRoot?: string | null;
  idleSince?: number | null;
}

export interface UnbindLeaseOptions {
  attemptId?: string;
  lastTaskId?: string | null;
  lastLineageRoot?: string | null;
  lastReviewedLineageRoot?: string | null;
  idleSince?: number | null;
  now?: number;
}

export type RestorableSessionFields = Pick<
  MemberSessionRecord,
  | "activeLease"
  | "idleSince"
  | "lastTaskId"
  | "lastLineageRoot"
  | "lastReviewedLineageRoot"
  | "cwd"
  | "provider"
  | "model"
>;

export function isSessionToken(token: string): boolean {
  return token.startsWith(SESSION_TOKEN_PREFIX);
}

export function extractSessionPublicId(token: string): string | null {
  if (!isSessionToken(token)) return null;
  const dotIdx = token.indexOf(".");
  const publicId = dotIdx === -1 ? token : token.slice(0, dotIdx);
  if (dotIdx !== -1) {
    const rest = token.slice(dotIdx + 1);
    if (rest.length === 0 || rest.includes(".")) return null;
  }
  if (publicId.length <= SESSION_TOKEN_PREFIX.length) return null;
  return publicId;
}

export function redactSessionId(sessionIdOrToken: string): string {
  const publicId = extractSessionPublicId(sessionIdOrToken);
  if (!publicId) return `${SESSION_TOKEN_PREFIX}***`;
  const body = publicId.slice(SESSION_TOKEN_PREFIX.length);
  const visible = body.slice(0, Math.min(6, body.length));
  return `${SESSION_TOKEN_PREFIX}${visible}***`;
}

function agentRefKey(ref: AgentRef): string {
  return `${ref.hostId}\0${ref.workspaceId}\0${ref.agentId}`;
}

function cloneLeasePointer(
  lease: DynamicLeasePointer | null,
): DynamicLeasePointer | null {
  return lease ? { ...lease } : null;
}

function cloneSession(record: MemberSessionRecord): MemberSessionRecord {
  return {
    ...record,
    agentRef: record.agentRef ? { ...record.agentRef } : null,
    activeLease: cloneLeasePointer(record.activeLease),
  };
}

/**
 * Maintains constant `msess_*` session credentials for direct-mcp member agent
 * instances and dynamic `agentId -> activeLease` pointers so MCP URL/Bearer
 * headers remain byte-stable across Attempt reuses (preserving upstream prefix cache).
 */
export class ActiveLeaseRegistry {
  private readonly sessionsById = new Map<string, MemberSessionRecord>();
  private readonly sessionIdByAgentKey = new Map<string, string>();
  private readonly nowFn: () => number;

  constructor(options?: { now?: () => number }) {
    this.nowFn = options?.now ?? (() => Date.now());
  }

  private now(explicit?: number): number {
    return explicit ?? this.nowFn();
  }

  private findRecord(target: string | AgentRef): MemberSessionRecord | undefined {
    if (typeof target === "string") {
      if (isSessionToken(target)) {
        return this.sessionsById.get(target);
      }
      // Fallback: lookup non-revoked session by bare agentId.
      for (const record of this.sessionsById.values()) {
        if (!record.revoked && record.agentRef?.agentId === target) {
          return record;
        }
      }
      return undefined;
    }
    const id = this.sessionIdByAgentKey.get(agentRefKey(target));
    if (id !== undefined) {
      const record = this.sessionsById.get(id);
      if (record) return record;
    }
    for (const record of this.sessionsById.values()) {
      if (
        !record.revoked &&
        record.agentRef !== null &&
        agentRefEquals(record.agentRef, target)
      ) {
        return record;
      }
    }
    return undefined;
  }

  private indexAgent(record: MemberSessionRecord, agentRef: AgentRef): void {
    const nextKey = agentRefKey(agentRef);
    if (record.agentRef !== null) {
      const prevKey = agentRefKey(record.agentRef);
      if (prevKey !== nextKey && this.sessionIdByAgentKey.get(prevKey) === record.sessionId) {
        this.sessionIdByAgentKey.delete(prevKey);
      }
    }
    record.agentRef = { ...agentRef };
    this.sessionIdByAgentKey.set(nextKey, record.sessionId);
  }

  private unindexAgent(record: MemberSessionRecord): void {
    if (record.agentRef === null) return;
    const key = agentRefKey(record.agentRef);
    if (this.sessionIdByAgentKey.get(key) === record.sessionId) {
      this.sessionIdByAgentKey.delete(key);
    }
  }

  issueSession(params: IssueMemberSessionParams): MemberSessionRecord {
    const sessionId =
      params.sessionId ??
      `${SESSION_TOKEN_PREFIX}${randomBytes(24).toString("base64url")}`;
    if (!isSessionToken(sessionId) || sessionId.includes(".") || sessionId.length <= SESSION_TOKEN_PREFIX.length) {
      throw new Error(
        `Session ID must start with "${SESSION_TOKEN_PREFIX}", be non-empty, and not contain "."`,
      );
    }
    const existing = this.sessionsById.get(sessionId);
    if (existing) {
      throw new Error(`Session "${sessionId}" already exists`);
    }
    const ts = this.now(params.now);
    const record: MemberSessionRecord = {
      sessionId,
      runId: params.runId,
      role: params.role,
      agentRef: params.agentRef ? { ...params.agentRef } : null,
      cwd: params.cwd ?? null,
      provider: params.provider ?? null,
      model: params.model ?? null,
      lastTaskId: params.lastTaskId ?? null,
      lastLineageRoot: params.lastLineageRoot ?? null,
      lastReviewedLineageRoot: params.lastReviewedLineageRoot ?? null,
      idleSince:
        params.idleSince !== undefined
          ? params.idleSince
          : params.activeLease
            ? null
            : ts,
      activeLease: cloneLeasePointer(params.activeLease ?? null),
      revoked: false,
      createdAt: ts,
    };
    this.sessionsById.set(sessionId, record);
    if (record.agentRef !== null) {
      this.sessionIdByAgentKey.set(agentRefKey(record.agentRef), sessionId);
    }
    return cloneSession(record);
  }

  attachAgent(
    sessionId: string,
    agentRef: AgentRef,
    meta?: {
      cwd?: string | null;
      provider?: string | null;
      model?: string | null;
      idleSince?: number | null;
    },
  ): MemberSessionRecord | null {
    const record = this.sessionsById.get(sessionId);
    if (!record || record.revoked) return null;
    this.indexAgent(record, agentRef);
    if (meta?.cwd !== undefined) record.cwd = meta.cwd;
    if (meta?.provider !== undefined) record.provider = meta.provider;
    if (meta?.model !== undefined) record.model = meta.model;
    if (meta?.idleSince !== undefined) record.idleSince = meta.idleSince;
    return cloneSession(record);
  }

  bindLease(
    target: string | AgentRef,
    lease: DynamicLeasePointer,
    meta?: BindLeaseMeta,
  ): MemberSessionRecord | null {
    const record = this.findRecord(target);
    if (!record || record.revoked) return null;

    if (meta?.agentRef !== undefined) {
      this.indexAgent(record, meta.agentRef);
    }
    if (meta?.cwd !== undefined) record.cwd = meta.cwd;
    if (meta?.provider !== undefined) record.provider = meta.provider;
    if (meta?.model !== undefined) record.model = meta.model;
    if (meta?.lastTaskId !== undefined) record.lastTaskId = meta.lastTaskId;
    if (meta?.lastLineageRoot !== undefined) {
      record.lastLineageRoot = meta.lastLineageRoot;
    }
    if (meta?.lastReviewedLineageRoot !== undefined) {
      record.lastReviewedLineageRoot = meta.lastReviewedLineageRoot;
    }
    record.activeLease = { ...lease };
    record.idleSince = meta?.idleSince !== undefined ? meta.idleSince : null;
    return cloneSession(record);
  }

  setLeaseStatus(
    target: string | AgentRef,
    attemptId: string,
    status: DynamicLeasePointer["status"],
  ): MemberSessionRecord | null {
    const record = this.findRecord(target);
    if (!record || record.revoked || !record.activeLease) return null;
    if (record.activeLease.attemptId !== attemptId) return null;
    record.activeLease = { ...record.activeLease, status };
    return cloneSession(record);
  }

  unbindLease(
    target: string | AgentRef,
    opts?: UnbindLeaseOptions,
  ): MemberSessionRecord | null {
    const record = this.findRecord(target);
    if (!record) return null;
    if (
      opts?.attemptId !== undefined &&
      record.activeLease?.attemptId !== opts.attemptId
    ) {
      return null;
    }
    if (opts?.lastTaskId !== undefined) record.lastTaskId = opts.lastTaskId;
    if (opts?.lastLineageRoot !== undefined) {
      record.lastLineageRoot = opts.lastLineageRoot;
    }
    if (opts?.lastReviewedLineageRoot !== undefined) {
      record.lastReviewedLineageRoot = opts.lastReviewedLineageRoot;
    }
    record.activeLease = null;
    record.idleSince =
      opts?.idleSince !== undefined ? opts.idleSince : this.now(opts?.now);
    return cloneSession(record);
  }

  unbindByAttempt(
    runId: string,
    attemptId: string,
    opts?: Omit<UnbindLeaseOptions, "attemptId">,
  ): MemberSessionRecord | null {
    for (const record of this.sessionsById.values()) {
      if (record.runId !== runId) continue;
      if (record.activeLease?.attemptId !== attemptId) continue;
      return this.unbindLease(record.sessionId, { ...opts, attemptId });
    }
    return null;
  }

  restoreLeaseState(
    sessionId: string,
    prev: RestorableSessionFields,
    expectedAttemptId?: string,
  ): boolean {
    const record = this.sessionsById.get(sessionId);
    if (!record || record.revoked) return false;
    if (
      expectedAttemptId !== undefined &&
      record.activeLease?.attemptId !== expectedAttemptId
    ) {
      return false;
    }
    record.activeLease = cloneLeasePointer(prev.activeLease);
    record.idleSince = prev.idleSince;
    record.lastTaskId = prev.lastTaskId;
    record.lastLineageRoot = prev.lastLineageRoot;
    record.lastReviewedLineageRoot = prev.lastReviewedLineageRoot;
    record.cwd = prev.cwd;
    record.provider = prev.provider;
    record.model = prev.model;
    return true;
  }

  revokeSession(sessionId: string, reason?: string, now?: number): boolean {
    const record = this.sessionsById.get(sessionId);
    if (!record || record.revoked) return false;
    record.revoked = true;
    record.activeLease = null;
    record.revokedAt = this.now(now);
    if (reason !== undefined) record.revokedReason = reason;
    this.unindexAgent(record);
    return true;
  }

  revokeByAgent(agent: AgentRef | string, reason?: string, now?: number): number {
    let count = 0;
    const ts = this.now(now);
    for (const record of this.sessionsById.values()) {
      if (record.revoked || record.agentRef === null) continue;
      const matches =
        typeof agent === "string"
          ? record.agentRef.agentId === agent
          : agentRefEquals(record.agentRef, agent);
      if (!matches) continue;
      if (this.revokeSession(record.sessionId, reason, ts)) {
        count += 1;
      }
    }
    return count;
  }

  revokeByRole(
    runId: string,
    role: string,
    reason?: string,
    now?: number,
  ): number {
    let count = 0;
    const ts = this.now(now);
    for (const record of this.sessionsById.values()) {
      if (record.revoked || record.runId !== runId || record.role !== role) {
        continue;
      }
      if (this.revokeSession(record.sessionId, reason, ts)) {
        count += 1;
      }
    }
    return count;
  }

  revokeRun(runId: string, reason?: string, now?: number): number {
    let count = 0;
    const ts = this.now(now);
    for (const record of this.sessionsById.values()) {
      if (record.revoked || record.runId !== runId) continue;
      if (this.revokeSession(record.sessionId, reason, ts)) {
        count += 1;
      }
    }
    return count;
  }

  resolveSession(sessionId: string): MemberSessionRecord | null {
    if (!isSessionToken(sessionId)) return null;
    const record = this.sessionsById.get(sessionId);
    return record ? cloneSession(record) : null;
  }

  getSessionByAgent(agent: AgentRef | string): MemberSessionRecord | null {
    const record = this.findRecord(agent);
    return record ? cloneSession(record) : null;
  }

  getSessionsForRun(runId: string): MemberSessionRecord[] {
    const out: MemberSessionRecord[] = [];
    for (const record of this.sessionsById.values()) {
      if (record.runId === runId) out.push(cloneSession(record));
    }
    return out;
  }

  isSessionRevoked(target: string | AgentRef): boolean {
    const record = this.findRecord(target);
    if (record) return record.revoked;
    if (typeof target === "string") return false;
    let latest: MemberSessionRecord | null = null;
    for (const candidate of this.sessionsById.values()) {
      if (candidate.agentRef !== null && agentRefEquals(candidate.agentRef, target)) {
        if (!latest || candidate.createdAt >= latest.createdAt) {
          latest = candidate;
        }
      }
    }
    return latest ? latest.revoked : false;
  }
}
