// @vitest-environment jsdom

import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { cleanup, fireEvent, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { rpcContract } from "../contract";
import { NOW, projectBots, projects, threads } from "../scripts/screenshots/fixtures";

afterEach(cleanup);

const first = threads.find((t) => t.id === "thr_atlas_migrate")!;
const bot = projectBots.find((b) => b.projectId === first.projectId)!;
const second = { ...first, id: "thr_second", displayTitle: "Second conversation", updatedAt: NOW - 1 };

async function sidebar(activeThreadId: string, rows = [first, second]) {
  const { threadLists: [list] } = await loadPluginApp(() => import("../app"));
  const props = {
    activeThreadId,
    activeProjectId: first.projectId,
    isCompactViewport: false,
    experimental_scrollElement: document.body,
    onNavigate: vi.fn(),
  };
  let settledThreads = rows.filter((t) => !t.parentThreadId).map((t) => ({ threadId: t.id, settledAt: NOW }));
  const view = renderSlot(list, props, {
    sidebarThreads: { threads: rows, projects },
    rpc: {
      sidebar_state: () => ({
        coordinators: [], projectBots: [bot], threadBots: [], hosts: [], threadBindings: [],
        lastViewed: [], lastUsedAt: [], pinnedBotIds: [], settledThreads, threadOrder: [],
        settings: { autoSettle: false }, automatedSummary: [], dreamStates: [],
      }),
      conversation_viewed: () => ({ botId: bot.id, materializedNow: false }),
      inbox_list: () => ({ open: [], resolvedToday: [] }),
      thread_settle_set: (input) => {
        const { threadId, settled } = rpcContract.thread_settle_set.input.parse(input);
        if (!settled) settledThreads = settledThreads.filter((t) => t.threadId !== threadId);
        return { settledThreads };
      },
    },
  });
  await screen.findByText(first.displayTitle);
  const Sidebar = list.component;
  return (id: string) => view.rerender(<Sidebar {...props} activeThreadId={id} />);
}

it("keeps settled rows in place when switching conversations and lets the user wake one", async () => {
  const select = await sidebar(first.id);
  const order = () => screen.getAllByRole("link").map((link) => link.getAttribute("href"));
  const expected = [second, first].map((thread) => `#thread-${thread.id}`);
  expect(order()).toEqual(expected);

  select(second.id);
  expect(order()).toEqual(expected);
  expect(screen.getAllByRole("button", { name: "Wake conversation" })).toHaveLength(2);

  const secondRow = () => within(screen.getByText(second.displayTitle).closest("li")!);
  fireEvent.click(secondRow().getByRole("button", { name: "Wake conversation" }));
  await screen.findByText("Settled (1)");
  expect(secondRow().queryByRole("button", { name: "Settle conversation" })).not.toBeNull();
});

it("reveals a selected child inside its settled root", async () => {
  const child = { ...first, id: "thr_child", parentThreadId: first.id, displayTitle: "Nested conversation" };
  await sidebar(child.id, [first, child]);
  await screen.findByText(child.displayTitle);
  expect(screen.getByRole("button", { name: /Settled \(1\)/ }).getAttribute("aria-expanded")).toBe("true");
});

it("keeps a conversation active when a child has newer activity", async () => {
  const child = { ...second, parentThreadId: first.id, updatedAt: NOW + 1 };
  await sidebar(first.id, [first, child]);
  expect(screen.queryByRole("button", { name: "Settle conversation" })).not.toBeNull();
  expect(screen.queryByText(/Settled/)).toBeNull();
});
