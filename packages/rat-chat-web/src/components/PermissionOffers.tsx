import { normalizeOffers, type PermissionOffer, type PermissionOptionId } from "@/api/types";
import {
  Confirmation,
  ConfirmationAction,
  ConfirmationActions,
  ConfirmationRequest,
  ConfirmationTitle,
} from "@/components/ai-elements/confirmation";
import { ShieldAlertIcon } from "lucide-react";
import { type KeyboardEvent, type MouseEvent, useId } from "react";
import { isTrustedClick } from "./chat-state";

export interface PermissionOffersProps {
  offers: PermissionOffer[];
  disabled: boolean;
  onRespond: (turnId: string, permissionId: string, optionId: PermissionOptionId) => void;
}

export function optionVariant(
  optionId: PermissionOptionId,
): "default" | "secondary" | "outline" | "destructive" {
  if (optionId === "allow_once" || optionId === "allow_always") {
    return optionId === "allow_once" ? "default" : "secondary";
  }
  if (optionId === "reject_always") {
    return "destructive";
  }
  return "outline";
}

export function formatPermissionTitle(title: string): string {
  return title.trim() || "Permission requested";
}

export function formatPermissionAnnouncement(
  groups: ReadonlyArray<{ title: string }>,
): string {
  if (groups.length === 0) return "";
  if (groups.length === 1) {
    return `Permission requested: ${formatPermissionTitle(groups[0]!.title)}`;
  }
  return `${groups.length} permission requests pending. First: ${formatPermissionTitle(groups[0]!.title)}`;
}

export function nextPermissionOptionIndex(
  currentIndex: number,
  count: number,
  key: string,
): number | null {
  if (count <= 1 || currentIndex < 0 || currentIndex >= count) return null;
  switch (key) {
    case "ArrowRight":
    case "ArrowDown":
      return (currentIndex + 1) % count;
    case "ArrowLeft":
    case "ArrowUp":
      return (currentIndex - 1 + count) % count;
    case "Home":
      return 0;
    case "End":
      return count - 1;
    default:
      return null;
  }
}

export function PermissionOffers({
  offers,
  disabled,
  onRespond,
}: PermissionOffersProps) {
  const baseId = useId();
  const groups = normalizeOffers(offers);
  const liveAnnouncement = formatPermissionAnnouncement(groups);

  const handleActionClick = (
    event: MouseEvent<HTMLButtonElement>,
    turnId: string,
    permissionId: string,
    optionId: PermissionOptionId,
  ) => {
    if (!isTrustedClick(event.nativeEvent) || disabled) return;
    onRespond(turnId, permissionId, optionId);
  };

  const handleGroupKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (disabled) return;
    const buttons = Array.from(
      event.currentTarget.querySelectorAll<HTMLButtonElement>("button:not(:disabled)"),
    );
    const active =
      event.target instanceof HTMLElement ? event.target.closest("button") : null;
    const currentIndex = active ? buttons.indexOf(active) : -1;
    if (currentIndex === -1) return;
    const nextIndex = nextPermissionOptionIndex(currentIndex, buttons.length, event.key);
    if (nextIndex === null) return;
    event.preventDefault();
    buttons[nextIndex]?.focus();
  };

  const regionLabel =
    groups.length === 1
      ? "Permission request"
      : `Permission requests (${groups.length})`;

  return (
    <>
      <div aria-atomic="true" aria-live="polite" className="sr-only" role="status">
        {liveAnnouncement}
      </div>
      {groups.length > 0 && (
        <section
          aria-label={regionLabel}
          className="mx-auto w-full max-w-3xl px-4 pb-2 space-y-2"
        >
      {groups.map((group, idx) => {
        const titleId = `${baseId}-permission-${idx}`;
        const title = formatPermissionTitle(group.title);
        return (
          <Confirmation
            approval={{ id: group.permission_id }}
            aria-busy={disabled || undefined}
            aria-labelledby={titleId}
            className="rat-glass-surface rounded-lg border-amber-500/35 bg-amber-500/5 px-3.5 py-2.5"
            key={`${group.turn_id}:${group.permission_id}`}
            role="group"
            state="approval-requested"
          >
            <ConfirmationTitle className="flex items-start gap-2 text-xs font-medium text-foreground">
              <ShieldAlertIcon
                aria-hidden="true"
                className="mt-0.5 size-4 shrink-0 text-amber-500"
              />
              <span id={titleId}>{title}</span>
            </ConfirmationTitle>
            <ConfirmationRequest>
              <ConfirmationActions
                aria-labelledby={titleId}
                className="mt-2 flex-wrap"
                onKeyDown={handleGroupKeyDown}
                role="group"
              >
                {group.options.map((opt) => (
                  <ConfirmationAction
                    aria-describedby={titleId}
                    disabled={disabled}
                    key={opt.option_id}
                    onClick={(e) =>
                      handleActionClick(e, group.turn_id, group.permission_id, opt.option_id)
                    }
                    size="sm"
                    variant={optionVariant(opt.option_id)}
                  >
                    {opt.label}
                  </ConfirmationAction>
                ))}
              </ConfirmationActions>
            </ConfirmationRequest>
          </Confirmation>
        );
          })}
        </section>
      )}
    </>
  );
}
