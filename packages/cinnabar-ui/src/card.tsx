import type { HTMLAttributes, ReactNode } from "react";
import { cx } from "./cx.ts";

export interface CardProps extends Omit<HTMLAttributes<HTMLElement>, "title"> {
  /** `interactive` adds the Sindoor hover border for clickable cards. */
  variant?: "filled" | "interactive";
  /** Rendered as a heading at the top of the card. */
  title?: ReactNode;
  /** Semantic element; `section` when the card has a title. */
  as?: "section" | "article" | "div";
}

/** Graphite surface, 20px radius, 1px hairline. */
export function Card({ variant = "filled", title, as, className, children, ...rest }: CardProps) {
  const Tag = as ?? (title ? "section" : "div");
  return (
    <Tag className={cx("cn-card", `cn-card--${variant}`, className)} {...rest}>
      {title ? <h2 className="cn-card__title">{title}</h2> : null}
      {children}
    </Tag>
  );
}
