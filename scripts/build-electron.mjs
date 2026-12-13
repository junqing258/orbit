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
    entryPoints: ["electron/main.ts"],
    outfile: "dist-electron/main.cjs",
  }),
  build({
    ...shared,
    entryPoints: ["electron/preload.ts"],
    outfile: "dist-electron/preload.cjs",
  }),
  // The TypeScript backend runs as its own process. Bundling it keeps the
  // packaged app free of node_modules and independent of Cargo.
  build({
    ...shared,
    entryPoints: ["backend/entry.ts"],
    outfile: "dist-electron/backend.cjs",
    // ws and qrcode are CommonJS-friendly; bundling all runtime deps keeps the
    // packaged payload self-contained.
    external: ["electron", "node:sqlite"],
  }),
]);
