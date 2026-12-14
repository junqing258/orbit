const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = __dirname;
const backendBundle = path.join(ROOT, "dist-electron", "backend.cjs");
const credentialHelper = path.join(ROOT, "native", "macos", "bin", "orbit-credentials");
const lockHelper = path.join(ROOT, "native", "macos", "bin", "orbit-lock-helper");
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
    download: {
      mirrorOptions: {
        mirror: "https://npmmirror.com/mirrors/electron/",
        customDir: "{{ version }}",
      },
    },
    name: "Orbit",
    executableName: "Orbit",
    appBundleId: "com.orbit.desktop",
    appCategoryType: "public.app-category.developer-tools",
    appCopyright: "Orbit",
    icon: path.join(ROOT, "assets", "icons", "icon"),
    asar: true,
    extraResource: [backendBundle, credentialHelper, lockHelper],
    // Everything the app needs at runtime is bundled into dist/,
    // dist-electron/ and the extra resources. Sources, tests, toolchains and
    // node_modules stay out.
    ignore: [
      /^\/\.[^/]*(\/|$)/, // .git, .vscode, .gitignore, .DS_Store, ...
      /^\/node_modules(\/|$)/,
      /^\/src(\/|$)/,
      /^\/backend(\/|$)/,
      /^\/native(\/|$)/,
      /^\/testkit(\/|$)/,
      /^\/assets(\/|$)/,
      /^\/e2e(\/|$)/,
      /^\/e2e-desktop(\/|$)/,
      /^\/e2e-dist(\/|$)/,
      /^\/electron(\/|$)/,
      /^\/electron-resources(\/|$)/,
      /^\/scripts(\/|$)/,
      /^\/docs(\/|$)/,
      /^\/public(\/|$)/,
      /^\/test-results(\/|$)/,
      /^\/playwright-report(\/|$)/,
      /^\/out(\/|$)/,
      /^\/pnpm-lock\.yaml$/,
      /^\/pnpm-workspace\.yaml$/,
      /^\/index\.html$/,
      /^\/playwright(\.desktop)?\.config\.ts$/,
      /^\/vitest(\.electron|\.backend)?\.config\.ts$/,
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
            optionsForFile: (filePath) =>
              path.basename(filePath) === "orbit-credentials" ||
              path.basename(filePath) === "orbit-lock-helper"
                ? {
                    hardenedRuntime: true,
                    timestamp: "http://timestamp.apple.com/ts01",
                  }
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
    prePackage: async (_forgeConfig, platform) => {
      if (platform === "darwin") {
        execFileSync("sh", [path.join(ROOT, "scripts", "build-native-helpers.sh")], {
          stdio: "inherit",
        });
      }
    },
    // osx-sign signs extraResource executables with identifiers derived from
    // their file names. Keep the outer app sealed after any nested signing.
    postPackage: async (_forgeConfig, packageResult) => {
      if (!identity) return;
      for (const outputPath of packageResult.outputPaths) {
        const appPath = outputPath.endsWith(".app")
          ? outputPath
          : path.join(outputPath, "Orbit.app");
        if (!fs.existsSync(appPath)) continue;
        for (const helper of ["orbit-credentials", "orbit-lock-helper"]) {
          const target = path.join(appPath, "Contents", "Resources", helper);
          if (!fs.existsSync(target)) continue;
          execFileSync("codesign", [
            "--force",
            "--sign",
            identity,
            "--identifier",
            `com.orbit.desktop.${helper}`,
            "--options",
            "runtime",
            "--timestamp",
            target,
          ]);
        }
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
        icon: path.join(ROOT, "assets", "icons", "icon.icns"),
      },
    },
  ],
};
