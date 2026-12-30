import { describe, expect, it } from "vitest";
import {
  addTasksToRun,
  buildMemberSystemPrompt,
  clearCaptainDedupPrefix,
  completeCaptainOutboxBatch,
  computeCaptainMaxBatchSize,
  computeCaptainOutboxCapacity,
  computePiggybackBufferLimit,
  ConcurrencyTracker,
  drainMemberPendingDeliveries,
  enqueueCaptainOutbox,
  enqueueMemberPendingDelivery,
  formatCaptainInboxBatch,
  formatCaptainKeepaliveInbox,
  hasWaitingHumanCondition,
  isCaptainKeepaliveEligible,
  issueLease,
  negotiateCapabilities,
  prepareCaptainOutboxBatch,
  pruneStaleMemberDeliveries,
  recordCommLog,
  recordSharedNoteMeta,
  resetInflightCaptainOutbox,
  resolveTierRoute,
  ROUTE_UNRESOLVED_REASON,
  selectFallbackEndpoint,
  setCaptainWakePaused,
  shouldMergeSuccessWakeCaptain,
  shouldTaskCompletionWakeCaptain,
  t,
  validateTopologyAgainstRoutes,
} from "@baton/core";
import {
  CAPTAIN_DEDUP_WINDOW_SIZE,
  CAPTAIN_INBOX_OVERFLOW_HINT,
  CAPTAIN_OUTBOX_EARLY_FLUSH_WATERMARK,
  CAPTAIN_OUTBOX_MAX_BATCH_SIZE,
  CAPTAIN_OUTBOX_MAX_BUFFER_CAPACITY,
  CAPTAIN_OUTBOX_MAX_TEXT_CHARS,
  CAPTAIN_OUTBOX_QUOTAS,
  FOLLOW_SESSION_TIER,
  SHARED_NOTE_MAX_BYTES,
} from "@baton/protocol";
import {
  DEV_A_REF,
  DEV_B_REF,
  makeMember,
  makeRouteProfile,
  makeRunState,
  makeTaskInput,
  makeTopology,
  NOW,
  REVIEWER_REF,
} from "./fixtures.js";

describe("core/machine/routing", () => {
  it("maps logical tiers to host routes including implicit OS capability matching and unresolved errors", () => {
    const topology = makeTopology();
    const profile = makeRouteProfile();

    const devRes = resolveTierRoute(topology, profile, "dev");
    expect(devRes.ok).toBe(true);
    if (!devRes.ok) return;
    expect(devRes.value.route.primary.model).toBe("deepseek-flash");
    expect(devRes.value.policy.allowWrite).toBe(true);

    // cua requires ["gui", "windows"]; route provides capabilities: ["gui"] + os: "windows"
    const cuaRes = resolveTierRoute(topology, profile, "cua");
    expect(cuaRes.ok).toBe(true);
    if (!cuaRes.ok) return;
    expect(cuaRes.value.route.host).toBe("exusiai");

    // Missing binding in host route profile
    const missingProfile = makeRouteProfile({ tiers: { dev: profile.tiers["dev"]! } });
    const unres = resolveTierRoute(topology, missingProfile, "lead");
    expect(unres.ok).toBe(false);
    if (!unres.ok) {
      expect(unres.error.code).toBe("ERR_NOT_FOUND");
      expect((unres.error.details as { reason?: string }).reason).toBe(ROUTE_UNRESOLVED_REASON);
    }

    // Missing required capability
    const badCapProfile = makeRouteProfile({
      tiers: {
        ...profile.tiers,
        cua: { ...profile.tiers["cua"]!, os: "linux", capabilities: ["gui"] },
      },
    });
    const capErr = resolveTierRoute(topology, badCapProfile, "cua");
    expect(capErr.ok).toBe(false);
    if (!capErr.ok) {
      expect((capErr.error.details as { missingCapabilities?: string[] }).missingCapabilities).toEqual(["windows"]);
    }

    // Missing tool policy referenced by route
    const badPolicyProfile = makeRouteProfile({
      tiers: {
        ...profile.tiers,
        dev: { ...profile.tiers["dev"]!, toolPolicy: "nonexistent-policy" },
      },
    });
    const polErr = resolveTierRoute(topology, badPolicyProfile, "dev");
    expect(polErr.ok).toBe(false);
    if (!polErr.ok) {
      expect((polErr.error.details as { reason?: string }).reason).toBe(ROUTE_UNRESOLVED_REASON);
    }
  });

  it("rotates fallback endpoints strictly by error-code trigger and triedModels set", () => {
    const route = makeRouteProfile().tiers["lead"]!;

    const first = selectFallbackEndpoint(route, "RATE_LIMIT", new Set());
    expect(first?.model).toBe("claude-sonnet-4");

    const second = selectFallbackEndpoint(route, "RATE_LIMIT", new Set(["claude-sonnet-4"]));
    expect(second?.model).toBe("gemini-pro");

    const exhausted = selectFallbackEndpoint(
      route,
      "RATE_LIMIT",
      new Set(["claude-sonnet-4", "gemini-pro"]),
    );
    expect(exhausted).toBeNull();

    // AUTH has no fallback configured
    expect(selectFallbackEndpoint(route, "AUTH", new Set())).toBeNull();
  });

  it("enforces ConcurrencyTracker per-tier limits and clean release/reset", () => {
    const tracker = new ConcurrencyTracker();
    expect(tracker.acquire("dev", 2)).toBe(true);
    expect(tracker.acquire("dev", 2)).toBe(true);
    expect(tracker.acquire("dev", 2)).toBe(false);
    expect(tracker.activeCount("dev")).toBe(2);
    expect(tracker.acquire("lead", 0)).toBe(false);

    tracker.release("dev");
    expect(tracker.activeCount("dev")).toBe(1);
    expect(tracker.snapshot()).toEqual({ dev: 1 });

    tracker.release("dev");
    tracker.release("dev"); // underflow safe
    expect(tracker.activeCount("dev")).toBe(0);
    expect(tracker.snapshot()).toEqual({});

    tracker.acquire("cua", 1);
    tracker.reset();
    expect(tracker.snapshot()).toEqual({});
  });

  it("negotiates capabilities and records every degraded feature without silent drops", () => {
    const endpoint = { provider: "openai", model: "gpt-5", reasoningEffort: "high" as const };

    const full = negotiateCapabilities(endpoint, {
      supportsReasoningEffort: true,
      supportsToolPolicies: true,
      supportsMcpServers: true,
      supportsAppendSystemPrompt: true,
    });
    expect(full.degraded).toEqual([]);
    expect(full.effective.reasoningEffort).toBe("high");

    const partial = negotiateCapabilities(endpoint, {
      supportsReasoningEffort: false,
      supportsToolPolicies: false,
      supportsMcpServers: true,
      supportsAppendSystemPrompt: false,
    });
    expect(partial.effective.reasoningEffort).toBeUndefined();
    expect(partial.degraded).toEqual([
      "reasoningEffort",
      "toolPolicies",
      "appendSystemPrompt",
    ]);
  });

  it("enforces worker-only host allowedTiers guardrail and skips optional/follow-session warnings", () => {
    const baseTopology = makeTopology();
    const topology = {
      ...baseTopology,
      orchestratorTier: FOLLOW_SESSION_TIER,
      tiers: {
        ...baseTopology.tiers,
        "windows-ui-tester": {
          summary: "Windows UI testing only",
          forbid: ["architecture"],
          requiredCapabilities: ["windows", "gui"],
          optional: true,
        },
      },
      dynamicRoles: [
        ...baseTopology.dynamicRoles,
        {
          pattern: "windows-ui-tester-*",
          tier: "windows-ui-tester",
          upgradeTiers: [],
          isolation: "remote-env" as const,
          toolPolicy: "test-runner",
          maxInstances: 1,
          instructions: "Windows UI tests only",
        },
      ],
    };

    const baseProfile = makeRouteProfile();
    const profile = {
      ...baseProfile,
      hosts: {
        local: { role: "coordinator" as const, capabilities: ["linux"] },
        exusiai: {
          role: "worker-only" as const,
          allowedTiers: ["windows-ui-tester"],
          capabilities: ["windows", "gui", "cua"],
          maxTotalConcurrency: 1,
        },
      },
      tiers: {
        ...baseProfile.tiers,
        lead: {
          ...baseProfile.tiers.lead!,
          host: "exusiai",
        },
        "windows-ui-tester": {
          host: "exusiai",
          os: "windows" as const,
          capabilities: [],
          transportMode: "proxy-relay" as const,
          primary: { provider: "deepseek-harness-native", model: "byr/deepseek-v4.1-flash" },
          fallback: [],
          toolPolicy: "scoped-writer",
          maxConcurrency: 1,
        },
      },
    };

    const denied = resolveTierRoute(topology, profile, "lead");
    expect(denied.ok).toBe(false);
    if (!denied.ok) {
      expect(denied.error.code).toBe("ERR_CONTRACT_VIOLATION");
      expect(denied.error.details?.reason).toBe("ERR_HOST_TIER_DISALLOWED");
    }

    const allowed = resolveTierRoute(topology, profile, "windows-ui-tester");
    expect(allowed.ok).toBe(true);
    if (allowed.ok) {
      expect(allowed.value.route.host).toBe("exusiai");
      expect(allowed.value.route.primary.model).toBe("byr/deepseek-v4.1-flash");
    }

    const profileWithoutOptional = {
      ...baseProfile,
      hosts: {
        local: { role: "coordinator" as const, capabilities: ["linux"] },
      },
    };
    const warnings = validateTopologyAgainstRoutes(topology, profileWithoutOptional);
    expect(warnings).toEqual([]);
  });
});

