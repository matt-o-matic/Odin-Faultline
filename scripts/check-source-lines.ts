import { readdir, readFile } from "node:fs/promises";
import { extname, join, relative } from "node:path";

const projectRoot = process.cwd();
const maximumLines = 1_000;
const sourceExtensions = new Set([
  ".c",
  ".cc",
  ".cpp",
  ".cs",
  ".cjs",
  ".css",
  ".go",
  ".h",
  ".hpp",
  ".java",
  ".js",
  ".jsx",
  ".mjs",
  ".rs",
  ".scss",
  ".swift",
  ".ts",
  ".tsx",
]);
const excludedDirectories = new Set([
  ".git",
  ".playwright-cli",
  ".playwright-mcp",
  "coverage",
  "dist",
  "node_modules",
  "output",
]);

interface Violation {
  file: string;
  lines: number;
}

const violations: Violation[] = [];
let checked = 0;

await visit(projectRoot);

if (violations.length > 0) {
  violations.sort((left, right) => right.lines - left.lines || left.file.localeCompare(right.file));
  process.stderr.write(
    [
      `Source-file line limit exceeded (maximum ${maximumLines} physical lines):`,
      ...violations.map(({ file, lines }) => `  ${lines.toString().padStart(5)}  ${file}`),
      "Split files by responsibility; do not compress or concatenate code to satisfy this check.",
      "",
    ].join("\n"),
  );
  process.exitCode = 1;
} else {
  process.stdout.write(`Source-line limit passed for ${checked} files (maximum ${maximumLines}).\n`);
}

async function visit(directory: string): Promise<void> {
  const entries = await readdir(directory, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isDirectory() && excludedDirectories.has(entry.name)) continue;
    const absolutePath = join(directory, entry.name);
    if (entry.isDirectory()) {
      // Device release directories contain generated bundles and acceptance payloads.
      if (absolutePath === join(projectRoot, "data", "device-releases")) continue;
      await visit(absolutePath);
      continue;
    }
    if (!entry.isFile() || !sourceExtensions.has(extname(entry.name).toLowerCase())) continue;
    const content = await readFile(absolutePath, "utf8");
    const lines = physicalLineCount(content);
    checked += 1;
    if (lines > maximumLines) {
      violations.push({ file: relative(projectRoot, absolutePath).replaceAll("\\", "/"), lines });
    }
  }
}

function physicalLineCount(content: string): number {
  if (content.length === 0) return 0;
  const newlineCount = content.match(/\n/g)?.length ?? 0;
  return newlineCount + (content.endsWith("\n") ? 0 : 1);
}
