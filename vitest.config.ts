import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const rootDir = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  resolve: {
    alias: {
      "@baton/protocol": path.resolve(rootDir, "packages/protocol/src/index.ts"),
      "@baton/core": path.resolve(rootDir, "packages/core/src/index.ts"),
      "@baton/isolation": path.resolve(rootDir, "packages/isolation/src/index.ts"),
      "@baton/server": path.resolve(rootDir, "packages/server/src/index.ts"),
    },
  },
  test: {
    include: [
      "packages/*/test/**/*.test.ts",
      "packages/*/test/**/*.test.tsx",
      "tests/**/*.test.ts",
    ],
    environment: "node",
  },
});
