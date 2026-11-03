// Hand-written component metadata (PLAN.md §3.4). The AST blueprint (props,
// element tree, tokens) is derived from the source by src/build.ts; this file
// holds what the source can't express.

export interface ComponentMeta {
  name: string;
  file: string;
  export: string;
  description: string;
  states: string[];
  a11y: string[];
  /** Approved Tandem extension, not in the published Cinnabar page. */
  extension?: boolean;
}

export const COMPONENTS: ComponentMeta[] = [
  {
    name: "button",
    file: "button.tsx",
    export: "Button",
    description: "Pill button. One primary per surface; secondary, ghost and danger for the rest.",
    states: ["default", "hover", "focus-visible", "active", "disabled", "loading"],
    a11y: ["native <button>, type=button by default", "aria-busy while loading", "44px minimum target", "3px Sindoor focus ring"],
  },
  {
    name: "card",
    file: "card.tsx",
    export: "Card",
    description: "Graphite surface, 20px radius, 1px hairline. Interactive cards get a Sindoor border on hover.",
    states: ["default", "hover (interactive)", "focus-within (interactive)"],
    a11y: ["renders <section> with a heading when titled"],
  },
  {
    name: "search-pill",
    file: "search-pill.tsx",
    export: "SearchPill",
    description: "Pill-shaped search with a Ctrl/Cmd+K focus shortcut.",
    states: ["default", "focus-within", "filled"],
    a11y: ["role=search landmark with an accessible name", "input type=search with aria-label", "shortcut hint hidden from AT"],
    extension: true,
  },
  {
    name: "chip",
    file: "chip.tsx",
    export: "Chip",
    description: "Filter/selection chip; optionally selectable (toggle) and removable.",
    states: ["default", "selected", "focus-visible"],
    a11y: ["toggle is a <button aria-pressed>", "remove button labelled 'Remove <label>'"],
    extension: true,
  },
  {
    name: "badge",
    file: "badge.tsx",
    export: "Badge",
    description: "Outline badge with a status dot. Status colors are for state only.",
    states: ["neutral", "success", "pending", "failed", "new"],
    a11y: ["the dot is decorative; the text carries the meaning"],
  },
  {
    name: "input",
    file: "input.tsx",
    export: "Input",
    description: "Filled text input with a visible label, hint/error and optional affixes.",
    states: ["default", "focus-within", "invalid", "disabled"],
    a11y: ["label always associated via htmlFor/id", "aria-invalid + aria-describedby for errors and hints"],
  },
  {
    name: "avatar",
    file: "avatar.tsx",
    export: "Avatar",
    description: "Circle for people, square for organisations; initials fallback; green dot when online.",
    states: ["image", "initials", "online", "offline"],
    a11y: ["role=img with the name (and presence) as its label", "image alt is empty: the wrapper is labelled"],
  },
  {
    name: "select",
    file: "select.tsx",
    export: "Select",
    description: "Native select styled with tokens: keyboard and screen-reader behaviour for free.",
    states: ["default", "focus-within", "disabled"],
    a11y: ["native <select> semantics", "visible associated label"],
  },
  {
    name: "empty-state",
    file: "empty-state.tsx",
    export: "EmptyState",
    description: "Empty, error and not-found states with a single next action.",
    states: ["empty", "error", "not-found"],
    a11y: ["role=status so the change is announced"],
  },
];
