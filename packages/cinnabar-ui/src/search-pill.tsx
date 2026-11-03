"use client";

import { useEffect, useRef, type FormEvent } from "react";
import { cx } from "./cx.ts";

export interface SearchPillProps {
  placeholder?: string;
  /** Shortcut hint; Ctrl/Cmd+K focuses the field. */
  shortcut?: string;
  defaultValue?: string;
  /** Accessible name for the search landmark. */
  label?: string;
  onSubmit: (query: string) => void;
  className?: string;
}

/** Pill-shaped search with a Ctrl K shortcut, from Cinnabar's search pattern. */
export function SearchPill({ placeholder = "Search", shortcut = "Ctrl K", defaultValue, label = "Search", onSubmit, className }: SearchPillProps) {
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        input.current?.focus();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    onSubmit(input.current?.value.trim() ?? "");
  }

  return (
    <form role="search" aria-label={label} className={cx("cn-search-pill", className)} onSubmit={submit}>
      <input ref={input} type="search" className="cn-search-pill__input" placeholder={placeholder} defaultValue={defaultValue} aria-label={label} />
      <kbd className="cn-search-pill__shortcut" aria-hidden="true">{shortcut}</kbd>
    </form>
  );
}
