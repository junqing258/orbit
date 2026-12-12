const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = __dirname;
const daemonPath =
  process.env.ORBIT_DAEMON_RESOURCE ??
  path.join(ROOT, "electron-resources", "orbit-daemon");
const identity = process.env.APPLE_SIGNING_IDENTITY?.trim();
const electronEntitlements = path.join(
  ROOT,
  "node_modules",
  "@electron",
  "osx-sign",
  "entitlements",
  "default.darwin.plist",
);
const notarize =
  process.env.APPLE_ID &&
  process.env.APPLE_PASSWORD &&
  process.env.APPLE_TEAM_ID
    ? {
        appleId: process.env.APPLE_ID,
        appleIdPassword: process.env.APPLE_PASSWORD,
        teamId: process.env.APPLE_TEAM_ID,
      }
    : undefined;

/** @type {import('@electron-forge/shared-types').ForgeConfig} */
module.exports = {
  packagerConfig: {
    name: "Orbit",
    executableName: "Orbit",
    appBundleId: "com.orbit.desktop",
    appCategoryType: "public.app-category.developer-tools",
    appCopyright: "Orbit",
    icon: path.join(ROOT, "src-tauri", "icons", "icon"),
    asar: true,
    extraResource: [daemonPath],
    // Everything the app needs at runtime is bundled into dist/ and
    // dist-electron/. Sources, tests, tools and node_modules stay out.
    ignore: [
      /^\/\.[^/]*(\/|$)/, // .git, .cargo, .vscode, .gitignore, .DS_Store, ...
      /^\/node_modules(\/|$)/,
      /^\/src(\/|$)/,
      /^\/src-tauri(\/|$)/,
      /^\/crates(\/|$)/,
      /^\/target(\/|$)/,
      /^\/e2e(\/|$)/,
      /^\/e2e-desktop(\/|$)/,
      /^\/e2e-dist(\/|$)/,
      /^\/electron(\/|$)/,
      /^\/electron-resources(\/|$)/,
      /^\/scripts(\/|$)/,
      /^\/docs(\/|$)/,
      /^\/public(\/|$)/,
      /^\/assets(\/|$)/,
      /^\/test-results(\/|$)/,
      /^\/playwright-report(\/|$)/,
      /^\/out(\/|$)/,
      /^\/Cargo\.(lock|toml)$/,
      /^\/pnpm-lock\.yaml$/,
      /^\/pnpm-workspace\.yaml$/,
      /^\/index\.html$/,
      /^\/playwright(\.desktop)?\.config\.ts$/,
      /^\/vitest(\.electron)?\.config\.ts$/,
      /^\/tsconfig\.json$/,
      /^\/dist-electron\/.*\.map$/,
      /^\/[^/]+\.md$/,
      /^\/[^/]+\.log$/,
      /^\/forge\.config\.cjs$/,
      /^\/vite\.config\.ts$/,
    ],
    ...(identity
      ? {
          osxSign: {
            identity,
            continueOnError: false,
            hardenedRuntime: true,
            // Keep the daemon's identifier and hardened runtime consistent
            // with the outer app when osx-sign walks the packaged resources.
            optionsForFile: (filePath) =>
              path.basename(filePath) === "orbit-daemon"
                ? { hardenedRuntime: true, timestamp: "http://timestamp.apple.com/ts01" }
                : {},
          },
          ...(notarize
            ? {
                osxNotarize: notarize,
              }
            : {}),
        }
      : {}),
  },

  hooks: {
    // osx-sign re-signs extraResource binaries with their file name as the
    // identifier. Restore the daemon identifier, then re-seal the outer app.
    postPackage: async (_forgeConfig, packageResult) => {
      if (!identity) return;
      for (const outputPath of packageResult.outputPaths) {
        const appPath = outputPath.endsWith(".app")
          ? outputPath
          : path.join(outputPath, "Orbit.app");
        if (!fs.existsSync(appPath)) continue;
        const daemon = path.join(appPath, "Contents", "Resources", "orbit-daemon");
        execFileSync("codesign", [
          "--force",
          "--sign",
          identity,
          "--identifier",
          "com.orbit.desktop",
          "--options",
          "runtime",
          "--timestamp",
          daemon,
        ]);
        execFileSync("codesign", [
          "--force",
          "--sign",
          identity,
          "--options",
          "runtime",
          "--timestamp",
          "--entitlements",
          electronEntitlements,
          appPath,
        ]);
        execFileSync("codesign", ["--verify", "--deep", "--strict", appPath]);
      }
    },
  },
  rebuildConfig: {},
  makers: [
    {
      name: "@electron-forge/maker-dmg",
      config: {
        name: `Orbit-${require("./package.json").version}-${process.env.ORBIT_ELECTRON_ARCH ?? "arm64"}`,
        format: "ULFO",
        icon: path.join(ROOT, "src-tauri", "icons", "icon.icns"),
      },
    },
  ],
};
