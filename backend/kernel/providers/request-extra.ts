/** Explicit user request fields must not override safety- or routing-critical keys. */
export function sanitizeRequestExtra(
  extra: unknown,
  protectedKeys: Set<string>,
): Record<string, unknown> {
  if (!extra || typeof extra !== "object" || Array.isArray(extra)) return {};
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(extra as Record<string, unknown>)) {
    if (protectedKeys.has(key)) continue;
    if (/(?:api[-_]?key|authorization|secret|token)/iu.test(key)) continue;
    out[key] = value;
  }
  return out;
}
