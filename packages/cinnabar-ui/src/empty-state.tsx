import type { ReactNode } from "react";
import { cx } from "./cx.ts";

export interface EmptyStateProps {
  icon?: ReactNode;
  title: string;
  body?: ReactNode;
  /** Usually a Button: the one thing to do next. */
  action?: ReactNode;
  className?: string;
}

/** Empty, error and not-found states. */
export function EmptyState({ icon, title, body, action, className }: EmptyStateProps) {
  return (
    <div className={cx("cn-empty", className)} role="status">
      {icon ? <div className="cn-empty__icon" aria-hidden="true">{icon}</div> : null}
      <h2 className="cn-empty__title">{title}</h2>
      {body ? <p className="cn-empty__body">{body}</p> : null}
      {action ? <div className="cn-empty__action">{action}</div> : null}
    </div>
  );
}
