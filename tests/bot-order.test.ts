import { describe, expect, it } from "vitest";
import { mergeBotOrder, sortBotsByPlacement } from "../lib/bot-order";

const bot = (id: string, name = id) => ({ id, name });

describe("bot-order", () => {
  it("puts pinned bots first, then saved positions, then the rest by name", () => {
    const bots = [bot("new_b", "Beta"), bot("new_a", "Alpha"), bot("second"), bot("first"), bot("pinned")];
    const sorted = sortBotsByPlacement(bots, ["first", "second"], new Set(["pinned"]));
    expect(sorted.map((b) => b.id)).toEqual(["pinned", "first", "second", "new_a", "new_b"]);
  });

  it("reorders one sibling group without touching other bots", () => {
    expect(mergeBotOrder(["a", "x", "b", "y"], ["b", "a", "c"])).toEqual(["b", "x", "a", "y", "c"]);
  });
});
