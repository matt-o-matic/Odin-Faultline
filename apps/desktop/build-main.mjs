import { build } from "esbuild";

const define = {};
if (process.env.FAULTLINE_DESKTOP_RELEASE_TRUST?.trim()) {
  define.__FAULTLINE_DEVICE_RELEASE_TRUST__ = JSON.stringify(
    process.env.FAULTLINE_DESKTOP_RELEASE_TRUST,
  );
}
if (process.env.FAULTLINE_DESKTOP_BROKER_ORIGIN?.trim()) {
  define.__FAULTLINE_BROKER_ORIGIN__ = JSON.stringify(
    process.env.FAULTLINE_DESKTOP_BROKER_ORIGIN,
  );
}

await build({
  entryPoints: ["src/main.ts"],
  outfile: "dist/main.js",
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  sourcemap: true,
  define,
  external: ["electron"],
  banner: {
    js: [
      'import { createRequire as __faultlineCreateRequire } from "node:module";',
      'import { dirname as __faultlineDirname } from "node:path";',
      'import { fileURLToPath as __faultlineFileURLToPath } from "node:url";',
      "const require = __faultlineCreateRequire(import.meta.url);",
      "const __dirname = __faultlineDirname(__faultlineFileURLToPath(import.meta.url));",
    ].join(" "),
  },
});

await build({
  entryPoints: ["src/preload.ts"],
  outfile: "dist/preload.cjs",
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node22",
  sourcemap: true,
  external: ["electron"],
});
