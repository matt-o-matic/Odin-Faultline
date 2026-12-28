export interface DesktopPackagerPolicyInput {
  desktopManifest: unknown;
  lockPackages: Record<string, unknown>;
  electronBuilderImportPaths: readonly string[];
}

interface PackageNodeExpectation {
  path: string;
  version: string;
}

const packagerVersion = "26.15.3";

export const allowedElectronBuilderImports = [
  "scripts/macos-device-installer.test.ts",
  "scripts/macos-device-installer.ts",
  "scripts/verify-windows-arm64-package.ts",
  "scripts/windows-device-installer.test.ts",
  "scripts/windows-device-installer.ts",
] as const;

export const constrainedPackagerNodes: readonly PackageNodeExpectation[] = [
  { path: "node_modules/@electron/asar", version: "3.4.1" },
  {
    path: "node_modules/@electron/asar/node_modules/brace-expansion",
    version: "1.1.16",
  },
  {
    path: "node_modules/@electron/asar/node_modules/glob",
    version: "7.2.3",
  },
  {
    path: "node_modules/@electron/asar/node_modules/minimatch",
    version: "3.1.5",
  },
  { path: "node_modules/@electron/universal", version: "2.0.3" },
  {
    path: "node_modules/@electron/universal/node_modules/brace-expansion",
    version: "2.1.2",
  },
  {
    path: "node_modules/@electron/universal/node_modules/minimatch",
    version: "9.0.9",
  },
  { path: "node_modules/app-builder-lib", version: packagerVersion },
  { path: "node_modules/dir-compare", version: "4.2.0" },
  {
    path: "node_modules/dir-compare/node_modules/brace-expansion",
    version: "1.1.16",
  },
  {
    path: "node_modules/dir-compare/node_modules/minimatch",
    version: "3.1.5",
  },
  { path: "node_modules/dmg-builder", version: packagerVersion },
  { path: "node_modules/ejs", version: "3.1.10" },
  { path: "node_modules/electron-builder", version: packagerVersion },
  {
    path: "node_modules/electron-builder-squirrel-windows",
    version: packagerVersion,
  },
  { path: "node_modules/electron-winstaller", version: "5.4.0" },
  { path: "node_modules/filelist", version: "1.0.6" },
  {
    path: "node_modules/filelist/node_modules/brace-expansion",
    version: "2.1.2",
  },
  {
    path: "node_modules/filelist/node_modules/minimatch",
    version: "5.1.9",
  },
  { path: "node_modules/jake", version: "10.9.4" },
  { path: "node_modules/rimraf", version: "2.6.3" },
  {
    path: "node_modules/rimraf/node_modules/brace-expansion",
    version: "1.1.16",
  },
  {
    path: "node_modules/rimraf/node_modules/glob",
    version: "7.2.3",
  },
  {
    path: "node_modules/rimraf/node_modules/minimatch",
    version: "3.1.5",
  },
  { path: "node_modules/temp", version: "0.9.4" },
] as const;

export function validateDesktopPackagerPolicy(
  input: DesktopPackagerPolicyInput,
): string[] {
  const findings: string[] = [];
  const manifest = asRecord(input.desktopManifest);
  const developmentDependencies = asRecord(manifest?.devDependencies);
  if (developmentDependencies?.["electron-builder"] !== packagerVersion) {
    findings.push(
      `apps/desktop must pin electron-builder exactly to ${packagerVersion}.`,
    );
  }
  const productionDependencies = asRecord(manifest?.dependencies);
  if (productionDependencies?.["electron-builder"] !== undefined) {
    findings.push("electron-builder must never be a desktop runtime dependency.");
  }
  const scripts = asRecord(manifest?.scripts);
  for (const [name, value] of Object.entries(scripts ?? {})) {
    if (name === "package" || name.startsWith("package:")) {
      findings.push(
        `Desktop package entry point "${name}" is unsupported; use the root release:device flow.`,
      );
    }
    if (typeof value === "string" && /\belectron-builder\b/u.test(value)) {
      findings.push(
        `Desktop script "${name}" bypasses the protected Device release builders.`,
      );
    }
  }

  const workspaceNode = asRecord(input.lockPackages["apps/desktop"]);
  const workspaceDevelopmentDependencies = asRecord(
    workspaceNode?.devDependencies,
  );
  if (workspaceDevelopmentDependencies?.["electron-builder"] !== packagerVersion) {
    findings.push(
      "package-lock.json does not preserve the exact desktop packager pin.",
    );
  }
  for (const expected of constrainedPackagerNodes) {
    validateLockedNode(input.lockPackages, expected, findings);
  }

  const allowed = new Set<string>(allowedElectronBuilderImports);
  for (const path of input.electronBuilderImportPaths) {
    if (!allowed.has(normalizePath(path))) {
      findings.push(
        `${normalizePath(path)} imports electron-builder outside a protected builder boundary.`,
      );
    }
  }
  return findings;
}

function validateLockedNode(
  packages: Record<string, unknown>,
  expected: PackageNodeExpectation,
  findings: string[],
): void {
  const node = asRecord(packages[expected.path]);
  if (!node) {
    findings.push(`Required constrained package node is missing: ${expected.path}.`);
    return;
  }
  if (node.version !== expected.version) {
    findings.push(
      `${expected.path} must remain at reviewed version ${expected.version}.`,
    );
  }
  if (node.dev !== true) {
    findings.push(`${expected.path} must remain build-only (dev=true).`);
  }
  if (typeof node.integrity !== "string" || !node.integrity.startsWith("sha512-")) {
    findings.push(`${expected.path} must retain an npm SHA-512 integrity lock.`);
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  return value as Record<string, unknown>;
}

function normalizePath(path: string): string {
  return path.replaceAll("\\", "/");
}
