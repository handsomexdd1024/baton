import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceTeamConfig } from "@baton/protocol";
import { createWorkspaceTeamStore } from "../server/workspace-teams.js";
import { WORKSPACE_TEAM_METADATA_KEY } from "../shared/settings.js";
import { makeTopology } from "../../core/test/fixtures.js";

const tempDirs: string[] = [];

async function createTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeConfig(id: string, description: string): WorkspaceTeamConfig {
  return {
    version: 1,
    id,
    baseTemplate: "default-dev",
    profile: {
      agentProfileId: "prof-1",
      agentProfileName: "Captain One",
      provider: "antigravity",
      model: "gemini-test",
      modeId: "agent",
      thinkingOptionId: "high",
      systemPrompt: "Be precise.",
      notes: "test profile",
    },
    topology: makeTopology({
      name: `team-${id}`,
      description,
    }),
    createdAt: 1_735_300_000_000,
    updatedAt: 1_735_300_000_000,
  };
}

type WorkspaceMetadata = Record<string, unknown>;

function createWorkingPaseo(
  metadataByWorkspace: Record<string, WorkspaceMetadata>,
): {
  paseo: never;
  setMetadataCalls: Array<{ workspaceId: string; patch: Record<string, unknown> }>;
} {
  const setMetadataCalls: Array<{ workspaceId: string; patch: Record<string, unknown> }> = [];
  const paseo = {
    workspaces: {
      ref: (workspaceId: string) => {
        if (!Object.prototype.hasOwnProperty.call(metadataByWorkspace, workspaceId)) {
          return null;
        }
        const metadata = metadataByWorkspace[workspaceId];
        if (!metadata) return null;
        return {
          metadata: null,
          current: () => ({ id: workspaceId, metadata }),
          refresh: async () => ({ id: workspaceId, metadata }),
          setMetadata: async (patch: Record<string, unknown>) => {
            setMetadataCalls.push({ workspaceId, patch });
            Object.assign(metadata, patch);
          },
        };
      },
    },
  };
  return { paseo: paseo as never, setMetadataCalls };
}

function createUnavailablePaseo(
  workspaceId: string,
  mode: "throw" | "null",
): {
  paseo: never;
  setMetadata: ReturnType<typeof vi.fn>;
} {
  const setMetadata = vi.fn(async () => undefined);
  const paseo = {
    workspaces: {
      ref: (id: string) =>
        id === workspaceId
          ? {
              metadata: null,
              current: () => null,
              refresh: async () => {
                if (mode === "throw") throw new Error("refresh exploded");
                return null;
              },
              setMetadata,
            }
          : null,
      list: async () => ({ entries: [] }),
    },
  };
  return { paseo: paseo as never, setMetadata };
}

async function readCacheFile(
  configDir: string,
): Promise<{ version: number; workspaces: Record<string, WorkspaceTeamConfig> }> {
  return JSON.parse(
    await fs.readFile(path.join(configDir, "workspace-teams.json"), "utf8"),
  ) as { version: number; workspaces: Record<string, WorkspaceTeamConfig> };
}

