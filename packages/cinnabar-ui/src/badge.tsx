import type { ReactNode } from "react";
import { cx } from "./cx.ts";

export interface BadgeProps {
  /** Status colors are for state only, never decoration. Omit for a neutral badge. */
  status?: "success" | "pending" | "failed" | "new";
  /** Monospace label, for scopes, IDs and SHAs. */
  mono?: boolean;
  children: ReactNode;
  className?: string;
}

/** Outline badge with a status dot. */
export function Badge({ status, mono = false, children, className }: BadgeProps) {
  return (
    <span className={cx("cn-badge", status && `cn-badge--${status}`, mono && "cn-badge--mono", className)}>
      {status ? <span className="cn-badge__dot" aria-hidden="true" /> : null}
      {children}
    </span>
  );
}
