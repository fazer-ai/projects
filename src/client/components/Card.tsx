import type { HTMLAttributes, ReactNode, Ref } from "react";
import { cn } from "@/client/lib/utils";

interface CardProps extends HTMLAttributes<HTMLDivElement> {
  children: ReactNode;
  ref?: Ref<HTMLDivElement>;
}

export function Card({ children, className, ...props }: CardProps) {
  return (
    <div
      className={cn(
        "rounded-lg border border-border bg-bg-secondary p-5",
        className,
      )}
      {...props}
    >
      {children}
    </div>
  );
}
