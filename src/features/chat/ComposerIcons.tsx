import type React from "react";

type IconProps = React.SVGProps<SVGSVGElement>;

/**
 * Optically balanced "+" icon calibrated for the 32px composer toolbar buttons
 * so its visual span and rendered stroke weight match enclosed glyphs (`[/]`, `@`, shield).
 */
export function ComposerPlusIcon({ className, ...props }: IconProps) {
  return (
    <svg
      viewBox="0 0 20 20"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.6}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
      {...props}
    >
      <path d="M10 3.5v13" />
      <path d="M3.5 10h13" />
    </svg>
  );
}

/**
 * Rounded keycap Slash Command icon (`[/]`) with a steep (~66°) forward slash
 * so it clearly reads as a command trigger rather than a 45° diagonal separator.
 */
export function ComposerSlashIcon({ className, ...props }: IconProps) {
  return (
    <svg
      viewBox="0 0 20 20"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
      {...props}
    >
      <rect x="2.75" y="2.75" width="14.5" height="14.5" rx="4" />
      <path d="M11.55 6.45 8.45 13.55" />
    </svg>
  );
}
