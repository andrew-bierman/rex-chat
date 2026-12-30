"use client";

import { cn } from "@/lib/utils";
import {
  type CSSProperties,
  type ElementType,
  memo,
  useMemo,
} from "react";

export type TextShimmerProps = {
  children: string;
  as?: ElementType;
  className?: string;
  duration?: number;
  spread?: number;
};

const DEFAULT_DURATION_SECONDS = 2;

export function computeShimmerSpread(
  text: string | undefined,
  spread: number,
): number {
  const safeSpread = Number.isFinite(spread) && spread > 0 ? spread : 0;
  return (text?.length ?? 0) * safeSpread;
}

export function normalizeShimmerDuration(duration: number): number {
  return Number.isFinite(duration) && duration > 0
    ? duration
    : DEFAULT_DURATION_SECONDS;
}

export function buildShimmerStyle(
  text: string | undefined,
  duration: number,
  spread: number,
): CSSProperties {
  const dynamicSpread = computeShimmerSpread(text, spread);
  const safeDuration = normalizeShimmerDuration(duration);
  return {
    "--spread": `${dynamicSpread}px`,
    "--shimmer-duration": `${safeDuration}s`,
    backgroundImage:
      "var(--bg), linear-gradient(var(--color-muted-foreground), var(--color-muted-foreground))",
  } as CSSProperties;
}

const ShimmerComponent = ({
  children,
  as: Component = "p",
  className,
  duration = DEFAULT_DURATION_SECONDS,
  spread = 2,
}: TextShimmerProps) => {
  const style = useMemo(
    () => buildShimmerStyle(children, duration, spread),
    [children, duration, spread],
  );

  return (
    <Component
      className={cn(
        "rat-shimmer relative inline-block bg-[length:250%_100%,auto] bg-clip-text text-transparent",
        "[--bg:linear-gradient(90deg,#0000_calc(50%-var(--spread)),var(--color-background),#0000_calc(50%+var(--spread)))] [background-repeat:no-repeat,padding-box]",
        className,
      )}
      style={style}
    >
      {children}
    </Component>
  );
};

export const Shimmer = memo(ShimmerComponent);
Shimmer.displayName = "Shimmer";
