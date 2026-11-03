"use client";

import { useId, type SelectHTMLAttributes } from "react";
import { cx } from "./cx.ts";

export interface SelectOption {
  value: string;
  label: string;
  disabled?: boolean;
}

export interface SelectProps extends Omit<SelectHTMLAttributes<HTMLSelectElement>, "children"> {
  label: string;
  options: SelectOption[];
  /** Shown as a disabled first option when nothing is selected. */
  placeholder?: string;
}

/** Native select (keyboard and screen-reader behaviour for free), styled with tokens. */
export function Select({ label, options, placeholder, id, className, ...rest }: SelectProps) {
  const autoId = useId();
  const fieldId = id ?? autoId;
  return (
    <label className={cx("cn-field", className)} htmlFor={fieldId}>
      <span className="cn-field__label">{label}</span>
      <span className="cn-select">
        <select id={fieldId} className="cn-select__control" {...rest}>
          {placeholder ? <option value="" disabled>{placeholder}</option> : null}
          {options.map((o) => (
            <option key={o.value} value={o.value} disabled={o.disabled}>{o.label}</option>
          ))}
        </select>
      </span>
    </label>
  );
}
