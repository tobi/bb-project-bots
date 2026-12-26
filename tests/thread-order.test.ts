import { describe, expect, it } from "vitest";
import { mostRecentRootId, sortBotRoots } from "../lib/thread-order";

describe("thread-order", () => {
  it("places regular threads first (new unranked above ranked) and appends thread bots and Dream at the end", () => {
    const roots = [
      { id: "thr_old_a", updatedAt: 100 },
      { id: "thr_old_b", updatedAt: 200 },
      { id: "thr_lander", updatedAt: 50 },
      { id: "thr_dream", updatedAt: 900 },
      { id: "thr_brand_new", updatedAt: 500 },
    ];
    const sorted = sortBotRoots(
      roots,
      ["thr_lander", "thr_old_a", "thr_old_b"],
      new Set(["thr_lander"]),
      new Set(["thr_dream"]),
    );
    expect(sorted.map((r) => r.id)).toEqual([
      "thr_brand_new",
      "thr_old_a",
      "thr_old_b",
      "thr_lander",
      "thr_dream",
    ]);
  });

  it("identifies the newest thread by activity independent of display order", () => {
    const roots = [
      { id: "thr_first_in_order", updatedAt: 100 },
      { id: "thr_actually_newest", updatedAt: 999 },
      { id: "thr_middle", updatedAt: 500 },
    ];
    expect(mostRecentRootId(roots)).toBe("thr_actually_newest");
  });

  it("keeps rows in place on activity and leads with pinned threads when the order is fixed", () => {
    const roots = [
      { id: "thr_home", createdAt: 1, updatedAt: 1, isPinned: true },
      { id: "thr_placed", createdAt: 2, updatedAt: 2 },
      { id: "thr_older", createdAt: 3, updatedAt: 3 },
      { id: "thr_newer", createdAt: 4, updatedAt: 4 },
    ];
    const ids = (list: typeof roots) =>
      sortBotRoots(list, ["thr_placed"], new Set(), new Set(), true).map((r) => r.id);
    const expected = ["thr_home", "thr_newer", "thr_older", "thr_placed"];
    expect(ids(roots)).toEqual(expected);
    expect(ids(roots.map((r) => (r.id === "thr_older" ? { ...r, updatedAt: 999 } : r)))).toEqual(expected);
  });
});
