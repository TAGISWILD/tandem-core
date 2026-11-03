"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { Avatar, Badge, Button } from "@tandem/cinnabar-ui";
import type { ChatMessage } from "@/lib/app";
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

export function Composer({ repo }: { repo: string }) {
  const [text, setText] = useState("");
  const { run, pending, error } = useAction();
  async function send() {
    if (!text.trim()) return;
    if (await run("channel.post", { repo, text })) setText("");
  }
  return (
    <form
      className="ch-compose"
      onSubmit={(e) => {
        e.preventDefault();
        void send();
      }}
    >
      <textarea
        className="ch-input"
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.shiftKey) {
            e.preventDefault();
            void send();
          }
        }}
        placeholder="Message the team and agents… (@Codex, @agents, @all)"
        rows={2}
        maxLength={8000}
        aria-label="Message"
      />
      <Button type="submit" loading={pending} disabled={!text.trim()}>
        Send
      </Button>
      <ErrorNote error={error} />
    </form>
  );
}
