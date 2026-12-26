type OrderableBot = { id: string; name: string };

/**
 * Fixed bot order: pinned bots first, then saved positions. Bots without a
 * saved position follow alphabetically, so activity never moves a row.
 */
export function sortBotsByPlacement<T extends OrderableBot>(
  bots: readonly T[],
  botOrder: readonly string[],
  pinnedIds: ReadonlySet<string>,
): T[] {
  const rank = new Map(botOrder.map((id, idx) => [id, idx]));
  const rankOf = (bot: T) => rank.get(bot.id) ?? botOrder.length;
  return [...bots].sort(
    (a, b) =>
      Number(pinnedIds.has(b.id)) - Number(pinnedIds.has(a.id)) ||
      rankOf(a) - rankOf(b) ||
      a.name.localeCompare(b.name) ||
      a.id.localeCompare(b.id),
  );
}

/**
 * Apply a new order for one group of siblings to the flat saved order. Bots
 * outside the group keep their slots; siblings without a slot are appended.
 */
export function mergeBotOrder(saved: readonly string[], siblings: readonly string[]): string[] {
  const queue = [...new Set(siblings)];
  const moving = new Set(queue);
  const merged = saved.map((id) => (moving.has(id) ? queue.shift()! : id));
  return [...merged, ...queue];
}
