/**
 * Topic Glob Matching for Tandem Event Subscriptions (PLAN.md §9)
 * Supports globs such as:
 * - 'repo:core_vcs:*'
 * - 'task:task_0891:*'
 * - 'entity:ts:src/*:ObservationEmitted'
 * - '*'
 */

export function matchesTopic(glob: string, topic: string): boolean {
  if (glob === "*" || glob === topic) return true;

  // Convert glob pattern to regex:
  // '*' matches any characters except colons, '**' matches across colons
  const regexStr = glob
    .replace(/[.+^${}()|[\]\\]/g, "\\$&") // Escape regex special chars except *
    .replace(/\*\*/g, ".*")               // ** matches across segments
    .replace(/\*/g, "[^:]*");            // * matches within a segment

  const regex = new RegExp(`^${regexStr}$`);
  return regex.test(topic);
}

export function matchesAnyTopic(globs: Iterable<string>, topic: string): boolean {
  for (const glob of globs) {
    if (matchesTopic(glob, topic)) return true;
  }
  return false;
}
