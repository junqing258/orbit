import { execFileSync } from "node:child_process";

export default async function globalSetup() {
  const root = process.cwd();
  execFileSync("pnpm", ["build"], {
    cwd: root,
    stdio: "inherit",
    timeout: 15 * 60 * 1000,
  });
  execFileSync(
    "cargo",
    ["build", "-p", "orbit-daemon", "-p", "orbit-testkit", "--bins"],
    { cwd: root, stdio: "inherit", timeout: 15 * 60 * 1000 },
  );
  execFileSync(process.execPath, ["scripts/build-electron-test.mjs"], {
    cwd: root,
    stdio: "inherit",
    timeout: 5 * 60 * 1000,
  });
}
