// Renders plugin surfaces with synthetic fixtures through the SDK's test
// runtime, so README screenshots never show private data.
import { createElement as h, Fragment, type ComponentType } from "react";
import { marked } from "marked";
import { icons } from "lucide-react";
import { installTestPluginRuntime, loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { rpcContract } from "../../contract";
import { AutomatedThreadsDialog } from "../../components/automated-threads-dialog";
import { BotEditorDialog } from "../../components/bot-editor-dialog";
import { BUILT_IN_AUTOMATED_THREADS } from "../../lib/automated-threads";
import {
  NOW,
  coordinators,
  inboxMessages,
  projectBots,
  projects,
  proseMessage,
  resolvedToday,
  threadBots,
  threads,
} from "./fixtures";

const scene = new URLSearchParams(location.search).get("scene") ?? "sidebar";
document.documentElement.classList.add(new URLSearchParams(location.search).get("theme") ?? "dark");
document.body.setAttribute("data-bb-plugin-root", "");
document.body.setAttribute("data-bb-plugin", "bb-project-bots");
Date.now = () => NOW + (performance.now() | 0);

// Swap the test runtime's placeholder Markdown/Icon/glyph for real renderings.
function Markdown({ content, className }: { content: string; className?: string }) {
  return h("div", {
    className: `bb-md ${className ?? ""}`,
    dangerouslySetInnerHTML: { __html: marked.parse(content, { async: false }) as string },
  });
}
function Icon({ name, fallback, ...props }: { name: string; fallback?: string; className?: string }) {
  const Cmp = (icons as Record<string, ComponentType<any>>)[name] ?? (fallback ? (icons as any)[fallback] : null);
  return Cmp ? h(Cmp, { ...props, "aria-hidden": true }) : null;
}
function Glyph({ indicator }: { indicator: string }) {
  return h("span", { className: "inline-block size-2 rounded-full bg-amber-400", title: indicator });
}
function MockProviderModelPicker({ value }: { value: { providerId: string; model: string; reasoningLevel?: string } }) {
  return h(
    "button",
    {
      type: "button",
      className:
        "inline-flex h-8 items-center gap-2 rounded-md border border-input bg-background px-2.5 text-xs font-medium text-foreground shadow-xs",
    },
    [
      h("span", { key: "p", className: "text-muted-foreground" }, value.providerId || "Provider"),
      h("span", { key: "s", className: "text-muted-foreground/50" }, "·"),
      h("span", { key: "m" }, value.model || "Default model"),
      value.reasoningLevel ? h("span", { key: "r", className: "rounded bg-muted px-1 font-mono text-[10px] text-muted-foreground" }, value.reasoningLevel) : null,
    ],
  );
}
// loadPluginApp/renderSlot reinstall the runtime, so patch on every install.
let runtimeValue: any;
Object.defineProperty(globalThis, "__bbPluginRuntime", {
  configurable: true,
  get: () => runtimeValue,
  set(next) {
    runtimeValue = next?.pluginSdkApp
      ? {
          ...next,
          pluginSdkApp: {
            ...next.pluginSdkApp,
            Markdown,
            experimental_Icon: Icon,
            experimental_ThreadStatusGlyph: Glyph,
            experimental_ProviderModelPicker: MockProviderModelPicker,
          },
        }
      : next;
  },
});
installTestPluginRuntime();

const settings = {
  autoSettle: true, autoSettleAfterHours: 72,
  autoArchiveSettled: false, autoArchiveSettledAfterDays: 7,
  autoDeleteArchived: false, autoDeleteArchivedAfterDays: 30,
  autoSettleBots: false, autoSettleBotsAfterHours: 168,
  autoDeleteProjects: false, autoDeleteProjectsAfterDays: 30,
};

const allMessages = [...inboxMessages, ...resolvedToday, proseMessage];
const rpc: Record<string, (input: any) => unknown> = {
  sidebar_state: () => ({
    coordinators,
    projectBots,
    threadBots,
    hosts: [{ id: "host_studio", name: "studio", connected: true }],
    personalProjectId: "prj_personal",
    threadBindings: [
      { threadId: "thr_cos_dream", botId: "dreambot_chief" },
      { threadId: "thr_cos_week", botId: "bot_chief" },
      { threadId: "thr_cos_sync", botId: "bot_chief" },
      { threadId: "thr_store_reviewer", botId: "thrbot_reviewer" },
      { threadId: "thr_store_lander", botId: "thrbot_lander" },
    ],
    lastViewed: [],
    lastUsedAt: [],
    pinnedBotIds: ["bot_chief"],
    settledBotIds: [],
    settledThreads: [],
    threadOrder: [{ botId: "projbot_store1", threadIds: ["thr_store_reviewer", "thr_store_lander"] }],
    settings,
    dreamConfig: { enabled: false, providerId: "claude-code", model: "sonnet", intervalMinutes: 60 },
    dreamStates: [],
    automatedSummary: [],
    rootDir: "/demo/.bb/project-bots",
  }),
  conversation_viewed: () => ({ botId: "projbot_store1", materializedNow: false }),
  inbox_list: () => ({ open: inboxMessages, resolvedToday }),
  thread_messages: ({ threadId }) => ({ messages: allMessages.filter((m) => m.threadId === threadId) }),
  get_message: ({ messageId }) => ({ message: allMessages.find((m) => m.id === messageId) ?? null }),
  open_counts_by_thread: () => ({}),
  answer_message: () => ({ ok: true }),
  dismiss_message: () => ({ ok: true }),
  thread_bot_info: () => ({ bot: projectBots[0], tools: [], instructions: "" }),
};

const app = await loadPluginApp(() => import("../../app"));
const common = {
  rpc: rpc as any,
  experimental_rpcContract: rpcContract,
  pluginId: "bb-project-bots",
  sidebarThreads: { status: "ready" as const, threads, projects, sections: [], experimental_archived: null },
  sidebarNavigation: { items: [] },
};

function frame(width: number, child: ReturnType<typeof h>) {
  return h("div", { id: "shot", style: { width }, className: "bg-background text-foreground" }, child);
}

if (scene === "sidebar") {
  const list = app.threadLists[0]!;
  const Sidebar = list.component as ComponentType<any>;
  renderSlot(
    { component: () => frame(320, h("div", { className: "h-[600px] overflow-hidden border-r border-border" }, h(Sidebar, { activeThreadId: "thr_store_checkout", onNavigate() {} }))) },
    {},
    common,
  );
} else if (scene === "inbox") {
  const panel = app.navPanels.find((p) => p.id === "inbox")!;
  const Inbox = panel.component as ComponentType<any>;
  localStorage.clear();
  renderSlot(
    { component: () => frame(900, h("div", { className: "h-[560px] overflow-hidden" }, h(Inbox, { subPath: "" }))) },
    {},
    common,
  );
} else if (scene === "inline") {
  const Directive = app.messageDirectives.find((d) => d.id === "inbox-message")!.component as ComponentType<any>;
  const Bubble = ({ children }: { children: unknown }) =>
    h("div", { className: "ml-auto max-w-[80%] rounded-2xl bg-muted px-4 py-2 text-sm" }, children as any);
  renderSlot(
    {
      component: () =>
        frame(
          760,
          h("div", { className: "flex flex-col gap-4 p-6" }, [
            h(Bubble, { key: "u" }, "Product pages are slow under load. Can we cache them at the CDN?"),
            h(Fragment, { key: "a" }, [
              h("div", { key: "p", className: "text-sm leading-relaxed" }, h(Directive, { attributes: { id: "10" } })),
              h(Directive, { key: "d", attributes: { id: "1" } }),
            ]),
          ]),
        ),
    },
    {},
    common,
  );
} else if (scene === "special") {
  renderSlot(
    {
      component: () =>
        frame(
          720,
          h("div", { className: "h-[760px]" },
            h(BotEditorDialog, {
              target: { mode: "edit", bot: threadBots[1]! },
              coordinators,
              onClose() {},
              async onCreateCoordinator() {},
              async onCreateThreadBot() {},
              async onUpdateBot() {},
              async onDeleteBot() {},
              async onUploadAvatarImage() { return ""; },
            })),
        ),
    },
    {},
    common,
  );
} else if (scene === "automated-threads") {
  const sampleItems = BUILT_IN_AUTOMATED_THREADS.map((def) => {
    if (def.id === "dream") {
      return {
        definition: { ...def, enabled: true, autoCreate: false, heartbeat: true, providerId: "claude-code", model: "claude-sonnet-4-5" },
        runtime: {
          threadId: "thr_cos_dream",
          lastSuccessAt: NOW - 20 * 3600_000,
          lastAttemptAt: NOW - 20 * 3600_000,
          lastWindowKey: "nightly:2026-12-19@02:00",
          lastSummary: "Processed 2 conversations (5 user turns).",
          lastError: null,
          consecutiveFailures: 0,
          backoffUntil: null,
          inFlight: null,
        },
        evaluation: {
          definitionId: "dream",
          state: "skipped" as const,
          nextRunAt: NOW + 10 * 3600_000,
          skipReason: "Needs 3 new meaningful user turns since last success (currently 2).",
          autoCreateDue: false,
          heartbeatDue: false,
          meaningfulUserTurns: 2,
          requiredUserTurns: 3,
          windowKey: "nightly:2026-12-20@02:00",
        },
      };
    }
    return {
      definition: def,
      runtime: {
        threadId: def.id === "reviewer" ? "thr_store_reviewer" : null,
        lastSuccessAt: null,
        lastAttemptAt: null,
        lastWindowKey: null,
        lastSummary: null,
        lastError: null,
        consecutiveFailures: 0,
        backoffUntil: null,
        inFlight: null,
      },
      evaluation: {
        definitionId: def.id,
        state: "disabled" as const,
        nextRunAt: null,
        skipReason: "Disabled",
        autoCreateDue: false,
        heartbeatDue: false,
        meaningfulUserTurns: 0,
        requiredUserTurns: 3,
        windowKey: null,
      },
    };
  });
  sampleItems.push({
    definition: {
      id: "custom_deps",
      isCustom: true,
      name: "Weekly Deps Audit",
      role: "Dependency Auditor",
      icon: "wrench",
      color: "#06b6d4",
      enabled: true,
      autoCreate: true,
      heartbeat: true,
      hidden: true,
      providerId: "claude-code",
      model: "claude-sonnet-4-5",
      schedule: { mode: "cron", localTime: "02:00", intervalMinutes: 1440, cron: "0 3 * * 1" },
      activity: { minMeaningfulUserTurns: 3, excludeAutomation: true },
      soul: "Check outdated dependencies and advisories.",
      export: "",
      heartbeatPrompt: "Run npm outdated and summarize security advisories.",
    },
    runtime: {
      threadId: null,
      lastSuccessAt: null,
      lastAttemptAt: null,
      lastWindowKey: null,
      lastSummary: null,
      lastError: null,
      consecutiveFailures: 0,
      backoffUntil: null,
      inFlight: null,
    },
    evaluation: {
      definitionId: "custom_deps",
      state: "scheduled" as const,
      nextRunAt: NOW + 48 * 3600_000,
      skipReason: "Waiting for next cron match (0 3 * * 1).",
      autoCreateDue: true,
      heartbeatDue: false,
      meaningfulUserTurns: 4,
      requiredUserTurns: 3,
      windowKey: null,
    },
  });
  renderSlot(
    {
      component: () =>
        frame(
          860,
          h("div", { className: "h-[820px]" },
            h(AutomatedThreadsDialog, {
              projects: [
                { projectId: "prj_store", name: "storefront" },
                { projectId: "prj_api", name: "payments-api" },
              ],
              initialProjectId: "prj_store",
              loadProjectView: async () => ({
                projectId: "prj_store",
                projectName: "storefront",
                botId: "projbot_store1",
                timezone: "America/Toronto",
                defaults: { providerId: "claude-code", model: "claude-sonnet-4-5" },
                items: sampleItems,
              }),
              onSaveDefinition: async (_pid, def) => {
                const found = sampleItems.find((i) => i.definition.id === def.id) ?? sampleItems[0]!;
                return { ...found, definition: def };
              },
              onDeleteDefinition: async () => {},
              onRunNow: async () => ({ status: "completed", threadId: "thr_cos_dream", summary: "Ran check-in." }),
              onOpenThread: () => {},
              onClose: () => {},
            })),
        ),
    },
    {},
    common,
  );
}
document.body.setAttribute("data-ready", "1");
