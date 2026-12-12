import path from "node:path";
import { build } from "esbuild";

const root = path.resolve(import.meta.dirname, "..");

const shared = {
  absWorkingDir: root,
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node24",
  external: ["electron"],
  sourcemap: true,
  logLevel: "info",
};

await Promise.all([
  build({
    ...shared,
    entryPoints: ["electron/test-main.ts"],
    outfile: "e2e-dist/test-main.cjs",
  }),
  build({
    ...shared,
    entryPoints: ["electron/preload.ts"],
    outfile: "e2e-dist/preload.cjs",
  }),
]);
