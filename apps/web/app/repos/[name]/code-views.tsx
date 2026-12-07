import type { ReactNode } from "react";
import type { Commit, FileChange, TreeEntry } from "@/lib/git";
import { Ago } from "../../ui";

const bytes = (n: number | null) =>
  n == null ? "" : n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`;

export function FileList({ repo, entries, q, last }: { repo: string; entries: TreeEntry[]; q: string; last?: Commit | null }) {
  return (
    <div className="code-box">
      {last ? <LastCommit repo={repo} commit={last} /> : null}
      <ul className="files">
        {entries.map((e) => {
          const href = `/repos/${repo}/${e.type === "tree" ? "tree" : "blob"}/${e.path.split("/").map(encodeURIComponent).join("/")}${q}`;
          return (
            <li key={e.path} className="files__row">
              <span className={e.type === "tree" ? "files__icon is-dir" : "files__icon"} aria-hidden="true">
                {e.type === "tree" ? "▸" : e.type === "commit" ? "◆" : "·"}
              </span>
              {e.type === "commit" ? (
                <span className="files__name mono">{e.name} (submodule)</span>
              ) : (
                <a href={href} className="files__name mono">
                  {e.name}
                </a>
              )}
              <span className="files__size">{bytes(e.size)}</span>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

export function LastCommit({ repo, commit }: { repo: string; commit: Commit }) {
  return (
    <div className="code-box__head">
      <span className="code-box__who">{commit.author}</span>
      <a href={`/repos/${repo}/commit/${commit.sha}`} className="code-box__msg">
        {commit.subject}
      </a>
      <span className="code-box__meta">
        <a href={`/repos/${repo}/commit/${commit.sha}`} className="mono">
          {commit.sha.slice(0, 7)}
        </a>{" "}
        · <Ago at={commit.at} />
      </span>
    </div>
  );
}

export function CodeView({ text, path }: { text: string; path: string }) {
  const lines = text.replace(/\n$/, "").split("\n");
  return (
    <div className="code-scroll" role="region" aria-label={path} tabIndex={0}>
      <table className="code">
        <tbody>
          {lines.map((l, i) => (
            <tr key={i} id={`L${i + 1}`}>
              <td className="code__n">
                <a href={`#L${i + 1}`}>{i + 1}</a>
              </td>
              <td className="code__l">{l || " "}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function CommitList({ repo, commits, path }: { repo: string; commits: Commit[]; path?: string }) {
  let day = "";
  const out: ReactNode[] = [];
  for (const c of commits) {
    const d = c.at.slice(0, 10);
    if (d !== day) {
      day = d;
      out.push(
        <li key={`d-${d}`} className="commits__day">
          Commits on {new Date(c.at).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" })}
        </li>,
      );
    }
    out.push(
      <li key={c.sha} className="list-row">
        <div className="list-row__main">
          <a className="list-row__title" href={`/repos/${repo}/commit/${c.sha}`}>
            {c.subject || "(no message)"}
          </a>
          <div className="list-row__meta">
            <span>{c.author}</span>
            <Ago at={c.at} />
            {c.parents.length > 1 ? <span>merge</span> : null}
          </div>
        </div>
        <a className="mono small sha-chip" href={`/repos/${repo}/commit/${c.sha}`}>
          {c.sha.slice(0, 7)}
        </a>
      </li>,
    );
  }
  return out.length ? (
    <ul className="list commits">{out}</ul>
  ) : (
    <p className="muted">{path ? "No commits touch this path." : "No commits yet."}</p>
  );
}

const STATUS: Record<string, string> = { A: "added", M: "modified", D: "deleted", R: "renamed", C: "copied", T: "type changed" };

export function Diff({ file }: { file: FileChange }) {
  const lines = file.hunks?.replace(/\n$/, "").split("\n") ?? [];
  let oldN = 0;
  let newN = 0;
  return (
    <section className="diff" id={`f-${encodeURIComponent(file.path)}`}>
      <header className="diff__head">
        <span className="mono diff__path">
          {file.oldPath ? `${file.oldPath} → ` : ""}
          {file.path}
        </span>
        <span className="diff__stat">
          <span className="diff__badge">{STATUS[file.status] ?? file.status}</span>
          {file.additions != null ? <span className="diff__add">+{file.additions}</span> : null}
          {file.deletions != null ? <span className="diff__del">−{file.deletions}</span> : null}
          {file.additions == null ? <span>binary</span> : null}
        </span>
      </header>
      {lines.length ? (
        <div className="code-scroll">
          <table className="code diff__table">
            <tbody>
              {lines.map((l, i) => {
                if (l.startsWith("@@")) {
                  const m = /@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(l);
                  if (m) {
                    oldN = Number(m[1]);
                    newN = Number(m[2]);
                  }
                  return (
                    <tr key={i} className="diff__hunk">
                      <td className="code__n" />
                      <td className="code__n" />
                      <td className="code__l">{l}</td>
                    </tr>
                  );
                }
                if (l.startsWith("\\")) return null;
                const kind = l[0] === "+" ? "add" : l[0] === "-" ? "del" : "ctx";
                const o = kind === "add" ? "" : oldN++;
                const n = kind === "del" ? "" : newN++;
                return (
                  <tr key={i} className={`diff__${kind}`}>
                    <td className="code__n">{o}</td>
                    <td className="code__n">{n}</td>
                    <td className="code__l">{l || " "}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      ) : (
        <p className="muted small diff__empty">{file.additions == null ? "Binary file not shown." : "No textual changes."}</p>
      )}
    </section>
  );
}

/**
 * A small, safe Markdown subset for READMEs: headings, paragraphs, lists,
 * fenced code, quotes, rules, inline code, bold, italics and http(s)/relative
 * links. Everything is rendered as React text, never as raw HTML.
 */
export function Markdown({ source, repo, dir, q }: { source: string; repo: string; dir: string; q: string }) {
  const out: ReactNode[] = [];
  const lines = source.replace(/\r\n/g, "\n").split("\n");
  let i = 0;
  let k = 0;
  const key = () => k++;
  const link = (href: string) => {
    if (/^https?:\/\//i.test(href)) return href;
    if (/^[a-z]+:/i.test(href) || href.startsWith("//")) return null; // javascript:, data:, etc.
    if (href.startsWith("#")) return href;
    const path = [...(dir ? dir.split("/") : []), ...href.split("/")].reduce<string[]>((acc, p) => {
      if (p === "..") acc.pop();
      else if (p && p !== ".") acc.push(p);
      return acc;
    }, []);
    return `/repos/${repo}/blob/${path.map(encodeURIComponent).join("/")}${q}`;
  };
  const inline = (s: string): ReactNode[] => {
    const parts: ReactNode[] = [];
    const re = /(`[^`]+`)|(\*\*[^*]+\*\*)|(\*[^*\s][^*]*\*|_[^_\s][^_]*_)|(\[([^\]]+)\]\(([^)\s]+)\))/g;
    let last = 0;
    for (let m; (m = re.exec(s)); ) {
      if (m.index > last) parts.push(s.slice(last, m.index));
      if (m[1]) parts.push(<code key={key()}>{m[1].slice(1, -1)}</code>);
      else if (m[2]) parts.push(<strong key={key()}>{m[2].slice(2, -2)}</strong>);
      else if (m[3]) parts.push(<em key={key()}>{m[3].slice(1, -1)}</em>);
      else if (m[4]) {
        const href = link(m[6]);
        parts.push(href ? <a key={key()} href={href} rel="noopener noreferrer">{m[5]}</a> : m[5]);
      }
      last = re.lastIndex;
    }
    if (last < s.length) parts.push(s.slice(last));
    return parts;
  };

  while (i < lines.length) {
    const line = lines[i];
    if (/^```/.test(line)) {
      const body: string[] = [];
      i++;
      while (i < lines.length && !/^```/.test(lines[i])) body.push(lines[i++]);
      i++;
      out.push(<pre key={key()} className="md-pre"><code>{body.join("\n")}</code></pre>);
      continue;
    }
    const h = /^(#{1,6})\s+(.*)$/.exec(line);
    if (h) {
      const Tag = `h${Math.min(h[1].length + 1, 6)}` as "h2";
      out.push(<Tag key={key()}>{inline(h[2].replace(/\s+#+$/, ""))}</Tag>);
      i++;
      continue;
    }
    if (/^(-{3,}|\*{3,})\s*$/.test(line)) {
      out.push(<hr key={key()} />);
      i++;
      continue;
    }
    if (/^\s*([-*+]|\d+\.)\s+/.test(line)) {
      const ordered = /^\s*\d+\./.test(line);
      const items: ReactNode[] = [];
      while (i < lines.length && /^\s*([-*+]|\d+\.)\s+/.test(lines[i])) {
        const t = lines[i].replace(/^\s*([-*+]|\d+\.)\s+/, "");
        const task = /^\[([ xX])\]\s+(.*)$/.exec(t);
        items.push(<li key={key()}>{task ? <>{task[1] === " " ? "☐ " : "☑ "}{inline(task[2])}</> : inline(t)}</li>);
        i++;
      }
      out.push(ordered ? <ol key={key()}>{items}</ol> : <ul key={key()}>{items}</ul>);
      continue;
    }
    if (/^>\s?/.test(line)) {
      const body: string[] = [];
      while (i < lines.length && /^>\s?/.test(lines[i])) body.push(lines[i++].replace(/^>\s?/, ""));
      out.push(<blockquote key={key()}>{inline(body.join(" "))}</blockquote>);
      continue;
    }
    if (!line.trim()) {
      i++;
      continue;
    }
    const para: string[] = [];
    while (i < lines.length && lines[i].trim() && !/^(#{1,6}\s|```|>|\s*([-*+]|\d+\.)\s)/.test(lines[i])) para.push(lines[i++]);
    if (!para.length) para.push(lines[i++]); // never stall on an unmatched line
    out.push(<p key={key()}>{inline(para.join(" "))}</p>);
  }
  return <div className="md">{out}</div>;
}
