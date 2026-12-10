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
        <path
          d="M5.6 10.6 4.1 3.9c-.15-.65.52-1.15 1.1-.82l4.55 2.62c1.45-.4 3.05-.4 4.5 0l4.55-2.62c.58-.33 1.25.17 1.1.82l-1.5 6.7c.72 1.05 1.35 2.05 1.72 2.74.22.42.06.94-.37 1.15-2.45 1.18-5.15 3.1-7.75 4.56-2.6-1.46-5.3-3.38-7.75-4.56-.43-.21-.59-.73-.37-1.15.37-.69 1-1.69 1.72-2.74Z"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <circle cx="9.2" cy="11.9" r="1.15" fill="currentColor" />
        <circle cx="14.8" cy="11.9" r="1.15" fill="currentColor" />
        <path
          d="M10.75 15.1h2.5l-1.25 1.55-1.25-1.55Z"
          fill="currentColor"
        />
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
