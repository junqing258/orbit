import { cn } from "@/lib/utils";

interface OrbitLogoProps {
  className?: string;
}

export function OrbitLogo({ className }: OrbitLogoProps) {
  return (
    <img
      src="/orbit-logo.svg"
      alt="Orbit"
      draggable={false}
      className={cn("select-none", className)}
    />
  );
}