describe("core/machine/comm", () => {
  it("computes three-tier capped dynamic quotas for N=2,6,10,14,16 excluding retired members", () => {
    expect(CAPTAIN_OUTBOX_MAX_BATCH_SIZE).toEqual({ floor: 6, ratio: 1.5, max: 20 });
    expect(CAPTAIN_OUTBOX_EARLY_FLUSH_WATERMARK).toEqual({ floor: 4, ratio: 0.75, max: 12 });
    expect(CAPTAIN_OUTBOX_MAX_BUFFER_CAPACITY).toEqual({ floor: 24, ratio: 4.0, max: 120 });
    expect(CAPTAIN_OUTBOX_QUOTAS).toEqual({
      maxBatchSize: CAPTAIN_OUTBOX_MAX_BATCH_SIZE,
      earlyFlushWatermark: CAPTAIN_OUTBOX_EARLY_FLUSH_WATERMARK,
      maxBufferCapacity: CAPTAIN_OUTBOX_MAX_BUFFER_CAPACITY,
    });

    const buildMembers = (activeCount: number, retiredCount = 0) => {
      const members: Record<string, ReturnType<typeof makeMember>> = {};
      for (let i = 0; i < activeCount; i += 1) {
        members[`m${i}`] = makeMember(`m${i}`, {
          hostId: "local",
          workspaceId: "ws",
          agentId: `a${i}`,
        });
      }
      for (let i = 0; i < retiredCount; i += 1) {
        members[`r${i}`] = makeMember(
          `r${i}`,
          { hostId: "local", workspaceId: "ws", agentId: `ar${i}` },
          { state: "retired" },
        );
      }
      return members;
    };

    // 0 active -> floors
    const emptyState = makeRunState();
    expect(computeCaptainMaxBatchSize(emptyState)).toBe(6);
    expect(computePiggybackBufferLimit(emptyState)).toBe(4);
    expect(computeCaptainOutboxCapacity(emptyState)).toBe(24);

    // Table check for N = 2, 6, 10, 14, 16 (with retired members mixed in to confirm exclusion)
    const cases: Array<{
      n: number;
      retired: number;
      maxBatch: number;
      watermark: number;
      capacity: number;
    }> = [
      { n: 2, retired: 5, maxBatch: 6, watermark: 4, capacity: 24 },
      { n: 6, retired: 10, maxBatch: 9, watermark: 5, capacity: 24 },
      { n: 10, retired: 4, maxBatch: 15, watermark: 8, capacity: 40 },
      { n: 14, retired: 3, maxBatch: 20, watermark: 11, capacity: 56 },
      { n: 16, retired: 6, maxBatch: 20, watermark: 12, capacity: 64 },
    ];
    for (const c of cases) {
      const st = makeRunState({ members: buildMembers(c.n, c.retired) });
      expect(computeCaptainMaxBatchSize(st)).toBe(c.maxBatch);
      expect(computePiggybackBufferLimit(st)).toBe(c.watermark);
      expect(computeCaptainOutboxCapacity(st)).toBe(c.capacity);
    }

    // Upper cap check at very large N
    const large = makeRunState({ members: buildMembers(40, 10) });
    expect(computeCaptainMaxBatchSize(large)).toBe(20);
    expect(computePiggybackBufferLimit(large)).toBe(12);
    expect(computeCaptainOutboxCapacity(large)).toBe(120);

    // Explicit policy overrides still honored
    const fourActive = makeRunState({ members: buildMembers(4) });
    expect(
      computePiggybackBufferLimit(makeRunState({ members: buildMembers(20) }), {
        piggybackMaxSize: 20,
      }),
    ).toBe(20);
    expect(
      computePiggybackBufferLimit(fourActive, {
        piggybackMaxSize: 2,
        piggybackMemberRatio: 0.75,
      }),
    ).toBe(3);
    expect(
      computePiggybackBufferLimit(fourActive, {
        piggybackMaxSize: 0,
        piggybackMemberRatio: 0,
      }),
    ).toBe(1);
  });

  it("paginates batches exceeding maxBatchSize with wake priority and emits <inbox_overflow>", () => {
    const base = makeRunState({
      members: {
        m1: makeMember("m1", DEV_A_REF),
        m2: makeMember("m2", DEV_B_REF),
      },
    });
    // N = 2 -> maxBatchSize = 6
    expect(computeCaptainMaxBatchSize(base)).toBe(6);

    let state = base;
    // Interleave 6 low-priority progress items and 4 high-priority wakeRequired items
    const plan: Array<{ wake: boolean; kind: string; text: string }> = [
      { wake: false, kind: "progress", text: "p1" },
      { wake: false, kind: "progress", text: "p2" },
      { wake: true, kind: "blocker", text: "w1" },
      { wake: false, kind: "progress", text: "p3" },
      { wake: true, kind: "question", text: "w2" },
      { wake: false, kind: "progress", text: "p4" },
      { wake: false, kind: "progress", text: "p5" },
      { wake: true, kind: "conflict", text: "w3" },
      { wake: false, kind: "progress", text: "p6" },
      { wake: true, kind: "blocker", text: "w4" },
    ];
    for (let i = 0; i < plan.length; i += 1) {
      const entry = plan[i]!;
      const res = enqueueCaptainOutbox(
        state,
        {
          source: "member_report",
          kind: entry.kind,
          fromRole: "m1",
          text: entry.text,
          wakeRequired: entry.wake,
        },
        NOW + i,
      );
      expect(res.enqueued).toBe(true);
      if (res.enqueued) state = res.state;
    }

    // Page 1: 4 wakeRequired (w1..w4) + first 2 progress (p1, p2) = 6; p3..p6 remain pending
    const page1 = prepareCaptainOutboxBatch(state, "batch-p1", NOW + 100);
    expect(page1.shouldSend).toBe(true);
    expect(page1.batchItems).toHaveLength(6);
    expect(page1.batchItems.map((i) => i.text)).toEqual(["w1", "w2", "w3", "w4", "p1", "p2"]);
    expect(page1.remainingCount).toBe(4);
    expect(
      page1.state.captainOutbox.filter((i) => i.status === "pending").map((i) => i.text),
    ).toEqual(["p3", "p4", "p5", "p6"]);

    const xml1 = formatCaptainInboxBatch("run-p", "batch-p1", page1.batchItems, {
      remaining: page1.remainingCount,
    });
    expect(xml1).toContain(
      `<inbox_overflow remaining="4" hint="${CAPTAIN_INBOX_OVERFLOW_HINT}" />`,
    );
    expect(xml1.indexOf("<inbox_overflow")).toBeGreaterThan(xml1.indexOf("<handling_directive>"));
    expect(xml1.indexOf("<inbox_overflow")).toBeLessThan(xml1.indexOf("</orchestrator_inbox>"));

    // Complete page 1, then drain page 2 via forceDrainPiggyback
    const done1 = completeCaptainOutboxBatch(page1.state, "batch-p1", true, NOW + 101);
    const page2 = prepareCaptainOutboxBatch(done1.state, "batch-p2", NOW + 102, undefined, {
      forceDrainPiggyback: true,
    });
    expect(page2.shouldSend).toBe(true);
    expect(page2.batchItems.map((i) => i.text)).toEqual(["p3", "p4", "p5", "p6"]);
    expect(page2.remainingCount).toBe(0);

    const xml2 = formatCaptainInboxBatch("run-p", "batch-p2", page2.batchItems, {
      remaining: page2.remainingCount,
    });
    expect(xml2).not.toContain("<inbox_overflow");
  });

  it("folds same-source ordinary updates and preserves protected events when reaching maxBufferCapacity", () => {
    const base = makeRunState({
      members: {
        m1: makeMember("m1", DEV_A_REF),
        m2: makeMember("m2", DEV_B_REF),
      },
    });
    // N = 2 -> maxBufferCapacity = 24
    expect(computeCaptainOutboxCapacity(base)).toBe(24);

    // Part 1: Step 1 same-source folding (taskId, fromRole, kind) keeps only latest
    let foldState = base;
    for (let i = 1; i <= 15; i += 1) {
      const r = enqueueCaptainOutbox(
        foldState,
        {
          source: "member_report",
          kind: "progress",
          fromRole: "m1",
          taskId: "T1",
          text: `same-src-${i}`,
          wakeRequired: false,
        },
        NOW + i,
      );
      expect(r.enqueued).toBe(true);
      if (r.enqueued) foldState = r.state;
    }
    for (let i = 1; i <= 10; i += 1) {
      const r = enqueueCaptainOutbox(
        foldState,
        {
          source: "member_report",
          kind: "finding",
          fromRole: "m2",
          taskId: `F-${i}`,
          text: `unique-finding-${i}`,
          wakeRequired: false,
        },
        NOW + 50 + i,
      );
      expect(r.enqueued).toBe(true);
      if (r.enqueued) foldState = r.state;
    }
    const foldedPending = foldState.captainOutbox.filter((i) => i.status === "pending");
    const foldedDropped = foldState.captainOutbox.filter((i) => i.status === "dropped");
    expect(foldedPending).toHaveLength(11);
    expect(foldedPending.some((i) => i.text === "same-src-15")).toBe(true);
    expect(foldedDropped).toHaveLength(14);
    expect(foldedDropped.every((i) => i.dropReason === "folded_same_source")).toBe(true);

    // Part 2: Step 2 evicts only oldest unprotected low-priority items; protected events never drop
    const protectedKinds = [
      "task_done",
      "task_completed",
      "review_verdict",
      "member_verdict",
      "plan_submitted",
      "risk_action",
      "merge_conflict",
      "merge_succeeded",
      "stalled",
      "l2_stalled",
      "blocker",
      "question",
      "conflict",
    ];
    let protState = base;
    // Enqueue 13 protected events (some with wakeRequired: false to verify kind-based protection)
    for (let i = 0; i < protectedKinds.length; i += 1) {
      const kind = protectedKinds[i]!;
      const r = enqueueCaptainOutbox(
        protState,
        {
          source: "kernel_event",
          kind,
          fromRole: "kernel",
          taskId: "T-shared",
          text: `prot-${kind}`,
          wakeRequired: i % 2 === 0,
        },
        NOW + i,
      );
      expect(r.enqueued).toBe(true);
      if (r.enqueued) protState = r.state;
    }
    // Enqueue another identical task_completed and merge_succeeded with wakeRequired: false -> must NOT fold
    const dupTaskCompleted = enqueueCaptainOutbox(
      protState,
      {
        source: "kernel_event",
        kind: "task_completed",
        fromRole: "kernel",
        taskId: "T-shared",
        text: "prot-task_completed-2",
        wakeRequired: false,
      },
      NOW + 20,
    );
    expect(dupTaskCompleted.enqueued).toBe(true);
    if (dupTaskCompleted.enqueued) protState = dupTaskCompleted.state;

    const dupMergeSucceeded = enqueueCaptainOutbox(
      protState,
      {
        source: "kernel_event",
        kind: "merge_succeeded",
        fromRole: "kernel",
        taskId: "T-shared",
        text: "prot-merge_succeeded-2",
        wakeRequired: false,
      },
      NOW + 21,
    );
    expect(dupMergeSucceeded.enqueued).toBe(true);
    if (dupMergeSucceeded.enqueued) protState = dupMergeSucceeded.state;

    // Now push 15 unique low-priority findings -> total 30 > 24 -> 6 oldest findings evicted
    for (let i = 1; i <= 15; i += 1) {
      const r = enqueueCaptainOutbox(
        protState,
        {
          source: "member_report",
          kind: "finding",
          fromRole: `role-${i}`,
          taskId: `T-${i}`,
          text: `low-${i}`,
          wakeRequired: false,
        },
        NOW + 100 + i,
      );
      expect(r.enqueued).toBe(true);
      if (r.enqueued) protState = r.state;
    }
    const afterEvictPending = protState.captainOutbox.filter((i) => i.status === "pending");
    const afterEvictDropped = protState.captainOutbox.filter((i) => i.status === "dropped");
    expect(afterEvictPending).toHaveLength(24);
    expect(afterEvictDropped.map((i) => i.text)).toEqual([
      "low-1",
      "low-2",
      "low-3",
      "low-4",
      "low-5",
      "low-6",
    ]);
    expect(afterEvictDropped.every((i) => i.dropReason === "overflow_evicted")).toBe(true);
    for (const kind of protectedKinds) {
      expect(afterEvictPending.some((i) => i.text === `prot-${kind}`)).toBe(true);
    }
    expect(afterEvictPending.some((i) => i.text === "prot-task_completed-2")).toBe(true);
    expect(afterEvictPending.some((i) => i.text === "prot-merge_succeeded-2")).toBe(true);

    // Part 3: Even when ALL pending items are protected and exceed capacity, zero are dropped
    let allProt = base;
    for (let i = 1; i <= 30; i += 1) {
      const r = enqueueCaptainOutbox(
        allProt,
        {
          source: "member_report",
          kind: "blocker",
          fromRole: "m1",
          taskId: "T-crit",
          text: `crit-${i}`,
          wakeRequired: true,
        },
        NOW + 500 + i,
      );
      expect(r.enqueued).toBe(true);
      if (r.enqueued) {
        expect(r.droppedItems).toEqual([]);
        allProt = r.state;
      }
    }
    expect(allProt.captainOutbox.filter((i) => i.status === "pending")).toHaveLength(30);
    expect(allProt.captainOutbox.filter((i) => i.status === "dropped")).toHaveLength(0);

    // Part 4 (F-02): Repeated overflow bursts under captainWakePaused keep dropped tombstones bounded,
    // preserve seq monotonicity, and prepareCaptainOutboxBatch counts pre-existing dropped tombstones.
    let pausedState = { ...base, captainWakePaused: true };
    let prevSeq = 0;
    for (let i = 1; i <= 100; i += 1) {
      const r = enqueueCaptainOutbox(
        pausedState,
        {
          source: "member_report",
          kind: "finding",
          fromRole: `burst-role-${i}`,
          taskId: `B-${i}`,
          text: `burst-${i}`,
          wakeRequired: false,
        },
        NOW + 1000 + i,
      );
      expect(r.enqueued).toBe(true);
      if (r.enqueued) {
        expect(r.item.seq).toBeGreaterThan(prevSeq);
        prevSeq = r.item.seq;
        pausedState = r.state;
      }
    }
    const pausedPending = pausedState.captainOutbox.filter((i) => i.status === "pending");
    const pausedDropped = pausedState.captainOutbox.filter((i) => i.status === "dropped");
    expect(pausedPending).toHaveLength(24);
    expect(pausedDropped).toHaveLength(24);
    expect(pausedState.captainOutbox).toHaveLength(48);
    expect(pausedDropped[0]?.text).toBe("burst-53");
    expect(pausedDropped[23]?.text).toBe("burst-76");

    // Same-source folding burst under captainWakePaused also stays strictly bounded.
    for (let i = 1; i <= 60; i += 1) {
      const r = enqueueCaptainOutbox(
        pausedState,
        {
          source: "member_report",
          kind: "progress",
          fromRole: "burst-folder",
          taskId: "B-fold",
          text: `fold-burst-${i}`,
          wakeRequired: false,
        },
        NOW + 2000 + i,
      );
      expect(r.enqueued).toBe(true);
      if (r.enqueued) {
        expect(r.item.seq).toBeGreaterThan(prevSeq);
        prevSeq = r.item.seq;
        pausedState = r.state;
      }
    }
    expect(pausedState.captainOutbox.filter((i) => i.status === "pending")).toHaveLength(24);
    expect(pausedState.captainOutbox.filter((i) => i.status === "dropped")).toHaveLength(24);
    expect(pausedState.captainOutbox).toHaveLength(48);

    // Unpause and flush: prepareCaptainOutboxBatch accurately counts all 24 pre-existing dropped tombstones.
    const resumedForFlush = { ...pausedState, captainWakePaused: false };
    const flushed = prepareCaptainOutboxBatch(resumedForFlush, "b-dropped-count", NOW + 3000, undefined, {
      forceDrainPiggyback: true,
    });
    expect(flushed.shouldSend).toBe(true);
    expect(flushed.droppedItems).toHaveLength(24);
    expect(flushed.state.captainOutbox.filter((i) => i.status === "dropped")).toHaveLength(0);

    // Part 5 (F-02): Immediate self-eviction when protected pending items already fill maxBufferCapacity
    // returns the final dropped state of the newly enqueued item matching droppedItems and captainOutbox.
    let fullProt = base;
    for (let i = 1; i <= 24; i += 1) {
      const r = enqueueCaptainOutbox(
        fullProt,
        {
          source: "member_report",
          kind: "blocker",
          fromRole: "m1",
          taskId: `P-${i}`,
          text: `prot-fill-${i}`,
          wakeRequired: true,
        },
        NOW + 4000 + i,
      );
      expect(r.enqueued).toBe(true);
      if (r.enqueued) fullProt = r.state;
    }
    const selfEvicted = enqueueCaptainOutbox(
      fullProt,
      {
        source: "member_report",
        kind: "finding",
        fromRole: "m2",
        taskId: "U-1",
        text: "unprotected-self-evict-1",
        wakeRequired: false,
      },
      NOW + 4100,
    );
    expect(selfEvicted.enqueued).toBe(true);
    if (!selfEvicted.enqueued) return;
    expect(selfEvicted.item.status).toBe("dropped");
    expect(selfEvicted.item.dropReason).toBe("overflow_evicted");
    expect(selfEvicted.droppedItems).toHaveLength(1);
    expect(selfEvicted.droppedItems[0]).toEqual(selfEvicted.item);
    expect(selfEvicted.shouldScheduleFlush).toBe(false);
    expect(selfEvicted.state.captainOutbox.filter((i) => i.status === "pending")).toHaveLength(24);
    const inStateEvicted = selfEvicted.state.captainOutbox.find((i) => i.id === selfEvicted.item.id);
    expect(inStateEvicted).toEqual(selfEvicted.item);

    // Repeated self-evictions preserve seq monotonicity and stay bounded at 24 protected + 24 dropped.
    let prevSelfSeq = selfEvicted.item.seq;
    let selfEvictState = selfEvicted.state;
    for (let i = 2; i <= 35; i += 1) {
      const r = enqueueCaptainOutbox(
        selfEvictState,
        {
          source: "member_report",
          kind: "finding",
          fromRole: "m2",
          taskId: `U-${i}`,
          text: `unprotected-self-evict-${i}`,
          wakeRequired: false,
        },
        NOW + 4100 + i,
      );
      expect(r.enqueued).toBe(true);
      if (r.enqueued) {
        expect(r.item.seq).toBeGreaterThan(prevSelfSeq);
        expect(r.item.status).toBe("dropped");
        expect(r.item.dropReason).toBe("overflow_evicted");
        prevSelfSeq = r.item.seq;
        selfEvictState = r.state;
      }
    }
    expect(selfEvictState.captainOutbox.filter((i) => i.status === "pending")).toHaveLength(24);
    expect(selfEvictState.captainOutbox.filter((i) => i.status === "dropped")).toHaveLength(24);
    expect(selfEvictState.captainOutbox).toHaveLength(48);
  });

  it("formats keepalive inbox XML and evaluates keepalive Guardrail 1 eligibility", () => {
    const xml = formatCaptainKeepaliveInbox({
      runId: 'run-"k1"',
      basis: "turn_started",
      elapsedSinceTurnMs: 210_000,
      timestamp: NOW,
      reason: "prefix_cache_keepalive",
      activeLeases: [
        {
          attemptId: "att-1",
          taskId: "T1",
          role: "engineer-1",
          elapsedMs: 125_000,
          dirtyBytes: 4096,
        },
        {
          attemptId: "att-2",
          taskId: "T2",
          role: "reviewer-1",
          elapsedMs: 45_000,
          dirtyBytes: null,
        },
      ],
    });

    expect(xml).toContain('kind="keepalive"');
    expect(xml).toContain('action_required="false"');
    expect(xml).toMatch(/batch_id="[^"]+"/);
    expect(xml).toContain('run_id="run-&quot;k1&quot;"');
    expect(xml).toContain('active_leases="2"');
    expect(xml).toContain('elapsed_ms="125000"');
    expect(xml).toContain('diff_bytes="4096"');
    expect(xml).toContain('basis="turn_started"');
    expect(xml).toContain('idle_ms="210000"');
    expect(xml).toContain(`timestamp_ms="${NOW}"`);
    expect(xml).toContain(`at="${NOW}"`);
    expect(xml).toContain(
      'attemptId="att-1" taskId="T1" role="engineer-1" elapsedSec="125" dirtyBytes="4096">engineer-1 working on T1 for 2m5s, 4096 bytes changed</lease>',
    );
    expect(xml).toContain(
      'attemptId="att-2" taskId="T2" role="reviewer-1" elapsedSec="45">reviewer-1 working on T2 for 45s</lease>',
    );
    expect(xml).toContain("do NOT call orch_status, orch_note");
    expect(xml).toContain("reply only ACK");
    expect(xml).toContain("</orchestrator_inbox>");

    // Explicit batchId is honored and default batch_id is unique across consecutive keepalives
    const explicitXml = formatCaptainKeepaliveInbox({
      runId: "r-batch",
      batchId: "ka-explicit-1",
      timestamp: NOW,
      activeLeases: [],
    });
    expect(explicitXml).toContain('batch_id="ka-explicit-1"');
    expect(explicitXml).toContain('elapsed_ms="0"');
    expect(explicitXml).toContain('diff_bytes="0"');

    const auto1 = formatCaptainKeepaliveInbox({
      runId: "r-batch",
      timestamp: NOW,
      activeLeases: [],
    });
    const auto2 = formatCaptainKeepaliveInbox({
      runId: "r-batch",
      timestamp: NOW,
      activeLeases: [],
    });
    const id1 = auto1.match(/batch_id="([^"]+)"/)?.[1];
    const id2 = auto2.match(/batch_id="([^"]+)"/)?.[1];
    expect(id1).toBeTruthy();
    expect(id2).toBeTruthy();
    expect(id1).not.toBe(id2);

    // Guardrail 1 checks
    const added = addTasksToRun(
      makeRunState({ members: { "engineer-1": makeMember("engineer-1", DEV_A_REF) } }),
      [makeTaskInput({ id: "T1", title: "Work", inScope: ["a.ts"] })],
      NOW,
    );
    expect(added.ok).toBe(true);
    if (!added.ok) return;
    // 0 active leases -> ineligible
    expect(isCaptainKeepaliveEligible(added.value.state)).toBe(false);

    const leased = issueLease(
      added.value.state,
      { attemptId: "att-1", taskId: "T1", role: "engineer-1", agentRef: DEV_A_REF, baseCommit: null, worktreePath: null, branchName: null },
      NOW + 1,
    );
    expect(leased.ok).toBe(true);
    if (!leased.ok) return;
    const active = leased.value.state;
    expect(hasWaitingHumanCondition(active)).toBe(false);
    expect(isCaptainKeepaliveEligible(active)).toBe(true);

    // paused / closed / captainWakePaused -> ineligible
    expect(isCaptainKeepaliveEligible({ ...active, status: "paused" })).toBe(false);
    expect(isCaptainKeepaliveEligible({ ...active, status: "closed" })).toBe(false);
    expect(isCaptainKeepaliveEligible({ ...active, captainWakePaused: true })).toBe(false);

    // Pending approval (waiting_human) -> ineligible
    const withPendingApproval = {
      ...active,
      approvals: {
        "ap-1": {
          id: "ap-1",
          kind: "risk_action" as const,
          summary: "need confirm",
          status: "pending" as const,
          feedback: "",
          createdAt: NOW + 2,
        },
      },
    };
    expect(hasWaitingHumanCondition(withPendingApproval)).toBe(true);
    expect(isCaptainKeepaliveEligible(withPendingApproval)).toBe(false);

    // Unconfirmed brief (waiting_human) -> ineligible
    const withUnconfirmedBrief = {
      ...active,
      brief: {
        title: "Plan",
        goal: "Ship",
        acceptance: ["ok"],
        estimatedRoles: [],
        risks: [],
        submittedAt: NOW + 2,
      },
    };
    expect(hasWaitingHumanCondition(withUnconfirmedBrief)).toBe(true);
    expect(isCaptainKeepaliveEligible(withUnconfirmedBrief)).toBe(false);

    // Confirmed brief -> eligible
    const withConfirmedBrief = {
      ...withUnconfirmedBrief,
      brief: { ...withUnconfirmedBrief.brief, confirmedAt: NOW + 3 },
    };
    expect(hasWaitingHumanCondition(withConfirmedBrief)).toBe(false);
    expect(isCaptainKeepaliveEligible(withConfirmedBrief)).toBe(true);

    // brief-confirm gate with null brief -> ineligible
    const withNullBriefConfirmGate = {
      ...active,
      gate: "brief-confirm" as const,
      mode: "team" as const,
      brief: null,
    };
    expect(hasWaitingHumanCondition(withNullBriefConfirmGate)).toBe(true);
    expect(isCaptainKeepaliveEligible(withNullBriefConfirmGate)).toBe(false);

    // Orphan active lease on a terminal task (or mismatched activeAttemptId) -> ineligible (F2)
    const orphanTerminalTask = {
      ...active,
      tasks: {
        ...active.tasks,
        T1: { ...active.tasks.T1!, status: "done" as const },
      },
    };
    expect(isCaptainKeepaliveEligible(orphanTerminalTask)).toBe(false);

    const mismatchedAttempt = {
      ...active,
      tasks: {
        ...active.tasks,
        T1: { ...active.tasks.T1!, activeAttemptId: "att-other" },
      },
    };
    expect(isCaptainKeepaliveEligible(mismatchedAttempt)).toBe(false);
  });

  it("evaluates shouldTaskCompletionWakeCaptain smart noise-reduction rules", () => {
    const base = makeRunState({ mode: "contract" });
    const added = addTasksToRun(
      base,
      [
        makeTaskInput({ id: "T1", kind: "implementation", title: "Impl 1", inScope: ["a.ts"] }),
        makeTaskInput({ id: "T2", kind: "implementation", title: "Impl 2", inScope: ["b.ts"] }),
        makeTaskInput({ id: "RS", kind: "research", title: "Research", isolation: "read-only", inScope: [] }),
        makeTaskInput({ id: "AR", kind: "architecture", title: "Arch", isolation: "read-only", inScope: [] }),
      ],
      NOW,
    );
    expect(added.ok).toBe(true);
    if (!added.ok) return;
    const state = added.value.state;

    // 1. contract mode, other todo/doing tasks remain, impl -> false (buffer)
    expect(shouldTaskCompletionWakeCaptain(state, state.tasks.T1!)).toBe(false);

    // 2. research & architecture always wake
    expect(shouldTaskCompletionWakeCaptain(state, state.tasks.RS!)).toBe(true);
    expect(shouldTaskCompletionWakeCaptain(state, state.tasks.AR!)).toBe(true);

    // 3. delegation & none modes always wake
    expect(shouldTaskCompletionWakeCaptain({ ...state, mode: "delegation" }, state.tasks.T1!)).toBe(true);
    expect(shouldTaskCompletionWakeCaptain({ ...state, mode: "none" }, state.tasks.T1!)).toBe(true);

    // 4. DAG quiescent (no other todo or doing tasks) wakes captain when mergeQueue is empty
    const quiescent = {
      ...state,
      tasks: {
        T1: { ...state.tasks.T1!, status: "done" as const },
        T2: { ...state.tasks.T2!, status: "done" as const },
      },
    };
    expect(shouldTaskCompletionWakeCaptain(quiescent, quiescent.tasks.T1!)).toBe(true);

    // 5. DAG quiescent but mergeQueue has queued/merging entry -> suppress wake in team/contract
    const makeMqEntry = (
      id: string,
      taskId: string,
      status: "queued" | "merging" | "merged" | "conflict" | "smoke_failed" | "failed" | "aborted",
    ) => ({
      id,
      taskId,
      attemptId: `att-${id}`,
      branchName: `orch/${taskId}`,
      resultTreeHash: "deadbeef",
      status,
      conflictFiles: [],
      enqueuedAt: NOW,
      updatedAt: NOW,
    });

    const withQueuedMerge = {
      ...quiescent,
      mergeQueue: [makeMqEntry("mq-1", "T1", "queued")],
    };
    expect(shouldTaskCompletionWakeCaptain(withQueuedMerge, quiescent.tasks.T1!)).toBe(false);
    expect(
      shouldTaskCompletionWakeCaptain({ ...withQueuedMerge, mode: "team" }, quiescent.tasks.T1!),
    ).toBe(false);
    // delegation/none and research/architecture still wake even when mergeQueue is queued
    expect(
      shouldTaskCompletionWakeCaptain({ ...withQueuedMerge, mode: "delegation" }, quiescent.tasks.T1!),
    ).toBe(true);
    expect(
      shouldTaskCompletionWakeCaptain({ ...withQueuedMerge, mode: "none" }, quiescent.tasks.T1!),
    ).toBe(true);
    expect(shouldTaskCompletionWakeCaptain(withQueuedMerge, state.tasks.RS!)).toBe(true);
    expect(shouldTaskCompletionWakeCaptain(withQueuedMerge, state.tasks.AR!)).toBe(true);

    const withMerging = {
      ...quiescent,
      mergeQueue: [makeMqEntry("mq-2", "T1", "merging")],
    };
    expect(shouldTaskCompletionWakeCaptain(withMerging, quiescent.tasks.T1!)).toBe(false);

    // Non-pending merge statuses do not suppress wake
    for (const status of ["merged", "conflict", "smoke_failed", "failed", "aborted"] as const) {
      const withDoneMerge = {
        ...quiescent,
        mergeQueue: [makeMqEntry(`mq-${status}`, "T1", status)],
      };
      expect(shouldTaskCompletionWakeCaptain(withDoneMerge, quiescent.tasks.T1!)).toBe(true);
    }
  });

  it("evaluates shouldMergeSuccessWakeCaptain smart noise-reduction rules", () => {
    const base = makeRunState({ mode: "team" });
    const added = addTasksToRun(
      base,
      [
        makeTaskInput({ id: "T1", kind: "implementation", title: "Impl 1", inScope: ["a.ts"] }),
        makeTaskInput({ id: "T2", kind: "implementation", title: "Impl 2", inScope: ["b.ts"] }),
        makeTaskInput({ id: "T3", kind: "implementation", title: "Impl 3", inScope: ["c.ts"] }),
      ],
      NOW,
    );
    expect(added.ok).toBe(true);
    if (!added.ok) return;

    const makeMqEntry = (
      id: string,
      taskId: string,
      status: "queued" | "merging" | "merged" | "conflict" | "smoke_failed" | "failed" | "aborted",
    ) => ({
      id,
      taskId,
      attemptId: `att-${id}`,
      branchName: `orch/${taskId}`,
      resultTreeHash: "cafebabe",
      status,
      conflictFiles: [],
      enqueuedAt: NOW,
      updatedAt: NOW,
    });

    const state = added.value.state;
    const allDone = {
      ...state,
      tasks: {
        T1: { ...state.tasks.T1!, status: "done" as const },
        T2: { ...state.tasks.T2!, status: "cancelled" as const },
        T3: { ...state.tasks.T3!, status: "failed" as const },
      },
      mergeQueue: [makeMqEntry("mq-1", "T1", "merged")],
    };

    // 1. delegation & none always wake even with active tasks and queued merges
    const busy = {
      ...state,
      tasks: {
        ...state.tasks,
        T1: { ...state.tasks.T1!, status: "done" as const },
        T2: { ...state.tasks.T2!, status: "doing" as const },
      },
      mergeQueue: [
        makeMqEntry("mq-1", "T1", "merged"),
        makeMqEntry("mq-2", "T2", "queued"),
      ],
    };
    expect(shouldMergeSuccessWakeCaptain({ ...busy, mode: "delegation" }, "T1")).toBe(true);
    expect(shouldMergeSuccessWakeCaptain({ ...busy, mode: "none" }, "T1")).toBe(true);

    // 2. blocking mergeQueue statuses always wake even when other tasks/merges are active
    for (const status of ["conflict", "smoke_failed", "failed"] as const) {
      const blocked = {
        ...busy,
        mergeQueue: [
          makeMqEntry("mq-1", "T1", "merged"),
          makeMqEntry("mq-2", "T2", "queued"),
          makeMqEntry("mq-b", "T3", status),
        ],
      };
      expect(shouldMergeSuccessWakeCaptain(blocked, "T1")).toBe(true);
      expect(shouldMergeSuccessWakeCaptain({ ...blocked, mode: "contract" }, "T1")).toBe(true);
    }

    // 3. other active tasks (todo or doing) suppress wake
    expect(shouldMergeSuccessWakeCaptain(busy, "T1")).toBe(false);
    const otherTodoOnly = {
      ...allDone,
      tasks: {
        ...allDone.tasks,
        T2: { ...allDone.tasks.T2!, status: "todo" as const },
      },
    };
    expect(shouldMergeSuccessWakeCaptain(otherTodoOnly, "T1")).toBe(false);
    expect(shouldMergeSuccessWakeCaptain({ ...otherTodoOnly, mode: "contract" }, "T1")).toBe(false);

    // mergedTaskId itself is excluded from active-task check
    const selfStillDoing = {
      ...allDone,
      tasks: {
        ...allDone.tasks,
        T1: { ...allDone.tasks.T1!, status: "doing" as const },
      },
    };
    expect(shouldMergeSuccessWakeCaptain(selfStillDoing, "T1")).toBe(true);

    // remaining queued or merging entry suppresses wake even when DAG is terminal
    expect(
      shouldMergeSuccessWakeCaptain(
        { ...allDone, mergeQueue: [makeMqEntry("mq-1", "T1", "merged"), makeMqEntry("mq-2", "T2", "queued")] },
        "T1",
      ),
    ).toBe(false);
    expect(
      shouldMergeSuccessWakeCaptain(
        { ...allDone, mergeQueue: [makeMqEntry("mq-1", "T1", "merged"), makeMqEntry("mq-2", "T2", "merging")] },
        "T1",
      ),
    ).toBe(false);

    // 4. DAG & mergeQueue quiescent (empty or only merged/aborted) wakes captain
    expect(shouldMergeSuccessWakeCaptain(allDone, "T1")).toBe(true);
    expect(
      shouldMergeSuccessWakeCaptain({ ...allDone, mode: "contract" }, "T1"),
    ).toBe(true);
    expect(
      shouldMergeSuccessWakeCaptain(
        { ...allDone, mergeQueue: [makeMqEntry("mq-1", "T1", "merged"), makeMqEntry("mq-a", "T2", "aborted")] },
        "T1",
      ),
    ).toBe(true);
    expect(shouldMergeSuccessWakeCaptain({ ...allDone, mergeQueue: [] }, "T1")).toBe(true);
  });

  it("prunes stale cold_boot_paused and run_paused notices when active and preserves them when paused", () => {
    let base = makeRunState({ status: "active" });
    const e1 = enqueueCaptainOutbox(
      base,
      {
        source: "kernel_event",
        kind: "cold_boot_paused",
        fromRole: "kernel",
        text: "[cold_boot_paused] stale cold boot pause",
        wakeRequired: true,
      },
      NOW,
    );
    expect(e1.enqueued).toBe(true);
    if (!e1.enqueued) return;
    base = e1.state;

    const e2 = enqueueCaptainOutbox(
      base,
      {
        source: "kernel_event",
        kind: "run_paused",
        fromRole: "kernel",
        text: "[run_paused] stale run pause",
        wakeRequired: true,
      },
      NOW + 1,
    );
    expect(e2.enqueued).toBe(true);
    if (!e2.enqueued) return;
    base = e2.state;

    // 1. Only stale pause notices on active run -> dropped & short-circuit shouldSend=false
    const onlyStale = prepareCaptainOutboxBatch(base, "b-stale-only", NOW + 2);
    expect(onlyStale.shouldSend).toBe(false);
    expect(onlyStale.batchItems).toEqual([]);
    expect(onlyStale.remainingCount).toBe(0);
    expect(onlyStale.droppedItems.map((i) => ({ kind: i.kind, status: i.status, dropReason: i.dropReason }))).toEqual([
      { kind: "cold_boot_paused", status: "dropped", dropReason: "superseded_by_run_active" },
      { kind: "run_paused", status: "dropped", dropReason: "superseded_by_run_active" },
    ]);
    expect(onlyStale.state.captainOutbox).toEqual([]);

    // 2. Active run with stale pause notices + surviving wake item -> only surviving item sent
    const e3 = enqueueCaptainOutbox(
      base,
      {
        source: "member_report",
        kind: "blocker",
        fromRole: "engineer-1",
        text: "live blocker",
        wakeRequired: true,
      },
      NOW + 3,
    );
    expect(e3.enqueued).toBe(true);
    if (!e3.enqueued) return;
    const mixed = prepareCaptainOutboxBatch(e3.state, "b-mixed", NOW + 4);
    expect(mixed.shouldSend).toBe(true);
    expect(mixed.batchItems.map((i) => i.kind)).toEqual(["blocker"]);
    expect(mixed.droppedItems.map((i) => ({ kind: i.kind, dropReason: i.dropReason }))).toEqual([
      { kind: "cold_boot_paused", dropReason: "superseded_by_run_active" },
      { kind: "run_paused", dropReason: "superseded_by_run_active" },
    ]);

    // 3. Paused run MUST preserve cold_boot_paused and run_paused notices
    const paused = prepareCaptainOutboxBatch(
      { ...base, status: "paused" },
      "b-paused-keep",
      NOW + 5,
    );
    expect(paused.shouldSend).toBe(true);
    expect(paused.droppedItems).toEqual([]);
    expect(paused.batchItems.map((i) => i.kind)).toEqual(["cold_boot_paused", "run_paused"]);

    // 4. Non-active status (awaiting_brief) also preserves them
    const awaitingBrief = prepareCaptainOutboxBatch(
      { ...base, status: "awaiting_brief" },
      "b-awaiting-keep",
      NOW + 6,
    );
    expect(awaitingBrief.shouldSend).toBe(true);
    expect(awaitingBrief.droppedItems).toEqual([]);
    expect(awaitingBrief.batchItems.map((i) => i.kind)).toEqual(["cold_boot_paused", "run_paused"]);
  });

  it("recordCommLog increments commSeq & eventSeq and emits comm.logged event", () => {
    const state = makeRunState();
    const res1 = recordCommLog(
      state,
      {
        direction: "member_to_captain",
        fromRole: "engineer-1",
        toRole: "captain",
        kind: "blocker",
        text: "missing env var",
        taskId: "T1",
        attemptId: "att-1",
        leaseEpoch: 1,
        refs: ["note:env"],
      },
      NOW,
    );
    expect(res1.state.commSeq).toBe(1);
    expect(res1.state.eventSeq).toBe(1);
    expect(res1.entry).toMatchObject({
      seq: 1,
      runId: state.runId,
      direction: "member_to_captain",
      kind: "blocker",
      taskId: "T1",
      refs: ["note:env"],
      deliveryStatus: "logged",
    });
    expect(res1.events[0]).toMatchObject({
      seq: 1,
      type: "comm.logged",
      commSeq: 1,
      fromRole: "engineer-1",
      toRole: "captain",
      kind: "blocker",
      taskId: "T1",
    });

    const res2 = recordCommLog(
      res1.state,
      {
        direction: "captain_to_member",
        fromRole: "captain",
        toRole: "engineer-1",
        kind: "direct",
        text: "use mock",
        deliveryStatus: "delivered",
        deliveredAt: NOW + 5,
      },
      NOW + 5,
    );
    expect(res2.state.commSeq).toBe(2);
    expect(res2.state.eventSeq).toBe(2);
    expect(res2.entry.deliveryStatus).toBe("delivered");
  });

  it("enforces run_closed rejection, text truncation, dedup sliding window, and clearCaptainDedupPrefix", () => {
    const closed = makeRunState({ status: "closed" });
    const rejected = enqueueCaptainOutbox(
      closed,
      { source: "member_report", kind: "blocker", fromRole: "engineer-1", text: "hi", wakeRequired: true },
      NOW,
    );
    expect(rejected.enqueued).toBe(false);
    if (!rejected.enqueued) expect(rejected.reason).toBe("run_closed");

    let state = makeRunState();
    const longText = "a".repeat(CAPTAIN_OUTBOX_MAX_TEXT_CHARS + 500);
    const enq1 = enqueueCaptainOutbox(
      state,
      {
        source: "kernel_event",
        kind: "permission_waiting",
        fromRole: "engineer-1",
        dedupKey: "perm:engineer-1:1",
        text: longText,
        wakeRequired: true,
      },
      NOW,
    );
    expect(enq1.enqueued).toBe(true);
    if (!enq1.enqueued) return;
    expect(enq1.item.text.length).toBeLessThanOrEqual(CAPTAIN_OUTBOX_MAX_TEXT_CHARS);
    expect(enq1.shouldScheduleFlush).toBe(true);
    state = enq1.state;

    // Duplicate dedupKey rejected
    const dup = enqueueCaptainOutbox(
      state,
      {
        source: "kernel_event",
        kind: "permission_waiting",
        fromRole: "engineer-1",
        dedupKey: "perm:engineer-1:1",
        text: "again",
        wakeRequired: true,
      },
      NOW + 1,
    );
    expect(dup.enqueued).toBe(false);
    if (!dup.enqueued) expect(dup.reason).toBe("dedup");

    // Sliding window caps at CAPTAIN_DEDUP_WINDOW_SIZE (500)
    for (let i = 0; i < CAPTAIN_DEDUP_WINDOW_SIZE + 5; i += 1) {
      const r = enqueueCaptainOutbox(
        state,
        {
          source: "member_report",
          kind: "progress",
          fromRole: "engineer-1",
          dedupKey: `k:${i}`,
          text: `step ${i}`,
          wakeRequired: false,
        },
        NOW + 10 + i,
      );
      expect(r.enqueued).toBe(true);
      if (r.enqueued) state = r.state;
    }
    expect(state.captainDedupKeys.length).toBe(CAPTAIN_DEDUP_WINDOW_SIZE);
    expect(state.captainDedupKeys).not.toContain("perm:engineer-1:1");
    expect(state.captainDedupKeys).toContain(`k:${CAPTAIN_DEDUP_WINDOW_SIZE + 4}`);

    // Re-adding a prefix key then clearing it allows re-notification
    const p = enqueueCaptainOutbox(
      state,
      {
        source: "kernel_event",
        kind: "permission_waiting",
        fromRole: "engineer-1",
        dedupKey: "perm:engineer-1:2",
        text: "waiting",
        wakeRequired: true,
      },
      NOW + 1000,
    );
    expect(p.enqueued).toBe(true);
    if (!p.enqueued) return;
    const cleared = clearCaptainDedupPrefix(p.state, "perm:engineer-1:");
    expect(cleared.captainDedupKeys.some((k) => k.startsWith("perm:engineer-1:"))).toBe(false);
    const readded = enqueueCaptainOutbox(
      cleared,
      {
        source: "kernel_event",
        kind: "permission_waiting",
        fromRole: "engineer-1",
        dedupKey: "perm:engineer-1:2",
        text: "waiting again",
        wakeRequired: true,
      },
      NOW + 1001,
    );
    expect(readded.enqueued).toBe(true);
  });

  it("handles JIT lease/task pruning, empty-batch short-circuit, inflight/retry/complete, and cold-boot reset", () => {
    const base = makeRunState({
      members: {
        m1: makeMember("m1", DEV_A_REF),
        m2: makeMember("m2", DEV_B_REF),
        m3: makeMember("m3", REVIEWER_REF),
        m4: makeMember("m4", { hostId: "local", workspaceId: "ws", agentId: "a4" }),
      },
    });
    // 4 active members -> bufferLimit = ceil(4 * 0.75) = 3
    const added = addTasksToRun(
      base,
      [
        makeTaskInput({ id: "T1", title: "Active", inScope: ["1.ts"] }),
        makeTaskInput({ id: "T2", title: "Done task", inScope: ["2.ts"] }),
        makeTaskInput({ id: "T3", title: "Revoked task", inScope: ["3.ts"] }),
      ],
      NOW,
    );
    expect(added.ok).toBe(true);
    if (!added.ok) return;

    const l1 = issueLease(added.value.state, { attemptId: "att-1", taskId: "T1", role: "m1", agentRef: DEV_A_REF, baseCommit: null, worktreePath: null, branchName: null }, NOW + 1);
    expect(l1.ok).toBe(true);
    if (!l1.ok) return;
    let state = {
      ...l1.value.state,
      tasks: {
        ...l1.value.state.tasks,
        T2: { ...l1.value.state.tasks.T2!, status: "done" as const },
      },
      leases: {
        ...l1.value.state.leases,
        "att-revoked": {
          ...l1.value.lease,
          attemptId: "att-revoked",
          taskId: "T3",
          status: "revoked" as const,
        },
      },
    };

    // Enqueue 1 surviving progress (buffer 1/3) -> shouldScheduleFlush = false
    const p1 = enqueueCaptainOutbox(
      state,
      { source: "member_report", kind: "progress", fromRole: "m1", taskId: "T1", attemptId: "att-1", leaseEpoch: 1, text: "working on T1", wakeRequired: false },
      NOW + 2,
    );
    expect(p1.enqueued).toBe(true);
    if (!p1.enqueued) return;
    expect(p1.shouldScheduleFlush).toBe(false);
    expect(p1.bufferFull).toBe(false);
    state = p1.state;

    // Enqueue progress for already-done T2 -> will be dropped as superseded_by_task_done
    const pDone = enqueueCaptainOutbox(
      state,
      { source: "member_report", kind: "progress", fromRole: "m2", taskId: "T2", text: "stale progress", wakeRequired: false },
      NOW + 3,
    );
    expect(pDone.enqueued).toBe(true);
    if (!pDone.enqueued) return;
    state = pDone.state;

    // Enqueue blocker for revoked lease -> will be dropped as stale_lease_or_task
    const pRevoked = enqueueCaptainOutbox(
      state,
      { source: "member_report", kind: "blocker", fromRole: "m3", taskId: "T3", attemptId: "att-revoked", text: "stale blocker", wakeRequired: true },
      NOW + 4,
    );
    expect(pRevoked.enqueued).toBe(true);
    if (!pRevoked.enqueued) return;
    state = pRevoked.state;

    // Short-circuit: after dropping pDone & pRevoked, only 1 piggyback remains (< limit 10) and 0 wakeItems!
    const short = prepareCaptainOutboxBatch(state, "batch-0", NOW + 5);
    expect(short.shouldSend).toBe(false);
    expect(short.batchItems).toEqual([]);
    expect(short.droppedItems.map((d) => ({ text: d.text, dropReason: d.dropReason }))).toEqual([
      { text: "stale progress", dropReason: "superseded_by_task_done" },
      { text: "stale blocker", dropReason: "stale_lease_or_task" },
    ]);
    // Dropped items cleaned from outbox; surviving progress stays pending
    expect(short.state.captainOutbox).toHaveLength(1);
    expect(short.state.captainOutbox[0]?.status).toBe("pending");
    state = short.state;

    // Force drain clears surviving piggyback item even below buffer limit (slow tier / tool piggyback)
    const forced = prepareCaptainOutboxBatch(state, "batch-force", NOW + 5, undefined, {
      forceDrainPiggyback: true,
    });
    expect(forced.shouldSend).toBe(true);
    expect(forced.batchItems.map((i) => i.text)).toEqual(["working on T1"]);

    // Enqueue a valid wake item (blocker on active T1/att-1) -> triggers flush carrying piggybacked progress too
    const wake = enqueueCaptainOutbox(
      state,
      { source: "member_report", kind: "blocker", fromRole: "m1", taskId: "T1", attemptId: "att-1", leaseEpoch: 1, text: "need API key", refs: ["note:keys"], wakeRequired: true },
      NOW + 6,
    );
    expect(wake.enqueued).toBe(true);
    if (!wake.enqueued) return;
    expect(wake.shouldScheduleFlush).toBe(true);

    const prepared = prepareCaptainOutboxBatch(wake.state, "batch-1", NOW + 7);
    expect(prepared.shouldSend).toBe(true);
    // Priority order: wakeRequired ("need API key") before low-priority piggyback ("working on T1")
    expect(prepared.batchItems.map((i) => i.text)).toEqual(["need API key", "working on T1"]);
    expect(prepared.batchItems.every((i) => i.status === "inflight" && i.batchId === "batch-1")).toBe(true);

    // Failed delivery reverts to pending with incremented retryCount
    const failed = completeCaptainOutboxBatch(prepared.state, "batch-1", false, NOW + 8);
    expect(failed.events).toEqual([]);
    expect(failed.state.captainOutbox.every((i) => i.status === "pending" && i.batchId === null && i.retryCount === 1)).toBe(true);

    // Re-prepare & simulate cold-boot reset
    const reprepared = prepareCaptainOutboxBatch(failed.state, "batch-2", NOW + 9);
    const reset = resetInflightCaptainOutbox(reprepared.state, NOW + 10);
    expect(reset.resetCount).toBe(2);
    expect(reset.state.captainOutbox.every((i) => i.status === "pending" && i.batchId === null)).toBe(true);

    // Re-prepare & complete delivered=true
    const reprepared2 = prepareCaptainOutboxBatch(reset.state, "batch-3", NOW + 11);
    const done = completeCaptainOutboxBatch(reprepared2.state, "batch-3", true, NOW + 12, 2);
    expect(done.state.captainOutbox).toEqual([]);
    expect(done.events[0]).toMatchObject({
      type: "captain.batch_delivered",
      batchId: "batch-3",
      count: 2,
      droppedCount: 2,
    });
  });

  it("manages captainWakePaused latch and suppresses scheduling/sending while paused", () => {
    const base = makeRunState();
    const paused = setCaptainWakePaused(base, true, "rate_limit", NOW);
    expect(paused.state.captainWakePaused).toBe(true);
    expect(paused.events[0]).toMatchObject({ type: "captain.wake_paused", reason: "rate_limit" });

    // No-op when unchanged
    expect(setCaptainWakePaused(paused.state, true, "dup", NOW + 1).events).toEqual([]);

    // Enqueue while paused sets shouldScheduleFlush = false
    const enq = enqueueCaptainOutbox(
      paused.state,
      { source: "kernel_event", kind: "task_completed", fromRole: "kernel", text: "T1 done", wakeRequired: true },
      NOW + 2,
    );
    expect(enq.enqueued).toBe(true);
    if (!enq.enqueued) return;
    expect(enq.shouldScheduleFlush).toBe(false);

    // prepareCaptainOutboxBatch refuses to send while paused
    const blocked = prepareCaptainOutboxBatch(enq.state, "b-paused", NOW + 3);
    expect(blocked.shouldSend).toBe(false);

    // Resume emits event and allows flushing
    const resumed = setCaptainWakePaused(enq.state, false, "manual", NOW + 4);
    expect(resumed.state.captainWakePaused).toBe(false);
    expect(resumed.events[0]).toMatchObject({ type: "captain.wake_resumed", reason: "manual" });

    const ready = prepareCaptainOutboxBatch(resumed.state, "b-ok", NOW + 5);
    expect(ready.shouldSend).toBe(true);
    expect(ready.batchItems).toHaveLength(1);
  });

  it("formats <orchestrator_inbox> XML with non-empty partitions and escaped attributes/text", () => {
    const xml = formatCaptainInboxBatch("run\"1", "b&1", [
      {
        id: "i1",
        seq: 1,
        createdAt: NOW,
        source: "kernel_event",
        kind: "lease_stalled",
        fromRole: "kernel",
        taskId: "T1",
        attemptId: "att-1",
        leaseEpoch: 2,
        refs: [],
        text: "stalled <T1>",
        wakeRequired: true,
        status: "inflight",
        batchId: "b&1",
        dropReason: null,
        retryCount: 0,
        deliveredAt: null,
      },
      {
        id: "i2",
        seq: 2,
        createdAt: NOW,
        source: "member_report",
        kind: "blocker",
        fromRole: "engineer-1",
        taskId: "T1",
        attemptId: "att-1",
        leaseEpoch: 2,
        refs: ["note:spec", "T1"],
        text: "blocked by \"auth\"",
        wakeRequired: true,
        status: "inflight",
        batchId: "b&1",
        dropReason: null,
        retryCount: 0,
        deliveredAt: null,
      },
      {
        id: "i3",
        seq: 3,
        createdAt: NOW,
        source: "member_report",
        kind: "progress",
        fromRole: "engineer-2",
        taskId: "T2",
        attemptId: "att-2",
        leaseEpoch: 1,
        refs: [],
        text: "50% done",
        wakeRequired: false,
        status: "inflight",
        batchId: "b&1",
        dropReason: null,
        retryCount: 0,
        deliveredAt: null,
      },
    ]);

    expect(xml).toContain('<orchestrator_inbox batch_id="b&amp;1" batch_size="3" run_id="run&quot;1">');
    expect(xml).toContain("<kernel_events>");
    expect(xml).toContain('role="kernel" taskId="T1" leaseEpoch="2">stalled &lt;T1&gt;</event>');
    expect(xml).toContain("<member_reports>");
    expect(xml).toContain('role="engineer-1" taskId="T1" leaseEpoch="2" refs="note:spec,T1">blocked by "auth"</report>');
    expect(xml).toContain('<progress_summary count="1">');
    expect(xml).toContain('role="engineer-2" taskId="T2" leaseEpoch="1">50% done</item>');
    expect(xml).toContain("<handling_directive>");
    expect(xml).toContain("never call wait_agent");
    expect(xml).toContain("</orchestrator_inbox>");

    // Empty sections omitted
    const progressOnly = formatCaptainInboxBatch("r1", "b2", [
      {
        id: "i3",
        seq: 3,
        createdAt: NOW,
        source: "member_report",
        kind: "progress",
        fromRole: "engineer-2",
        taskId: null,
        attemptId: null,
        leaseEpoch: 0,
        refs: [],
        text: "ok",
        wakeRequired: false,
        status: "inflight",
        batchId: "b2",
        dropReason: null,
        retryCount: 0,
        deliveredAt: null,
      },
    ]);
    expect(progressOnly).not.toContain("<kernel_events>");
    expect(progressOnly).not.toContain("<member_reports>");
    expect(progressOnly).toContain('<progress_summary count="1">');
  });

  it("handles member pendingDeliveries expiration, lease scoping (F-01), and pruneStaleMemberDeliveries", () => {
    const base = makeRunState({
      members: { "engineer-1": makeMember("engineer-1", DEV_A_REF) },
    });
    const added = addTasksToRun(
      base,
      [
        makeTaskInput({ id: "task-A", title: "Task A", role: "engineer-1" }),
        makeTaskInput({ id: "task-B", title: "Task B", role: "engineer-1" }),
      ],
      NOW,
    );
    expect(added.ok).toBe(true);
    if (!added.ok) return;

    const leaseB = issueLease(
      added.value.state,
      { attemptId: "att-B", taskId: "task-B", role: "engineer-1", agentRef: DEV_A_REF, baseCommit: null, worktreePath: null, branchName: null },
      NOW + 1,
    );
    expect(leaseB.ok).toBe(true);
    if (!leaseB.ok) return;

    // 1. Scope mismatch on task-A must NOT inherit att-B / epoch=1
    const scopedToA = enqueueMemberPendingDelivery(
      leaseB.value.state,
      "engineer-1",
      { from: "captain", text: "for-A", taskId: "task-A" },
      NOW + 2,
    );
    expect(scopedToA.ok).toBe(true);
    if (!scopedToA.ok) return;
    expect(scopedToA.value.delivery.attemptId).toBeNull();
    expect(scopedToA.value.delivery.leaseEpoch).toBe(0);

    // 2. Active lease delivery + expired delivery + untagged idle delivery
    const forB = enqueueMemberPendingDelivery(
      scopedToA.value.state,
      "engineer-1",
      { from: "captain", text: "for-B", refs: ["note:b"] },
      NOW + 3,
    );
    expect(forB.ok).toBe(true);
    if (!forB.ok) return;
    const expB = enqueueMemberPendingDelivery(
      forB.value.state,
      "engineer-1",
      { from: "captain", text: "expired-B", ttlMs: 10 },
      NOW + 4,
    );
    expect(expB.ok).toBe(true);
    if (!expB.ok) return;

    // Prune stale removes expired and att-B while preserving task-A (attemptId=null)
    const pruned = pruneStaleMemberDeliveries(expB.value.state, "engineer-1", "att-B", NOW + 20);
    expect(pruned.prunedCount).toBe(2);
    expect(pruned.state.members["engineer-1"]?.pendingDeliveries.map((d) => d.text)).toEqual(["for-A"]);

    // Drain while on att-B does NOT leak task-A message
    const drainedB = drainMemberPendingDeliveries(pruned.state, "engineer-1", NOW + 21, {
      epochOverride: 1,
      attemptIdOverride: "att-B",
    });
    expect(drainedB.deliveries).toEqual([]);
    expect(drainedB.state.members["engineer-1"]?.pendingDeliveries.map((d) => d.text)).toEqual(["for-A"]);

    // Drain expires stale messages too
    const expiredDrain = drainMemberPendingDeliveries(drainedB.state, "engineer-1", NOW + 60 * 60_000);
    expect(expiredDrain.deliveries).toEqual([]);
    expect(expiredDrain.expiredCount).toBe(1);
    expect(expiredDrain.state.members["engineer-1"]?.pendingDeliveries).toEqual([]);
  });

  it("validates SharedNoteMeta key, size, and optimistic expectedRevision concurrency", () => {
    const base = makeRunState();

    // Invalid key rejected
    const badKey = recordSharedNoteMeta(
      base,
      { key: "../secret", title: "Bad", authorRole: "captain", bytes: 10 },
      NOW,
    );
    expect(badKey.ok).toBe(false);
    if (!badKey.ok) expect(badKey.error.code).toBe("ERR_CONTRACT_VIOLATION");

    // Oversized note rejected
    const tooBig = recordSharedNoteMeta(
      base,
      { key: "big", title: "Big", authorRole: "captain", bytes: SHARED_NOTE_MAX_BYTES + 1 },
      NOW,
    );
    expect(tooBig.ok).toBe(false);
    if (!tooBig.ok) expect(tooBig.error.code).toBe("ERR_CONTRACT_VIOLATION");

    // expectedRevision on nonexistent note fails
    const missingRev = recordSharedNoteMeta(
      base,
      { key: "arch", title: "Arch", authorRole: "captain", bytes: 100, expectedRevision: 1 },
      NOW,
    );
    expect(missingRev.ok).toBe(false);
    if (!missingRev.ok) expect(missingRev.error.code).toBe("ERR_CONTRACT_VIOLATION");

    // Create rev 1
    const v1 = recordSharedNoteMeta(
      base,
      { key: "arch", title: "Arch v1", authorRole: "engineer-1", bytes: 120 },
      NOW,
    );
    expect(v1.ok).toBe(true);
    if (!v1.ok) return;
    expect(v1.value.meta).toMatchObject({
      key: "arch",
      revision: 1,
      authorRole: "engineer-1",
      updatedByRole: "engineer-1",
      bytes: 120,
    });
    expect(v1.value.events[0]).toMatchObject({
      type: "note.updated",
      key: "arch",
      revision: 1,
      bytes: 120,
    });

    // Stale expectedRevision fails
    const conflict = recordSharedNoteMeta(
      v1.value.state,
      { key: "arch", title: "Arch conflict", authorRole: "captain", bytes: 150, expectedRevision: 2 },
      NOW + 1,
    );
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) expect(conflict.error.code).toBe("ERR_CONTRACT_VIOLATION");

    // Matching expectedRevision bumps to rev 2 and preserves original authorRole
    const v2 = recordSharedNoteMeta(
      v1.value.state,
      { key: "arch", title: "Arch v2", authorRole: "captain", bytes: 200, expectedRevision: 1 },
      NOW + 2,
    );
    expect(v2.ok).toBe(true);
    if (!v2.ok) return;
    expect(v2.value.meta).toMatchObject({
      key: "arch",
      revision: 2,
      authorRole: "engineer-1",
      updatedByRole: "captain",
      createdAt: NOW,
      updatedAt: NOW + 2,
      bytes: 200,
    });
  });

  it("includes slim single-line reporting instructions in member system prompts (zh & en)", () => {
    const tier = makeTopology().tiers.dev!;
    const zhPrompt = buildMemberSystemPrompt("engineer-1", tier, "", "zh", "mixed-team");
    expect(zhPrompt).toContain("member_report");
    expect(zhPrompt).toContain("member_note");
    expect(zhPrompt).toContain("note:<key>");
    expect(zhPrompt).toContain("AttemptLease");
    expect(zhPrompt).toContain("member_task(done)");
    expect(zhPrompt).toContain("member_verdict");
    expect(zhPrompt).toContain("member_plan");
    expect(zhPrompt).toContain("planText");
    expect(zhPrompt).not.toContain("member_board");
    expect(zhPrompt).not.toContain("#announcements");
    expect(t("zh", "member.system.reporting").length).toBeLessThan(800);

    const enPrompt = buildMemberSystemPrompt("engineer-1", tier, "", "en", "mixed-team");
    expect(enPrompt).toContain("member_report");
    expect(enPrompt).toContain("member_note");
    expect(enPrompt).toContain("note:<key>");
    expect(enPrompt).toContain("AttemptLease");
    expect(enPrompt).toContain("member_task(done)");
    expect(enPrompt).toContain("member_plan");
    expect(enPrompt).toContain("planText");
    expect(enPrompt).toContain("member_verdict");
    expect(enPrompt).not.toContain("member_board");
    expect(enPrompt).not.toContain("#announcements");
  });
});
