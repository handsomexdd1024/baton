import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  ORCH_INBOX_VERSION,
  parseOrchestratorInbox,
} from "../../../packages/paseo-plugin/client/inbox/parseInbox";
import { inboxRenderDataSchema } from "../../../packages/paseo-plugin/client/inbox/schema";
import {
  assertIsolatedHome,
  buildSeededInboxXml,
} from "../fixtures/seeder";
import { expect, test } from "../fixtures/test";

function realOsHome(): string {
  try {
    const info = os.userInfo();
    if (info?.homedir && info.homedir.trim()) return info.homedir.trim();
  } catch {
    // Fallback when OS passwd entry is unavailable.
  }
  return os.homedir();
}

test.describe("Seeder isolation guards & host-gated surface matrix", () => {
  test("assertIsolatedHome rejects production HOME, Paseo, Baton, Orchestrator, symlink traversals, overridden HOME, and custom env paths", () => {
    const userHome = realOsHome();
    const safeTmp = path.join(os.tmpdir(), "baton-l1-safe-check");

    expect(() => assertIsolatedHome("")).toThrow();
    expect(() => assertIsolatedHome("/")).toThrow();
    expect(() => assertIsolatedHome(userHome)).toThrow();
    expect(() => assertIsolatedHome(path.join(userHome, ".config"))).toThrow();
    expect(() => assertIsolatedHome(path.join(userHome, ".local"))).toThrow();
    expect(() =>
      assertIsolatedHome(path.join(userHome, ".local", "share")),
    ).toThrow();
    expect(() =>
      assertIsolatedHome(path.join(userHome, ".local", "share", "paseo")),
    ).toThrow();
    expect(() =>
      assertIsolatedHome(path.join(userHome, ".paseo", "daemon")),
    ).toThrow();
    expect(() =>
      assertIsolatedHome(path.join(userHome, ".config", "baton")),
    ).toThrow();
    expect(() =>
      assertIsolatedHome(path.join(userHome, ".config", "baton", "runs")),
    ).toThrow();
    expect(() =>
      assertIsolatedHome(path.join(userHome, ".config", "orchestrator")),
    ).toThrow();
    expect(() =>
      assertIsolatedHome(path.join(userHome, ".config", "orchestrator", "runs")),
    ).toThrow();
    expect(() => assertIsolatedHome(safeTmp)).not.toThrow();

    // Symlink traversal (direct, nested non-existent child, and dangling target).
    const tmpBase = mkdtempSync(path.join(os.tmpdir(), "baton-guard-symlink-"));
    try {
      const linkPaseo = path.join(tmpBase, "link-paseo");
      const linkLocalPaseo = path.join(tmpBase, "link-local-paseo");
      const linkBaton = path.join(tmpBase, "link-baton");
      const linkDanglingBaton = path.join(tmpBase, "link-dangling-baton");
      const linkOrch = path.join(tmpBase, "link-orch");
      const linkDanglingOrch = path.join(tmpBase, "link-dangling-orch");
      symlinkSync(path.join(userHome, ".paseo"), linkPaseo);
      symlinkSync(
        path.join(userHome, ".local", "share", "paseo"),
        linkLocalPaseo,
      );
      symlinkSync(path.join(userHome, ".config", "baton"), linkBaton);
      symlinkSync(
        path.join(userHome, ".config", "baton", "nonexistent-child"),
        linkDanglingBaton,
      );
      symlinkSync(path.join(userHome, ".config", "orchestrator"), linkOrch);
      symlinkSync(
        path.join(userHome, ".config", "orchestrator", "nonexistent-child"),
        linkDanglingOrch,
      );

      expect(() => assertIsolatedHome(linkPaseo)).toThrow();
      expect(() => assertIsolatedHome(linkLocalPaseo)).toThrow();
      expect(() => assertIsolatedHome(linkBaton)).toThrow();
      expect(() =>
        assertIsolatedHome(path.join(linkBaton, "nested", "newdir")),
      ).toThrow();
      expect(() => assertIsolatedHome(linkDanglingBaton)).toThrow();
      expect(() => assertIsolatedHome(linkOrch)).toThrow();
      expect(() =>
        assertIsolatedHome(path.join(linkOrch, "nested", "newdir")),
      ).toThrow();
      expect(() => assertIsolatedHome(linkDanglingOrch)).toThrow();

      // Overridden process.env.HOME must not hide the real OS user home.
      const fakeHome = path.join(tmpBase, "fake-home");
      const prevHome = process.env.HOME;
      process.env.HOME = fakeHome;
      try {
        expect(() => assertIsolatedHome(userHome)).toThrow();
        expect(() =>
          assertIsolatedHome(path.join(userHome, ".paseo")),
        ).toThrow();
        expect(() =>
          assertIsolatedHome(path.join(userHome, ".local", "share", "paseo")),
        ).toThrow();
        expect(() =>
          assertIsolatedHome(path.join(userHome, ".config", "baton")),
        ).toThrow();
        expect(() =>
          assertIsolatedHome(path.join(userHome, ".config", "orchestrator")),
        ).toThrow();
        expect(() => assertIsolatedHome(linkBaton)).toThrow();
        expect(() => assertIsolatedHome(linkDanglingBaton)).toThrow();
        expect(() => assertIsolatedHome(linkOrch)).toThrow();
        expect(() => assertIsolatedHome(fakeHome)).toThrow();
        expect(() =>
          assertIsolatedHome(path.join(fakeHome, ".paseo")),
        ).toThrow();
        expect(() => assertIsolatedHome(safeTmp)).not.toThrow();
      } finally {
        if (prevHome === undefined) {
          delete process.env.HOME;
        } else {
          process.env.HOME = prevHome;
        }
      }

      // Custom production paths supplied via caller env vars must be blocked
      // both directly and through symlinks.
      const customEnvKeys = [
        "PASEO_HOME",
        "XDG_DATA_HOME",
        "XDG_CONFIG_HOME",
        "BATON_CONFIG_DIR",
        "ORCH_CONFIG_DIR",
        "ORCH_RUNS_DIR",
        "ORCH_LOG_DIR",
      ] as const;
      for (const key of customEnvKeys) {
        const customDir = path.join(tmpBase, `custom-${key.toLowerCase()}`);
        const customLink = path.join(tmpBase, `link-${key.toLowerCase()}`);
        symlinkSync(customDir, customLink);
        const envOverride: NodeJS.ProcessEnv = { ...process.env, [key]: customDir };
        expect(() => assertIsolatedHome(customDir, { env: envOverride })).toThrow();
        expect(() =>
          assertIsolatedHome(path.join(customDir, "sub"), { env: envOverride }),
        ).toThrow();
        expect(() => assertIsolatedHome(customLink, { env: envOverride })).toThrow();
        expect(() => assertIsolatedHome(safeTmp, { env: envOverride })).not.toThrow();
      }
    } finally {
      rmSync(tmpBase, { recursive: true, force: true });
    }
  });

  test("buildSeededInboxXml parses through parseOrchestratorInbox and validates against inboxRenderDataSchema", () => {
    const singleXml = buildSeededInboxXml({
      batchId: "batch-arch-1",
      runId: "run-seeded-active",
      mode: "single-source",
    });
    const singleParsed = parseOrchestratorInbox(singleXml);
    expect(singleParsed).not.toBeNull();
    const singleValidated = inboxRenderDataSchema.safeParse({
      v: ORCH_INBOX_VERSION,
      parseFailed: false,
      ...singleParsed!,
    });
    expect(
      singleValidated.success,
      singleValidated.success ? "" : singleValidated.error.message,
    ).toBe(true);
    expect(singleParsed!.complete).toBe(true);
    expect(singleParsed!.truncated).toBe(false);
    expect(singleParsed!.batchId).toBe("batch-arch-1");
    expect(singleParsed!.runId).toBe("run-seeded-active");
    expect(singleParsed!.kernelEvents).toHaveLength(0);
    expect(singleParsed!.progressItems).toHaveLength(0);
    expect(singleParsed!.memberReports).toHaveLength(1);
    expect(singleParsed!.memberReports[0]!.role).toBe("tech-lead");
    expect(singleParsed!.memberReports[0]!.kind).toBe("progress");
    expect(singleParsed!.memberReports[0]!.refs).toContain("note:arch-plan");

    const mixedXml = buildSeededInboxXml({
      batchId: "batch-mixed-1",
      runId: "run-seeded-active",
      mode: "mixed",
    });
    const mixedParsed = parseOrchestratorInbox(mixedXml);
    expect(mixedParsed).not.toBeNull();
    const mixedValidated = inboxRenderDataSchema.safeParse({
      v: ORCH_INBOX_VERSION,
      parseFailed: false,
      ...mixedParsed!,
    });
    expect(
      mixedValidated.success,
      mixedValidated.success ? "" : mixedValidated.error.message,
    ).toBe(true);
    expect(mixedParsed!.complete).toBe(true);
    expect(mixedParsed!.truncated).toBe(false);
    expect(mixedParsed!.batchId).toBe("batch-mixed-1");
    expect(mixedParsed!.runId).toBe("run-seeded-active");
    expect(mixedParsed!.kernelEvents).toHaveLength(1);
    expect(mixedParsed!.kernelEvents[0]!.kind).toBe("task.verification_failed");
    expect(mixedParsed!.memberReports).toHaveLength(1);
    expect(mixedParsed!.memberReports[0]!.kind).toBe("blocker");
    expect(mixedParsed!.memberReports[0]!.role).toBe("engineer-1");
    expect(mixedParsed!.progressItems).toHaveLength(1);
    expect(mixedParsed!.progressCount).toBe(1);
    expect(mixedParsed!.progressItems[0]!.kind).toBe("done");
  });

  test("composer pills (orch-captain-toggle-pill, orch-run-status-pill) and InboxCard collapse/expand in agent timeline", async () => {
    // Intentionally skipped with factual reason rather than mocking away host gating.
    test.skip(
      true,
      "Host limitation: disposable HOME has no configured provider/model credentials, so Paseo 0.22.4 does not mount addComposerItem (orch-captain-toggle-pill), addComposerPillItem (orch-run-status-pill), or an active agent timeline (orch-inbox-card-*). Real InboxCard/InlineSharedNote source is exercised in browser via tests/inbox-fixture.spec.ts; host XML path remains in packages/paseo-plugin/test/{tasks-view,activity-inbox}.test.ts.",
    );
  });
});
