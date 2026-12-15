import type { ShellEnvironmentPolicy } from "../types";

export const CORE_ENV = new Set([
  "HOME",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "LOGNAME",
  "PATH",
  "SHELL",
  "TERM",
  "TMPDIR",
  "USER",
  "TZ",
  "ORBIT_HOME",
]);

/** Variables that must never leak to shell children (case-insensitive globs). */
export const SENSITIVE_ENV_EXCLUDES = [
  "*KEY*",
  "*SECRET*",
  "*TOKEN*",
  "*PASSWORD*",
  "*CREDENTIAL*",
  "*AUTH*",
  "ORBIT_PROVIDER_API_KEY",
];

function globToRegExp(pattern: string): RegExp {
  const escaped = pattern
    .split("")
    .map((ch) => {
      if (ch === "*") return ".*";
      if (ch === "?") return ".";
      return ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    })
    .join("");
  return new RegExp(`^${escaped}$`, "iu");
}

function matchesAny(name: string, patterns: string[]): boolean {
  return patterns.some((pattern) => globToRegExp(pattern).test(name));
}

/**
 * Filter the subprocess environment according to `shell_environment_policy`.
 * Sensitive variables (*KEY*, *SECRET*, *TOKEN*, ...) are excluded by default;
 * `ignore_default_excludes: true` explicitly opts out.
 */
export function filterEnvironment(
  env: NodeJS.ProcessEnv,
  policy?: ShellEnvironmentPolicy | null,
): Record<string, string> {
  const input: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (typeof value === "string") input[key] = value;
  }
  if (!policy || Object.keys(policy).length === 0) {
    policy = {};
  }
  const inherit = String(policy.inherit ?? "all").toLowerCase();
  let out: Record<string, string>;
  if (inherit === "none") out = {};
  else if (inherit === "core") {
    out = Object.fromEntries(
      Object.entries(input).filter(([key]) => CORE_ENV.has(key)),
    );
  } else {
    out = { ...input };
  }
  const ignoreDefaults = policy.ignore_default_excludes === true;
  const excludes: string[] = [
    ...(ignoreDefaults ? [] : SENSITIVE_ENV_EXCLUDES),
    ...((policy.exclude ?? []).filter((value): value is string => typeof value === "string")),
  ];
  if (excludes.length > 0) {
    out = Object.fromEntries(
      Object.entries(out).filter(([key]) => !matchesAny(key, excludes)),
    );
  }
  const includeOnly = (policy.include_only ?? []).filter(
    (value): value is string => typeof value === "string",
  );
  if (includeOnly.length > 0) {
    out = Object.fromEntries(
      Object.entries(out).filter(([key]) => matchesAny(key, includeOnly)),
    );
  }
  for (const [key, value] of Object.entries(policy.set ?? {})) {
    if (typeof key === "string" && value !== null && value !== undefined) {
      out[key] = String(value);
    }
  }
  return out;
}

export const shellenvInternals = { globToRegExp, matchesAny };
