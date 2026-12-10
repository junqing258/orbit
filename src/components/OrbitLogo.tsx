import { cn } from "@/lib/utils";

interface OrbitLogoProps {
  className?: string;
  variant?: "default" | "mono";
}

export function OrbitLogo({ className, variant = "default" }: OrbitLogoProps) {
  if (variant === "mono") {
    return (
      <svg
        xmlns="http://www.w3.org/2000/svg"
        viewBox="0 0 24 24"
        fill="none"
        aria-label="Orbit"
        className={cn("select-none", className)}
      >
        <circle
          cx="12"
          cy="12"
          r="4.2"
          stroke="currentColor"
          strokeWidth="1.9"
        />
        <ellipse
          cx="12"
          cy="12"
          rx="9.5"
          ry="4.2"
          transform="rotate(-29 12 12)"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
        />
        <circle cx="19.1" cy="7.5" r="1.65" fill="currentColor" />
      </svg>
    );
  }

  return (
    <img
      src="/orbit-logo.svg"
      alt="Orbit"
      draggable={false}
      className={cn("select-none", className)}
    />
  );
}
