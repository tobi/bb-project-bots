export type OrderableRoot = {
  id: string;
  updatedAt: number;
  createdAt?: number;
  isPinned?: boolean;
};

/**
 * Default display order is latest activity first. With `keepOrder`, pinned
 * threads come first and the rest follow by creation time, newest first, so
 * activity never moves a row.
 */
export function compareThreads(keepOrder: boolean): (a: OrderableRoot, b: OrderableRoot) => number {
  if (!keepOrder) return (a, b) => b.updatedAt - a.updatedAt;
  return (a, b) =>
    Number(Boolean(b.isPinned)) - Number(Boolean(a.isPinned)) ||
    (b.createdAt ?? 0) - (a.createdAt ?? 0) ||
    a.id.localeCompare(b.id);
}

/**
 * Sort root threads for a bot:
 * - Regular threads come first: newly created / unranked threads (newest first),
 *   followed by ranked regular threads in their saved threadOrder.
 * - Thread bots (Reviewer, Lander, etc.) always follow at the end (preserving
 *   any saved relative order, otherwise newest first).
 * - Dream bot threads always appear last.
 * - With `keepOrder`, pinned threads lead their group and unranked threads are
 *   ordered by creation time instead of activity.
 */
export function sortBotRoots<T extends OrderableRoot>(
  roots: readonly T[],
  threadOrder: readonly string[],
  threadBotIds: ReadonlySet<string>,
  dreamThreadIds: ReadonlySet<string> = new Set(),
  keepOrder = false,
): T[] {
  const rank = new Map(threadOrder.map((id, idx) => [id, idx]));

  const unrankedNormal: T[] = [];
  const rankedNormal: T[] = [];
  const rankedBots: T[] = [];
  const unrankedBots: T[] = [];
  const dreams: T[] = [];

  for (const root of roots) {
    if (dreamThreadIds.has(root.id)) {
      dreams.push(root);
      continue;
    }
    const isBot = threadBotIds.has(root.id);
    const isRanked = rank.has(root.id);
    if (isBot && isRanked) rankedBots.push(root);
    else if (isBot) unrankedBots.push(root);
    else if (!isRanked) unrankedNormal.push(root);
    else rankedNormal.push(root);
  }

  const byDefault = compareThreads(keepOrder);
  const pinnedFirst = (list: T[]) =>
    keepOrder ? [...list.filter((t) => t.isPinned), ...list.filter((t) => !t.isPinned)] : list;

  unrankedNormal.sort(byDefault);
  rankedNormal.sort((a, b) => rank.get(a.id)! - rank.get(b.id)!);
  rankedBots.sort((a, b) => rank.get(a.id)! - rank.get(b.id)!);
  unrankedBots.sort(byDefault);
  dreams.sort(byDefault);

  return [
    ...pinnedFirst([...unrankedNormal, ...rankedNormal]),
    ...pinnedFirst([...rankedBots, ...unrankedBots]),
    ...dreams,
  ];
}

/**
 * Identify the single most recently active root thread independent of manual display order.
 * Auto-settle must NEVER settle this thread.
 */
export function mostRecentRootId<T extends OrderableRoot>(
  roots: readonly T[],
  activityOf: (root: T) => number = (r) => r.updatedAt,
): string | null {
  let bestId: string | null = null;
  let bestAt = -Infinity;
  for (const root of roots) {
    const at = activityOf(root);
    if (at > bestAt) {
      bestAt = at;
      bestId = root.id;
    }
  }
  return bestId;
}
