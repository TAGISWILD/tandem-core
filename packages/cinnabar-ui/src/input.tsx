"use client";

import { useId, type InputHTMLAttributes, type ReactNode } from "react";
import { cx } from "./cx.ts";

export interface InputProps extends Omit<InputHTMLAttributes<HTMLInputElement>, "prefix"> {
  /** Visible label; always rendered and associated with the field. */
  label: string;
  hint?: ReactNode;
  /** Error message; sets aria-invalid and replaces the hint. */
  error?: ReactNode;
  prefix?: ReactNode;
  suffix?: ReactNode;
  /** Monospace value, for codes and IDs. */
  mono?: boolean;
}

/** Filled input with a Sindoor glow ring on focus. */
export function Input({ label, hint, error, prefix, suffix, mono = false, id, className, ...rest }: InputProps) {
  const autoId = useId();
  const fieldId = id ?? autoId;
  const noteId = `${fieldId}-note`;
  const note = error ?? hint;
  return (
    <label className={cx("cn-field", className)} htmlFor={fieldId}>
      <span className="cn-field__label">{label}</span>
      <span className={cx("cn-input", error ? "cn-input--invalid" : null)}>
        {prefix ? <span className="cn-input__affix">{prefix}</span> : null}
        <input id={fieldId} className={cx("cn-input__control", mono && "cn-input__control--mono")} aria-invalid={error ? true : undefined} aria-describedby={note ? noteId : undefined} {...rest} />
        {suffix ? <span className="cn-input__affix">{suffix}</span> : null}
      </span>
      {note ? <span id={noteId} className={cx("cn-field__note", error ? "cn-field__note--error" : null)}>{note}</span> : null}
    </label>
  );
}
