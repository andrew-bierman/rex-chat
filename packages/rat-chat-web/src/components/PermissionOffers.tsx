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
import {
  domIdToken,
  nextFocusedIndex,
  permissionActionLabel,
  permissionOptionVariant,
  permissionRegionSummary,
} from "./composer-a11y";

export interface PermissionOffersProps {
  offers: PermissionOffer[];
  disabled: boolean;
  onRespond: (turnId: string, permissionId: string, optionId: PermissionOptionId) => void;
}

export function PermissionOffers({
  offers,
  disabled,
  onRespond,
}: PermissionOffersProps) {
  const idPrefix = useId();
  const groups = normalizeOffers(offers);
  const liveSummary = permissionRegionSummary(groups);

  const handleActionClick = (
    event: MouseEvent<HTMLButtonElement>,
    turnId: string,
    permissionId: string,
    optionId: PermissionOptionId,
  ) => {
    if (!isTrustedClick(event.nativeEvent) || disabled) return;
    onRespond(turnId, permissionId, optionId);
  };

  const handleActionsKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const buttons = Array.from(
      event.currentTarget.querySelectorAll<HTMLButtonElement>("button:not(:disabled)"),
    );
    const active = event.currentTarget.ownerDocument?.activeElement;
    const currentIndex = buttons.findIndex((button) => button === active);
    const nextIndex = nextFocusedIndex(currentIndex, buttons.length, event.key);
    if (nextIndex === null) return;
    event.preventDefault();
    buttons[nextIndex]?.focus();
  };

  return (
    <>
      <div aria-atomic="true" aria-live="polite" className="sr-only" role="status">
        {liveSummary}
      </div>
      {groups.length > 0 && (
        <section
          aria-busy={disabled || undefined}
          aria-label="Permission requests"
          className="mx-auto w-full max-w-3xl px-4 pb-2 space-y-2"
        >
          {groups.map((group) => {
            const groupKey = `${group.turn_id}:${group.permission_id}`;
            const titleId = `${idPrefix}-${domIdToken(groupKey)}-title`;
            return (
              <Confirmation
                approval={{ id: group.permission_id }}
                aria-labelledby={titleId}
                className="rat-glass-surface rounded-lg border-amber-500/35 bg-amber-500/5 px-3.5 py-2.5"
                key={groupKey}
                role="group"
                state="approval-requested"
              >
                <ConfirmationTitle className="flex items-start gap-2 text-xs font-medium text-foreground">
                  <ShieldAlertIcon
                    aria-hidden="true"
                    className="mt-0.5 size-4 shrink-0 text-amber-500"
                  />
                  <span id={titleId}>{group.title}</span>
                </ConfirmationTitle>
                <ConfirmationRequest>
                  <ConfirmationActions
                    aria-label="Permission actions"
                    className="mt-2 flex-wrap"
                    onKeyDown={handleActionsKeyDown}
                    role="group"
                  >
                    {group.options.map((opt) => (
                      <ConfirmationAction
                        aria-label={permissionActionLabel(opt.label, group.title)}
                        disabled={disabled}
                        key={opt.option_id}
                        onClick={(e) =>
                          handleActionClick(e, group.turn_id, group.permission_id, opt.option_id)
                        }
                        size="sm"
                        variant={permissionOptionVariant(opt.option_id)}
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
