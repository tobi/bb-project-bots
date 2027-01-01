// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";

const app = await loadPluginApp(() => import("../app"));

// Some Node versions define an incomplete global localStorage that hides jsdom's.
beforeEach(() => {
  const values = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

const bot = {
  id: "bot_1", kind: "coordinator", name: "Chief", role: "Coordinator",
  avatar: { color: "#6d5efc", shape: "round", expression: "curious", motion: "still" },
  soul: "", memory: "", filePath: "/bots/bot_1/bot.md", materialized: true, createdAt: 1, updatedAt: 1,
};
const state = {
  coordinators: [bot], projectBots: [], threadBots: [], hosts: [], personalProjectId: "proj_personal",
  threadBindings: [], lastViewed: [], lastUsedAt: [], pinnedBotIds: [], settledBotIds: [], settledThreads: [],
  threadOrder: [], settings: {}, dreamConfig: {}, dreamStates: [], automatedSummary: [], rootDir: "/bots",
};

function nativeSidebar(attribute = "data-sidebar-body", list = "<a>native row</a>") {
  const body = document.createElement("div");
  body.setAttribute(attribute, attribute === "data-testid" ? "app-sidebar-body" : "");
  body.innerHTML = `<div data-sidebar="content">${list}</div>`;
  document.body.append(body);
  return body;
}
const mount = (enabled = true) =>
  renderSlot(app.appOverlays[0]!, {}, {
    settings: { showBesideThreadList: enabled },
    sidebarThreads: { projects: [], threads: [] },
    rpc: { sidebar_state: () => state },
  });
const block = (root: ParentNode = document) => root.querySelector<HTMLElement>("[data-project-bots-beside]");
const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 50)));

it("is off by default, and the plugin stays available as a thread list", async () => {
  nativeSidebar();
  mount(false);
  await settle();
  expect(block()).toBeNull();
  expect(app.threadLists.map((list) => list.id)).toEqual(["project-bots"]);
});

// BB 0.52 marks the column with the test id only.
it.each(["data-sidebar-body", "data-testid"])("sits above the untouched thread list (%s)", async (attribute) => {
  const body = nativeSidebar(attribute);
  const list = body.querySelector('[data-sidebar="content"]')!;
  const before = list.outerHTML;
  const slot = mount();
  await waitFor(() => expect(block(body)?.textContent).toContain("Chief"));
  expect(block(body)!.nextElementSibling).toBe(list);
  expect(block(body)!.textContent).not.toContain("Chats");
  expect(list.outerHTML).toBe(before);
  slot.unmount();
  expect(block()).toBeNull();
  expect(list.outerHTML).toBe(before);
});

it("folds, and remembers it", async () => {
  nativeSidebar();
  const slot = mount();
  await waitFor(() => expect(block()).not.toBeNull());
  const toggle = () => within(block()!).getByRole("button", { name: /^Project Bots/ });
  fireEvent.click(toggle());
  expect(toggle().getAttribute("aria-expanded")).toBe("false");
  expect(within(block()!).queryByRole("separator")).toBeNull();
  slot.unmount();
  mount();
  await waitFor(() => expect(toggle().getAttribute("aria-expanded")).toBe("false"));
});

it("resizes with the keyboard", async () => {
  nativeSidebar();
  mount();
  await waitFor(() => expect(block()).not.toBeNull());
  const handle = within(block()!).getByRole("separator");
  const before = Number(handle.getAttribute("aria-valuenow"));
  fireEvent.keyDown(handle, { key: "ArrowUp" });
  expect(Number(handle.getAttribute("aria-valuenow"))).toBe(before - 16);
});

it("is not shown twice when Project Bots is the selected thread list", async () => {
  nativeSidebar("data-sidebar-body", "<div data-project-bots-list></div>");
  mount();
  await settle();
  expect(block()).toBeNull();
});

it("follows a remounted sidebar", async () => {
  mount();
  const first = nativeSidebar();
  await waitFor(() => expect(block(first)).not.toBeNull());
  await act(async () => first.remove());
  const second = nativeSidebar();
  await waitFor(() => expect(block(second)).not.toBeNull());
});
