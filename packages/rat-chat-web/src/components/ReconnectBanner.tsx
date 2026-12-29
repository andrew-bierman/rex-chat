import { Button } from "@/components/ui/button";
import { RefreshCwIcon, WifiOffIcon } from "lucide-react";

export interface ReconnectBannerProps {
  offline: boolean;
  title: string;
  detail: string;
  retrying: boolean;
  onRetry: () => void;
}

export function ReconnectBanner({
  offline,
  title,
  detail,
  retrying,
  onRetry,
}: ReconnectBannerProps) {
  return (
    <div
      aria-live="polite"
      className="rat-glass-surface border-x-0 border-t-0 bg-amber-500/10 px-3 py-2 text-xs text-foreground"
      role="status"
    >
      <div className="mx-auto flex max-w-3xl items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2">
          {offline ? (
            <WifiOffIcon className="size-3.5 shrink-0 text-amber-500" />
          ) : (
            <RefreshCwIcon
              className={`size-3.5 shrink-0 text-amber-500 ${retrying ? "animate-spin" : ""}`}
            />
          )}
          <div className="min-w-0 truncate">
            <span className="font-medium">{title}</span>
            <span className="text-muted-foreground"> — {detail}</span>
          </div>
        </div>
        <Button
          className="h-6 shrink-0 px-2 text-[11px]"
          disabled={retrying}
          onClick={onRetry}
          size="sm"
          type="button"
          variant="outline"
        >
          {retrying ? "Retrying…" : "Retry now"}
        </Button>
      </div>
    </div>
  );
}
