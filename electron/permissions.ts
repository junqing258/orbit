export const CLIPBOARD_WRITE_PERMISSION = "clipboard-sanitized-write";

/**
 * The renderer is hardened to deny every permission request except clipboard
 * writes from trusted app pages, which `navigator.clipboard.writeText` needs.
 */
export function isPermissionGranted(
  permission: string,
  requestingUrl: string | undefined,
  isTrustedUrl: (url: string) => boolean,
): boolean {
  if (permission !== CLIPBOARD_WRITE_PERMISSION) return false;
  if (!requestingUrl) return false;
  return isTrustedUrl(requestingUrl);
}
