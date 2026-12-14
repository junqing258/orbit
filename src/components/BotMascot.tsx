import botMascot from "@/assets/bot-mascot.webp";
import { cn } from "@/lib/utils";

export function BotMascot({
  className,
  alt = "",
}: {
  className?: string;
  alt?: string;
}) {
  return (
    <img
      src={botMascot}
      alt={alt}
      width={256}
      height={256}
      draggable={false}
      className={cn("select-none object-contain", className)}
    />
  );
}
