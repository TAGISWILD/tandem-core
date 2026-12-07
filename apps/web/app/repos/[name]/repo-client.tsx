"use client";

/** Branch / staging-ref switcher; keeps the current path. */
export function RefPicker({ current, branches, staging }: { current: string; branches: string[]; staging: string[] }) {
  return (
    <label className="ref-picker">
      <span className="sr-only">Branch</span>
      <select
        value={current}
        onChange={(e) => {
          const url = new URL(window.location.href);
          url.searchParams.set("ref", e.target.value);
          window.location.assign(url.toString());
        }}
      >
        <optgroup label="Branches">
          {branches.map((b) => (
            <option key={b} value={b}>
              {b}
            </option>
          ))}
        </optgroup>
        {staging.length ? (
          <optgroup label="Agent staging">
            {staging.map((s) => (
              <option key={s} value={s}>
                {s.replace(/^tandem\/agents\/([0-9a-f]{8})[0-9a-f-]{28}\//, "$1/")}
              </option>
            ))}
          </optgroup>
        ) : null}
        {!branches.includes(current) && !staging.includes(current) && current ? <option value={current}>{current.slice(0, 12)}</option> : null}
      </select>
    </label>
  );
}
