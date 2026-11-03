"use client";

import { cx } from "./cx.ts";

export interface ChipProps {
  label: string;
  /** Selectable chips render as toggle buttons (aria-pressed). */
  selected?: boolean;
  onToggle?: (selected: boolean) => void;
  /** Removable chips get a labelled remove button. */
  onRemove?: () => void;
  className?: string;
}

/** Filter/selection chip (Tandem extension, approved rev. 3). */
export function Chip({ label, selected = false, onToggle, onRemove, className }: ChipProps) {
  return (
    <span className={cx("cn-chip", selected && "cn-chip--selected", className)}>
      {onToggle ? (
        <button type="button" className="cn-chip__toggle" aria-pressed={selected} onClick={() => onToggle(!selected)}>
          {label}
        </button>
      ) : (
        <span className="cn-chip__label">{label}</span>
      )}
      {onRemove ? (
        <button type="button" className="cn-chip__remove" aria-label={`Remove ${label}`} onClick={onRemove}>
          <span aria-hidden="true">×</span>
        </button>
      ) : null}
    </span>
  );
}
