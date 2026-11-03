import type { ButtonHTMLAttributes, ReactNode } from "react";
import { cx } from "./cx.ts";

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  /** Visual weight. `primary` is the single main action on a surface. */
  variant?: "primary" | "secondary" | "ghost" | "danger";
  size?: "sm" | "md" | "lg";
  /** Shows a busy state and blocks clicks while an action is in flight. */
  loading?: boolean;
  /** Leading icon (1.5px outline per Cinnabar). */
  icon?: ReactNode;
}

/** Pill button. Minimum 44px touch target; 3px Sindoor focus ring. */
export function Button({ variant = "primary", size = "md", loading = false, icon, className, children, disabled, type = "button", ...rest }: ButtonProps) {
  return (
    <button
      type={type}
      className={cx("cn-button", `cn-button--${variant}`, `cn-button--${size}`, className)}
      disabled={disabled || loading}
      aria-busy={loading || undefined}
      {...rest}
    >
      {icon ? <span className="cn-button__icon" aria-hidden="true">{icon}</span> : null}
      {children}
    </button>
  );
}
