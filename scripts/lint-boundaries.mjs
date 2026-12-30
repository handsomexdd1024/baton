import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

const root = process.cwd();

function collectFiles(dir) {
  if (!existsSync(dir)) return [];
  const results = [];
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      results.push(...collectFiles(full));
    } else if (/\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/.test(entry)) {
      results.push(full);
    }
  }
  return results;
}

const checks = [
  {
    name: "protocol-no-node",
    dir: path.join(root, "packages/protocol/src"),
    pattern: /from\s+["']node:|require\(|process\.env/,
  },
  {
    name: "paseo-shared-no-node-or-runtime",
    dir: path.join(root, "packages/paseo-plugin/shared"),
    pattern: /from\s+["'](node:|\.\.\/server|\.\.\/client|react|react-native)/,
  },
  {
    name: "paseo-client-no-dom-or-node",
    dir: path.join(root, "packages/paseo-plugin/client"),
    pattern:
      /document\.|window\.|localStorage|navigator\.|from\s+["']node:|from\s+["']\.\.\/server|<(div|span|p|a|button|input|textarea|select|option|form|label|img|svg|path|canvas|video|audio|ul|ol|li|h[1-6]|table|thead|tbody|tr|td|th|section|article|header|footer|main|nav|aside|pre|code|strong|em|br|hr)[ />]|<\/[a-z]+>|className=|onClick=/,
    exclude: (file) => file.endsWith("client/web.ts"),
  },
  {
    name: "paseo-server-no-client-or-react",
    dir: path.join(root, "packages/paseo-plugin/server"),
    pattern: /from\s+["'](\.\.\/client|react|react-native)["'/]/,
  },
];

let failed = false;
for (const check of checks) {
  const files = collectFiles(check.dir).filter((f) => !(check.exclude && check.exclude(f)));
  for (const file of files) {
    const content = readFileSync(file, "utf8");
    const lines = content.split("\n");
    for (let i = 0; i < lines.length; i++) {
      if (check.pattern.test(lines[i])) {
        console.error(`[${check.name}] ${path.relative(root, file)}:${i + 1}: ${lines[i]}`);
        failed = true;
      }
    }
  }
}

if (failed) {
  process.exit(1);
}
console.log("Boundary checks passed (0 violations).");
