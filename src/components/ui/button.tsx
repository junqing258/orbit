import * as React from "react";
import { Slot } from "@radix-ui/react-slot";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "@/lib/utils";

const buttonVariants = cva(
  "inline-flex items-center justify-center gap-1.5 whitespace-nowrap rounded-full text-[13px] font-medium leading-none transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:ring-offset-1 disabled:pointer-events-none cursor-pointer",
  {
    variants: {
      variant: {
        default:
          "bg-primary text-primary-foreground hover:opacity-85 active:opacity-75 disabled:bg-ash disabled:text-primary-foreground",
        destructive:
          "bg-destructive text-destructive-foreground hover:opacity-90 active:opacity-80 disabled:opacity-45",
        secondary:
          "bg-soft-cloud text-ink hover:bg-surface-pill disabled:opacity-45",
        outline:
          "border border-hairline bg-canvas text-ink hover:bg-soft-cloud disabled:opacity-45",
        ghost:
          "bg-transparent text-graphite hover:bg-soft-cloud hover:text-ink disabled:opacity-45",
        link: "rounded-none bg-transparent px-0 text-ink underline decoration-steel underline-offset-4 hover:decoration-ink disabled:opacity-45",
      },
      size: {
        default: "h-9 px-4.5 py-2 text-[13px]",
        sm: "h-8 px-3.5 text-xs",
        lg: "h-10 px-5 text-[13px]",
        icon: "h-8 w-8 p-0",
      },
    },
    defaultVariants: {
      variant: "default",
      size: "default",
    },
  },
);

export interface ButtonProps
  extends React.ButtonHTMLAttributes<HTMLButtonElement>,
    VariantProps<typeof buttonVariants> {
  asChild?: boolean;
}

export const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  ({ className, variant, size, asChild = false, ...props }, ref) => {
    const Comp = asChild ? Slot : "button";
    return (
      <Comp
        className={cn(buttonVariants({ variant, size, className }))}
        ref={ref}
        {...props}
      />
    );
  },
);
Button.displayName = "Button";
