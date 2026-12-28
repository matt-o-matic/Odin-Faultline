import { readdir, readFile } from "node:fs/promises";
import { extname, join, relative } from "node:path";
import { validateDesktopPackagerPolicy } from "./desktop-packager-policy.js";

const excludedDirectories = new Set([
  ".git",
  "coverage",
  "dist",
  "node_modules",
  "output",
  "release",
]);
const sourceExtensions = new Set([".cjs", ".js", ".mjs", ".ts", ".tsx"]);
const electronBuilderImportPattern =
  /(?:from\s*|import\s*\()\s*["']electron-builder["']|require\(\s*["']electron-builder["']/u;
const projectRoot = process.cwd();
const [manifestText, lockText, importPaths] = await Promise.all([
  readFile(join(projectRoot, "apps", "desktop", "package.json"), "utf8"),
  readFile(join(projectRoot, "package-lock.json"), "utf8"),
  findElectronBuilderImports(projectRoot),
]);
const lock = JSON.parse(lockText) as { packages?: Record<string, unknown> };
const findings = validateDesktopPackagerPolicy({
  desktopManifest: JSON.parse(manifestText),
  lockPackages: lock.packages ?? {},
  electronBuilderImportPaths: importPaths,
});

if (findings.length) {
  process.stderr.write([
    "Desktop packager policy failed:",
    ...findings.map((finding) => `- ${finding}`),
    "",
  ].join("\n"));
  process.exitCode = 1;
} else {
  process.stdout.write(
    `Desktop packager policy passed (${importPaths.length} protected imports).\n`,
  );
}

async function findElectronBuilderImports(root: string): Promise<string[]> {
  const importingFiles: string[] = [];
  await visit(root, importingFiles);
  return importingFiles.sort();
}

async function visit(directory: string, importingFiles: string[]): Promise<void> {
  const entries = await readdir(directory, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isDirectory() && excludedDirectories.has(entry.name)) continue;
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      await visit(path, importingFiles);
      continue;
    }
    if (!entry.isFile() || !sourceExtensions.has(extname(entry.name))) continue;
    const source = await readFile(path, "utf8");
    if (electronBuilderImportPattern.test(source)) {
      importingFiles.push(relative(projectRoot, path).replaceAll("\\", "/"));
    }
  }
}
