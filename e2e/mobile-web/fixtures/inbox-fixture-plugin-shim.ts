/**
 * Offline host shim for `inbox-fixture`: only the Paseo plugin host bindings
 * (`defineTranslations`, `useTranslation`, `useRpc`) are mocked. Real
 * `InboxCard`, `InlineSharedNote`, i18n dictionaries, and zod schemas are bundled.
 */
import { tKey } from "../../../packages/paseo-plugin/client/i18n.js";

type FixtureWindow = Window & {
  __inboxFixture?: {
    noteReadCalls?: Array<{ name: string; input: unknown }>;
  };
  __inboxFixtureReadNote?: (input: {
    runId: string;
    key: string;
  }) => Promise<unknown>;
};

export function defineTranslations<T>(definition: T): T {
  return definition;
}

export function useTranslation(_messages: unknown): {
  locale: "en";
  t: (key: string, vars?: Readonly<Record<string, string | number>>) => string;
} {
  return {
    locale: "en",
    t: (key, vars) => tKey("en", key, vars),
  };
}

export function useRpc(contract: {
  name: string;
  output?: { parse: (value: unknown) => unknown };
}): (input: unknown) => Promise<unknown> {
  return async (input: unknown) => {
    const fixtureWindow = window as unknown as FixtureWindow;
    fixtureWindow.__inboxFixture?.noteReadCalls?.push({
      name: contract.name,
      input,
    });
    if (contract.name !== "orch.note.read") {
      throw new Error(`inbox-fixture only mocks orch.note.read, got ${contract.name}`);
    }
    const reader = fixtureWindow.__inboxFixtureReadNote;
    if (!reader) throw new Error("inbox-fixture note reader mock is not installed");
    const raw = await reader(input as { runId: string; key: string });
    return contract.output ? contract.output.parse(raw) : raw;
  };
}
