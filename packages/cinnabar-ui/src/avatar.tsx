import { cx } from "./cx.ts";

export interface AvatarProps {
  /** Full name; used for initials and the accessible label. */
  name: string;
  src?: string;
  /** Circle for people, square for organisations. */
  shape?: "person" | "org";
  presence?: "online" | "offline";
  size?: "sm" | "md" | "lg";
  className?: string;
}

function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  return ((parts[0]?.[0] ?? "") + (parts.length > 1 ? parts[parts.length - 1][0] : "")).toUpperCase();
}

/** Avatar with initials fallback and a green presence dot when online. */
export function Avatar({ name, src, shape = "person", presence, size = "md", className }: AvatarProps) {
  const label = presence ? `${name} (${presence})` : name;
  return (
    <span className={cx("cn-avatar", `cn-avatar--${shape}`, `cn-avatar--${size}`, className)} role="img" aria-label={label}>
      {src ? <img className="cn-avatar__img" src={src} alt="" /> : <span className="cn-avatar__initials" aria-hidden="true">{initials(name)}</span>}
      {presence ? <span className={cx("cn-avatar__presence", `cn-avatar__presence--${presence}`)} aria-hidden="true" /> : null}
    </span>
  );
}