describe("workspace team store robustness", () => {
  afterEach(async () => {
    while (tempDirs.length > 0) {
      await fs.rm(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it("fail-closed OCC: rejects expectedRevision:null when workspace metadata is unavailable", async () => {
    const configDir = await createTempDir("dpo-ws-team-failclosed-");
    const store = createWorkspaceTeamStore({ configDir });
    const initial = makeConfig("wst-initial", "authoritative initial config");
    const metadataByWorkspace: Record<string, WorkspaceMetadata> = {
      "ws-1": { [WORKSPACE_TEAM_METADATA_KEY]: initial },
    };
    const { paseo } = createWorkingPaseo(metadataByWorkspace);
    await store.save("ws-1", initial, paseo);
    const cachePath = path.join(configDir, "workspace-teams.json");
    const cacheBefore = await fs.readFile(cachePath, "utf8");

    const overwrite = makeConfig("wst-overwrite", "must not overwrite");
    for (const mode of ["throw", "null"] as const) {
      const { paseo: unavailablePaseo, setMetadata } = createUnavailablePaseo("ws-1", mode);
      await expect(
        store.save("ws-1", overwrite, unavailablePaseo, null),
      ).rejects.toMatchObject({ code: "ERR_UNAVAILABLE" });
      expect(setMetadata).not.toHaveBeenCalled();
      expect(metadataByWorkspace["ws-1"]![WORKSPACE_TEAM_METADATA_KEY]).toEqual(initial);
      expect(await fs.readFile(cachePath, "utf8")).toBe(cacheBefore);
    }
  });

  it("still allows normal first creation with available metadata and expectedRevision:null", async () => {
    const configDir = await createTempDir("dpo-ws-team-firstcreate-");
    const store = createWorkspaceTeamStore({ configDir });
    const metadataByWorkspace: Record<string, WorkspaceMetadata> = {
      "ws-new": {},
    };
    const { paseo, setMetadataCalls } = createWorkingPaseo(metadataByWorkspace);
    const created = makeConfig("wst-new", "first create");

    const result = await store.save("ws-new", created, paseo, null);

    expect(result.config).toEqual(created);
    expect(result.revision).toMatch(/^[a-f0-9]{16}$/);
    expect(setMetadataCalls).toHaveLength(1);
    expect(metadataByWorkspace["ws-new"]![WORKSPACE_TEAM_METADATA_KEY]).toEqual(created);
    expect((await readCacheFile(configDir)).workspaces["ws-new"]).toEqual(created);
  });

  it("guards prototype-key workspace ids in loadCached and stores safety-case keys as own properties", async () => {
    const configDir = await createTempDir("dpo-ws-team-proto-");
    const store = createWorkspaceTeamStore({ configDir });

    for (const key of ["toString", "constructor", "valueOf", "__proto__", "prototype"]) {
      expect(await store.loadCached(key)).toBeNull();
    }

    const metadataByWorkspace: Record<string, WorkspaceMetadata> = Object.create(null);
    for (const key of ["toString", "constructor", "valueOf", "__proto__", "prototype"]) {
      Object.defineProperty(metadataByWorkspace, key, {
        value: {},
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    const { paseo } = createWorkingPaseo(metadataByWorkspace);
    const toStringConfig = makeConfig("wst-tostring", "toString config");
    const constructorConfig = makeConfig("wst-constructor", "constructor config");
    const valueOfConfig = makeConfig("wst-valueof", "valueOf config");

    await store.save("toString", toStringConfig, paseo, null);
    await store.save("constructor", constructorConfig, paseo, null);
    await store.save("valueOf", valueOfConfig, paseo, null);

    expect(await store.loadCached("toString")).toEqual(toStringConfig);
    expect(await store.loadCached("constructor")).toEqual(constructorConfig);
    expect(await store.loadCached("valueOf")).toEqual(valueOfConfig);

    const onDisk = await readCacheFile(configDir);
    expect(onDisk.workspaces["toString"]).toEqual(toStringConfig);
    expect(onDisk.workspaces["constructor"]).toEqual(constructorConfig);
    expect(onDisk.workspaces["valueOf"]).toEqual(valueOfConfig);

    const protoConfig = makeConfig("wst-proto", "must be rejected");
    await expect(store.save("__proto__", protoConfig, paseo, null)).rejects.toMatchObject({
      code: "ERR_INVALID_WORKSPACE_ID",
    });
    await expect(store.save("prototype", protoConfig, paseo, null)).rejects.toMatchObject({
      code: "ERR_INVALID_WORKSPACE_ID",
    });
    expect(Object.prototype.hasOwnProperty.call(metadataByWorkspace, "__proto__")).toBe(true);
    expect(Object.getOwnPropertyDescriptor(metadataByWorkspace, "__proto__")!.value).toEqual({});
    expect(metadataByWorkspace.prototype).toEqual({});
    expect(await store.loadCached("__proto__")).toBeNull();
    expect(await store.loadCached("prototype")).toBeNull();
  });

  it("serializes concurrent cache read-modify-write so distinct workspace entries are retained", async () => {
    const configDir = await createTempDir("dpo-ws-team-concurrent-");
    const store = createWorkspaceTeamStore({ configDir });
    const metadataByWorkspace: Record<string, WorkspaceMetadata> = {
      "ws-a": {},
      "ws-b": {},
    };
    const { paseo } = createWorkingPaseo(metadataByWorkspace);
    const configA = makeConfig("wst-a", "workspace A");
    const configB = makeConfig("wst-b", "workspace B");

    await Promise.all([
      store.save("ws-a", configA, paseo, null),
      store.save("ws-b", configB, paseo, null),
    ]);

    const onDisk = await readCacheFile(configDir);
    expect(onDisk.workspaces["ws-a"]).toEqual(configA);
    expect(onDisk.workspaces["ws-b"]).toEqual(configB);
    expect(await store.loadCached("ws-a")).toEqual(configA);
    expect(await store.loadCached("ws-b")).toEqual(configB);

    // Concurrent metadata reads also populate both cache entries without clobbering.
    const readMetadata: Record<string, WorkspaceMetadata> = {
      "ws-a": { [WORKSPACE_TEAM_METADATA_KEY]: configA },
      "ws-b": { [WORKSPACE_TEAM_METADATA_KEY]: configB },
    };
    const { paseo: readPaseo } = createWorkingPaseo(readMetadata);
    const secondStore = createWorkspaceTeamStore({ configDir });
    const [readA, readB] = await Promise.all([
      secondStore.read("ws-a", readPaseo),
      secondStore.read("ws-b", readPaseo),
    ]);
    expect(readA.config).toEqual(configA);
    expect(readB.config).toEqual(configB);
    const onDiskAfterRead = await readCacheFile(configDir);
    expect(onDiskAfterRead.workspaces["ws-a"]).toEqual(configA);
    expect(onDiskAfterRead.workspaces["ws-b"]).toEqual(configB);
  });
});
