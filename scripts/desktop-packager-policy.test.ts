import { describe, expect, it } from "vitest";
import {
  allowedElectronBuilderImports,
  constrainedPackagerNodes,
  validateDesktopPackagerPolicy,
  type DesktopPackagerPolicyInput,
} from "./desktop-packager-policy.js";

describe("desktop packager policy", () => {
  it("accepts only the reviewed build-only graph and protected import boundaries", () => {
    expect(validateDesktopPackagerPolicy(validInput())).toEqual([]);
  });

  it("rejects runtime dependencies and direct packager scripts", () => {
    const input = validInput();
    const manifest = input.desktopManifest as {
      dependencies?: Record<string, string>;
      scripts: Record<string, string>;
    };
    manifest.dependencies = { "electron-builder": "26.15.3" };
    manifest.scripts.package = "electron-builder --win";
    manifest.scripts["package:wrapper"] = "node indirect-package-wrapper.mjs";
    expect(validateDesktopPackagerPolicy(input)).toEqual(expect.arrayContaining([
      expect.stringMatching(/runtime dependency/i),
      expect.stringMatching(/package entry point "package:wrapper" is unsupported/i),
      expect.stringMatching(/bypasses the protected Device release builders/i),
    ]));
  });

  it("rejects drift, missing integrity, production reachability, and new imports", () => {
    const input = validInput();
    const firstPath = constrainedPackagerNodes[0]?.path;
    if (!firstPath) throw new Error("The constrained graph fixture is empty.");
    input.lockPackages[firstPath] = {
      version: "99.0.0",
      dev: false,
    };
    input.electronBuilderImportPaths = [
      ...input.electronBuilderImportPaths,
      "services/broker/src/runtime-package.ts",
    ];
    expect(validateDesktopPackagerPolicy(input)).toEqual(expect.arrayContaining([
      expect.stringMatching(/reviewed version/i),
      expect.stringMatching(/build-only/i),
      expect.stringMatching(/integrity/i),
      expect.stringMatching(/outside a protected builder boundary/i),
    ]));
  });
});

function validInput(): DesktopPackagerPolicyInput {
  return {
    desktopManifest: {
      scripts: { build: "node build-main.mjs" },
      devDependencies: { "electron-builder": "26.15.3" },
    },
    lockPackages: {
      "apps/desktop": {
        devDependencies: { "electron-builder": "26.15.3" },
      },
      ...Object.fromEntries(constrainedPackagerNodes.map(({ path, version }) => [
        path,
        {
          version,
          dev: true,
          integrity: "sha512-reviewed",
        },
      ])),
    },
    electronBuilderImportPaths: [...allowedElectronBuilderImports],
  };
}
