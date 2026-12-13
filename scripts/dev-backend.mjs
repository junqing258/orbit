import { spawn } from "node:child_process";
import path from "node:path";

import { build } from "esbuild";

const root = path.resolve(import.meta.dirname, "..");

await build({
  absWorkingDir: root,
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node24",
  external: ["electron", "node:sqlite"],
  sourcemap: true,
  logLevel: "info",
  entryPoints: ["backend/entry.ts"],
  outfile: "dist-electron/backend.cjs",
});

const env = {
  ...process.env,
  ORBIT_DAEMON_PORT: process.env.ORBIT_DAEMON_PORT ?? "43917",
  ORBIT_DAEMON_TOKEN: process.env.ORBIT_DAEMON_TOKEN ?? "orbit-dev-token",
  ORBIT_DAEMON_ORIGINS:
    process.env.ORBIT_DAEMON_ORIGINS ??
    "http://localhost:1420,http://127.0.0.1:1420",
  ORBIT_NATIVE_HELPER_DIR: path.join(root, "native", "macos", "bin"),
};

const child = spawn(process.execPath, ["dist-electron/backend.cjs"], {
  cwd: root,
  env,
  stdio: "inherit",
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => child.kill(signal));
}
child.on("exit", (code) => process.exit(code ?? 0));
