import * as React from "react";
import * as TabsPrimitive from "@radix-ui/react-tabs";
import { cn } from "@/lib/utils";

export const Tabs = TabsPrimitive.Root;

const TabsVariantContext = React.createContext<"pill" | "underline">("pill");

export interface TabsListProps
  extends React.ComponentPropsWithoutRef<typeof TabsPrimitive.List> {
  variant?: "pill" | "underline";
}

export function TabsList({
  className,
  variant = "pill",
  ...props
}: TabsListProps) {
  return (
    <TabsVariantContext.Provider value={variant}>
      <TabsPrimitive.List
        className={cn(
          variant === "underline"
            ? "inline-flex w-full items-center gap-1 border-b border-hairline bg-transparent"
            : "inline-flex items-center gap-1 rounded-full bg-soft-cloud p-1",
          className,
        )}
        {...props}
      />
    </TabsVariantContext.Provider>
  );
}

export function TabsTrigger({
  className,
  ...props
}: React.ComponentPropsWithoutRef<typeof TabsPrimitive.Trigger>) {
  const variant = React.useContext(TabsVariantContext);
  return (
    <TabsPrimitive.Trigger
      className={cn(
        variant === "underline"
          ? "inline-flex cursor-pointer items-center justify-center whitespace-nowrap border-b-[2px] border-transparent px-2.5 py-2.5 text-xs font-medium leading-none text-steel transition-colors duration-150 hover:text-ink data-[state=active]:border-ink data-[state=active]:text-ink"
          : "inline-flex cursor-pointer items-center justify-center whitespace-nowrap rounded-full px-3.5 py-2 text-xs font-medium leading-none text-graphite transition-all duration-150 hover:text-ink data-[state=active]:bg-canvas data-[state=active]:text-ink data-[state=active]:shadow-lift",
        className,
      )}
      {...props}
    />
  );
}

export function TabsContent({
  className,
  ...props
}: React.ComponentPropsWithoutRef<typeof TabsPrimitive.Content>) {
  return (
    <TabsPrimitive.Content
      className={cn("mt-4 focus-visible:outline-none", className)}
      {...props}
    />
  );
}
