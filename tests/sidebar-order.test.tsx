// @vitest-environment jsdom

import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { cleanup, createEvent, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { rpcContract } from "../contract";
import { NOW, projectBots, projects, threads } from "../scripts/screenshots/fixtures";

afterEach(cleanup);

const bots = projectBots.slice(0, 2).map((b, i) => ({ ...b, name: ["Alpha", "Beta"][i]!, parentId: null }));
const base = { ...threads.find((t) => t.projectId === bots[0]!.projectId && !t.parentThreadId)!, isUnread: false };
const row = (id: string, createdAt: number, updatedAt: number, isPinned = false) => ({
  ...base, id, displayTitle: id, createdAt, updatedAt, latestAttentionAt: updatedAt, isPinned,
});
// "Beta" and the oldest conversation are the most recently active ones.
const rows = [
  row("home", NOW - 9, NOW - 9, true),
  row("older", NOW - 8, NOW),
  row("newer", NOW - 7, NOW - 7),
];

async function sidebar(keepSidebarOrder: boolean) {
  const { threadLists: [list] } = await loadPluginApp(() => import("../app"));
  let botOrder: string[] = [];
  renderSlot(list, {
    activeThreadId: "home",
    activeProjectId: base.projectId,
    isCompactViewport: false,
    experimental_scrollElement: document.body,
    onNavigate: vi.fn(),
  }, {
    sidebarThreads: { threads: rows, projects },
    rpc: {
      sidebar_state: () => ({
        coordinators: [], projectBots: bots, threadBots: [], hosts: [], threadBindings: [],
        lastViewed: [], lastUsedAt: [{ botId: bots[1]!.id, lastUsedAt: NOW + 1 }], pinnedBotIds: [], botOrder,
        settledThreads: [], threadOrder: [], settings: { autoSettle: false, keepSidebarOrder },
        automatedSummary: [], dreamStates: [],
      }),
      conversation_viewed: () => ({ botId: bots[0]!.id, materializedNow: false }),
      inbox_list: () => ({ open: [], resolvedToday: [] }),
      bot_reorder: (input) => {
        botOrder = rpcContract.bot_reorder.input.parse(input).botIds;
        return { botOrder };
      },
    },
  });
  await screen.findByText("home");
}

const threadIds = () => screen.getAllByRole("link").map((link) => link.getAttribute("href"));
const botNames = () =>
  screen.getAllByRole("button", { name: /^(Collapse|Expand) .* conversations$/ })
    .map((b) => b.getAttribute("aria-label")!.replace(/^\w+ (.*) conversations$/, "$1"));

it("sorts by recent activity by default", async () => {
  await sidebar(false);
  expect(botNames()).toEqual(["Beta", "Alpha"]);
  expect(threadIds()).toEqual(["#thread-older", "#thread-newer", "#thread-home"]);
  fireEvent.contextMenu(screen.getByText("Alpha"));
  expect(await screen.findByText("Pin bot")).toBeTruthy();
  expect(screen.queryByText("Move up")).toBeNull();
});

it("keeps rows in place and moves bots from their context menu when the order is fixed", async () => {
  await sidebar(true);
  expect(botNames()).toEqual(["Alpha", "Beta"]);
  expect(threadIds()).toEqual(["#thread-home", "#thread-newer", "#thread-older"]);

  fireEvent.contextMenu(screen.getByText("Beta"));
  expect(screen.queryByText("Move down")).toBeNull();
  fireEvent.click(await screen.findByText("Move up"));
  await waitFor(() => expect(botNames()).toEqual(["Beta", "Alpha"]));
});

it("reorders bots by dragging when the order is fixed", async () => {
  await sidebar(true);
  const bot = (name: string) => screen.getByText(name).closest("[draggable]")!;
  const dataTransfer = { setData: vi.fn(), getData: () => bots[1]!.id, types: ["application/x-pb-project-bot"] };
  fireEvent.dragStart(bot("Beta"), { dataTransfer });
  // jsdom has no layout, so a negative position is the upper half of the row.
  fireEvent(bot("Alpha"), Object.assign(createEvent.drop(bot("Alpha"), { dataTransfer }), { clientY: -1 }));
  await waitFor(() => expect(botNames()).toEqual(["Beta", "Alpha"]));
});
