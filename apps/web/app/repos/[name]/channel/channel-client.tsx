"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { Avatar, Badge, Button } from "@tandem/cinnabar-ui";
import type { ChatMessage, Mentionable } from "@/lib/app";
import { Ago, ErrorNote, useAction } from "../../../ui";

/** @mentions highlighted; everything else plain text. */
function Body({ text }: { text: string }) {
  const parts: ReactNode[] = [];
  let last = 0;
  for (const m of text.matchAll(/@[A-Za-z0-9._-]{1,40}/g)) {
    if (m.index! > last) parts.push(text.slice(last, m.index));
    parts.push(
      <span key={m.index} className="ch-mention">
        {m[0]}
      </span>,
    );
    last = m.index! + m[0].length;
  }
  parts.push(text.slice(last));
  return <p className="ch-body">{parts}</p>;
}

export function Messages({ messages }: { messages: ChatMessage[] }) {
  const end = useRef<HTMLDivElement>(null);
  const lastId = messages.at(-1)?.id;
  useEffect(() => {
    end.current?.scrollIntoView({ block: "end" });
  }, [lastId]);
  if (!messages.length) {
    return (
      <div className="ch-list ch-list--empty">
        <p className="muted">No messages yet. Say hello to your agents, or ask one to post its plan.</p>
      </div>
    );
  }
  return (
    <div className="ch-list" role="log" aria-live="polite" aria-label="Channel messages">
      {messages.map((m) => (
        <article key={m.id} className={[m.mine ? "ch-msg is-mine" : "ch-msg", m.mentionsMe ? "is-mention" : ""].join(" ")}>
          <Avatar name={m.author} src={m.avatarUrl ?? undefined} shape={m.authorKind === "agent" ? "org" : "person"} size="sm" />
          <div className="ch-msg__main">
            <div className="ch-msg__head">
              <span className="ch-msg__who">{m.author}</span>
              {m.authorKind === "agent" ? <Badge>agent</Badge> : null}
              {m.via && m.via !== "web" && m.via !== m.author ? <span className="ch-msg__via">{`via ${m.via}`}</span> : null}
              <span className="ch-msg__at">
                <Ago at={m.at} />
              </span>
            </div>
            <Body text={m.body} />
          </div>
        </article>
      ))}
      <div ref={end} />
    </div>
  );
}

export function Composer({ repo, people }: { repo: string; people: Mentionable[] }) {
  const [text, setText] = useState("");
  const [caret, setCaret] = useState(0);
  const [active, setActive] = useState(0);
  const [dismissed, setDismissed] = useState<string | null>(null);
  const ref = useRef<HTMLTextAreaElement>(null);
  const { run, pending, error } = useAction();

  // The "@word" being typed just before the caret, if any.
  const m = /(^|\s)@([A-Za-z0-9._-]*)$/.exec(text.slice(0, caret));
  const query = m ? m[2].toLowerCase() : null;
  const matches =
    query === null || dismissed === `${caret}:${query}`
      ? []
      : people.filter((p) => p.handle.toLowerCase().startsWith(query) || p.name.toLowerCase().includes(query)).slice(0, 8);

  function pick(p: Mentionable) {
    const before = text.slice(0, caret).replace(/@([A-Za-z0-9._-]*)$/, `@${p.handle} `);
    const next = before + text.slice(caret);
    setText(next);
    setActive(0);
    requestAnimationFrame(() => {
      ref.current?.focus();
      ref.current?.setSelectionRange(before.length, before.length);
      setCaret(before.length);
    });
  }

  async function send() {
    if (!text.trim()) return;
    if (await run("channel.post", { repo, text })) {
      setText("");
      setCaret(0);
    }
  }

  return (
    <form
      className="ch-compose"
      onSubmit={(e) => {
        e.preventDefault();
        void send();
      }}
    >
      <div className="ch-input-wrap">
        {matches.length ? (
          <ul className="ch-suggest" role="listbox" aria-label="Mention someone">
            {matches.map((p, i) => (
              <li key={p.handle} role="option" aria-selected={i === active}>
                <button
                  type="button"
                  className={i === active ? "ch-suggest__item is-active" : "ch-suggest__item"}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    pick(p);
                  }}
                >
                  {p.kind === "group" ? (
                    <span className="ch-suggest__group" aria-hidden="true">@</span>
                  ) : (
                    <Avatar name={p.name} src={p.avatarUrl ?? undefined} shape={p.kind === "agent" ? "org" : "person"} size="sm" />
                  )}
                  <span className="ch-suggest__name">{p.name}</span>
                  <span className="ch-suggest__handle mono">@{p.handle}</span>
                  {p.kind === "agent" ? <Badge>agent</Badge> : null}
                </button>
              </li>
            ))}
          </ul>
        ) : null}
        <textarea
          ref={ref}
          className="ch-input"
          value={text}
          onChange={(e) => {
            setText(e.target.value);
            setCaret(e.target.selectionStart ?? e.target.value.length);
            setActive(0);
          }}
          onSelect={(e) => setCaret((e.target as HTMLTextAreaElement).selectionStart ?? 0)}
          onKeyDown={(e) => {
            if (matches.length) {
              if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                e.preventDefault();
                setActive((a) => (a + (e.key === "ArrowDown" ? 1 : matches.length - 1)) % matches.length);
                return;
              }
              if (e.key === "Enter" || e.key === "Tab") {
                e.preventDefault();
                pick(matches[active]);
                return;
              }
              if (e.key === "Escape") {
                e.preventDefault();
                setDismissed(`${caret}:${query}`);
                return;
              }
            }
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              void send();
            }
          }}
          placeholder="Message the team and agents… type @ to mention someone"
          rows={2}
          maxLength={8000}
          aria-label="Message"
          aria-autocomplete="list"
        />
      </div>
      <Button type="submit" loading={pending} disabled={!text.trim()}>
        Send
      </Button>
      <ErrorNote error={error} />
    </form>
  );
}
