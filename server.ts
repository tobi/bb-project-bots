import { randomUUID } from "node:crypto";
import type { BbPluginApi, PluginAgentConfigurationContext } from "@get-bb/plugin-sdk";
import {
  inspectBotToolSchema,
  listBotsToolSchema,
  memoryToolSchema,
  messageToolSchema,
  rpcContract,
} from "./contract";
import { buildBotInstructions, MEMORY_TOOL_GUIDANCE } from "./lib/bot-instructions";
import { createBotStore, type BotRecord, type ProjectSummary } from "./lib/bot-store";
import {
  DREAM_MARKER,
  inspectProjectAutomatedThreads,
  runAutomatedThreadAction,
  runDreamForBot,
  runDreamSweep,
} from "./lib/dream-runner";
import { createInboxService } from "./lib/inbox-server";
import { runLifecycleSweep } from "./lib/lifecycle-sweep";
import {
  findBotTarget,
  getPersonalProjectId,
  inspectBot,
  listAllBots,
  listStandardProjects,
  resolveBoundBotOwner,
  resolveThreadBot,
  sendBotMessage,
  START_MARKER,
} from "./lib/messaging";

export { rpcContract, avatarSchema } from "./contract";
export type { BotAvatar, BotRecordDto, DreamConfigDto, DreamStateSummaryDto, PluginSettingsDto, ProviderModelsDto } from "./contract";

const CHANGED = "project-bots-changed";

const CLI_USAGE = `bb project-bots list [--json]
bb project-bots inspect <bot-id-or-name> [--json]
bb project-bots message <bot-id-or-name> <message> [--thread <thread-id>] [--new-thread] [--json]
bb project-bots dream <bot-id-or-name> [--force] [--json]`;

export function createProjectBotsServer(options?: { rootDir?: string }) {
  return async function plugin(bb: BbPluginApi) {
    const store = createBotStore(options?.rootDir);
    const publish = () => bb.realtime.publish(CHANGED, { updatedAt: Date.now() });
    const inbox = createInboxService(bb, store, publish);

    const settingsHandle = bb.settings.define({
      keepSidebarOrder: {
        type: "boolean",
        label: "Keep sidebar order fixed",
        description:
          "Keep bots and conversations in place instead of sorting them by recent activity. Pinned conversations stay at the top of their bot, and bots can be dragged or moved up and down from their context menu. Off by default.",
        default: false,
      },
      autoSettle: {
        type: "boolean",
        label: "Auto-settle idle threads",
        description: "Fold idle threads behind a Settled toggle after the idle threshold (always keeps the most recent thread per bot).",
        default: true,
      },
      autoSettleAfterHours: {
        type: "number",
        label: "Auto-settle threads after (hours idle)",
        description: "Hours of inactivity before a thread settles (1–2160). Default 72 (3 days).",
        default: 72,
      },
      autoArchiveSettled: {
        type: "boolean",
        label: "Auto-archive settled threads",
        description: "Automatically archive threads that have remained settled past the threshold below. Off by default.",
        default: false,
      },
      autoArchiveSettledAfterDays: {
        type: "number",
        label: "Auto-archive settled threads after (days)",
        description: "Days a thread stays settled before being archived (0–365; 0 = immediately). Default 7.",
        default: 7,
      },
      autoDeleteArchived: {
        type: "boolean",
        label: "Auto-delete archived threads",
        description: "Automatically delete archived threads older than the threshold below. Off by default.",
        default: false,
      },
      autoDeleteArchivedAfterDays: {
        type: "number",
        label: "Auto-delete archived threads after (days)",
        description: "Days after archiving before a thread is permanently deleted (1–365). Default 30.",
        default: 30,
      },
      autoSettleBots: {
        type: "boolean",
        label: "Auto-settle idle project bots",
        description: "Fold idle project bots behind a Settled toggle after the idle threshold below. Off by default.",
        default: false,
      },
      autoSettleBotsAfterHours: {
        type: "number",
        label: "Auto-settle project bots after (hours idle)",
        description: "Hours of inactivity before a project bot settles (1–8760). Default 168 (7 days).",
        default: 168,
      },
      autoDeleteProjects: {
        type: "boolean",
        label: "Auto-delete idle projects with no active threads",
        description: "Automatically remove BB projects with no active threads past the threshold below. Bot markdown files stay on disk and auto-reuse if the path returns. Off by default.",
        default: false,
      },
      autoDeleteProjectsAfterDays: {
        type: "number",
        label: "Auto-delete empty projects after (days)",
        description: "Days with no active threads before an idle project is deleted (1–365). Default 30.",
        default: 30,
      },
    });

    // The sidebar reads settings through sidebar_state, so tell it to refetch.
    settingsHandle.onChange(() => publish());

    async function readPluginSettings() {
      const raw = await settingsHandle.get().catch(() => ({} as Record<string, unknown>));
      const clamp = (value: unknown, fallback: number, min: number, max: number) =>
        Math.max(min, Math.min(max, Math.round(typeof value === "number" && Number.isFinite(value) ? value : fallback)));
      return {
        keepSidebarOrder: typeof raw.keepSidebarOrder === "boolean" ? raw.keepSidebarOrder : false,
        autoSettle: typeof raw.autoSettle === "boolean" ? raw.autoSettle : true,
        autoSettleAfterHours: clamp(raw.autoSettleAfterHours, 72, 1, 2160),
        autoArchiveSettled: typeof raw.autoArchiveSettled === "boolean" ? raw.autoArchiveSettled : false,
        autoArchiveSettledAfterDays: clamp(raw.autoArchiveSettledAfterDays, 7, 0, 365),
        autoDeleteArchived: typeof raw.autoDeleteArchived === "boolean" ? raw.autoDeleteArchived : false,
        autoDeleteArchivedAfterDays: clamp(raw.autoDeleteArchivedAfterDays, 30, 1, 365),
        autoSettleBots: typeof raw.autoSettleBots === "boolean" ? raw.autoSettleBots : false,
        autoSettleBotsAfterHours: clamp(raw.autoSettleBotsAfterHours, 168, 1, 8760),
        autoDeleteProjects: typeof raw.autoDeleteProjects === "boolean" ? raw.autoDeleteProjects : false,
        autoDeleteProjectsAfterDays: clamp(raw.autoDeleteProjectsAfterDays, 30, 1, 365),
      };
    }

    // Cache standard projects (including sources/paths) so synchronous agents.configure
    // always hashes the real filesystem path rather than falling back to project.id.
    const projectCache = new Map<string, ProjectSummary>();
    async function refreshProjectCache(): Promise<ProjectSummary[]> {
      const projects = await listStandardProjects(bb);
      projectCache.clear();
      for (const p of projects) projectCache.set(p.id, p);
      return projects;
    }
    await refreshProjectCache().catch(() => {});

    const locks = new Map<string, Promise<unknown>>();
    function serial<T>(key: string, fn: () => Promise<T>): Promise<T> {
      const run = (locks.get(key) ?? Promise.resolve()).catch(() => {}).then(fn);
      locks.set(key, run);
      void run.finally(() => {
        if (locks.get(key) === run) locks.delete(key);
      }).catch(() => {});
      return run;
    }

    function boundBotOwnerSync(thread: { id: string; parentThreadId?: string | null; sourceThreadId?: string | null }): string | null {
      const directThreadBot = store.findThreadBotByThreadId(thread.id, false);
      if (directThreadBot) return directThreadBot.id;
      const direct = store.threadBinding(thread.id);
      if (direct) return direct;
      if (thread.parentThreadId) {
        const fromParentThreadBot = store.findThreadBotByThreadId(thread.parentThreadId, false);
        if (fromParentThreadBot) return fromParentThreadBot.id;
        const fromParent = store.threadBinding(thread.parentThreadId);
        if (fromParent) return fromParent;
      }
      if (thread.sourceThreadId) {
        const fromSourceThreadBot = store.findThreadBotByThreadId(thread.sourceThreadId, false);
        if (fromSourceThreadBot) return fromSourceThreadBot.id;
        const fromSource = store.threadBinding(thread.sourceThreadId);
        if (fromSource) return fromSource;
      }
      return null;
    }

    function cachedProjectBotById(botId: string): BotRecord | null {
      for (const project of projectCache.values()) {
        const bot = store.readProjectBot(project);
        if (bot.id === botId) return bot;
      }
      return null;
    }

    function configForBot(bot: BotRecord) {
      let peerBots: BotRecord[] = [];
      let childProjects: BotRecord[] = [];
      let parentBot: BotRecord | null = null;

      if (bot.kind === "project") {
        peerBots = store.listThreadBotsForParent(bot.id, { includeArchived: false, includeDream: false });
        if (bot.parentId) {
          parentBot = store.readCoordinatorBot(bot.parentId);
          if (parentBot?.export?.trim()) peerBots = [parentBot, ...peerBots];
        }
      } else if (bot.kind === "thread" && bot.parentId) {
        parentBot = store.readCoordinatorBot(bot.parentId) ?? cachedProjectBotById(bot.parentId);
        const siblings = store.listThreadBotsForParent(bot.parentId, { includeArchived: false, includeDream: false });
        peerBots = [...(parentBot ? [parentBot] : []), ...siblings];
      } else if (bot.kind === "coordinator") {
        childProjects = [...projectCache.values()]
          .map((p) => store.readProjectBot(p))
          .filter((b) => b.parentId === bot.id);
      }

      return {
        tools: ["update_memory_state", "list_bots", "inspect_bot", "message"],
        skills: ["project-bots", "inbox"],
        instructions: buildBotInstructions(bot, { peerBots, childProjects, parentBot }),
      };
    }

    function toProjectSummary(project: PluginAgentConfigurationContext["project"]): ProjectSummary {
      const cached = projectCache.get(project.id);
      const sources =
        "sources" in project && Array.isArray(project.sources) && project.sources.length > 0
          ? (project.sources as ProjectSummary["sources"])
          : cached?.sources;
      return {
        id: project.id,
        kind: project.kind,
        name: project.name,
        sources,
      };
    }

    // Configure every thread's agent context automatically:
    // - Dream bot threads get ONLY update_memory_state scoped to the active dream session target
    // - Thread bots get their own SOUL, memory, childThreads guidance, and sibling exports
    // - Coordinator bots get coordinator instructions, child project list, and memory
    // - Standard project threads get their project bot's SOUL, memory, and thread-bot exports
    bb.agents.configure((ctx) => {
      const dreamSession = store.getDreamSession(ctx.thread.id);
      const directThreadBot = store.findThreadBotByThreadId(ctx.thread.id, false);
      if (dreamSession || directThreadBot?.systemRole === "dream") {
        return {
          tools: ["update_memory_state"],
          skills: [],
          instructions:
            "You are the Dream bot consolidating a bot's markdown memory file. Only use `update_memory_state` to update the target bot's memory file. Never edit exports, SOUL, project code, or another bot's memory.",
        };
      }
      const boundId = boundBotOwnerSync(ctx.thread);
      if (boundId) {
        const threadBot = store.readThreadBot(boundId);
        if (threadBot && !threadBot.archived) {
          if (threadBot.systemRole === "dream") {
            return {
              tools: ["update_memory_state"],
              skills: [],
              instructions:
                "You are the Dream bot consolidating a bot's markdown memory file. Only use `update_memory_state` to update the target bot's memory file. Never edit exports, SOUL, project code, or another bot's memory.",
            };
          }
          return configForBot(threadBot);
        }
        const coordinator = store.readCoordinatorBot(boundId);
        if (coordinator) return configForBot(coordinator);
      }
      if (ctx.project.kind === "standard") {
        const { bot, created } = store.ensureProjectBot(toProjectSummary(ctx.project));
        if (created) publish();
        return configForBot(bot);
      }
      return { tools: ["message"], skills: ["inbox"] };
    });

    bb.agents.contributeInstructions(({ threadId }) =>
      inbox.openQuestionsInstruction(threadId),
    );

    // Unified message({ text, to?, query? }) tool for all user and cross-bot communication
    bb.agents.registerTool({
      name: "message",
      description:
        'Primary communication tool. Sends `text` to the user (default to="user"), to another bot (by botId, projectId, or exact bot name/role), to a thread (thr_...), or to "parent". For to="user", copy the returned `previewDirective` onto its own line in your response (not in a code fence, without repeating `text`) so BB renders it in chat. Add `query` when you need important clarifications or decisions answered — that also queues an interactive answer card in the Inbox.',
      instructions:
        'Prefer `message({ text, to?, query? })` for all communication. With default `to: "user"`, always copy the returned `previewDirective` (`::inbox-message{id="..."}`) into your response exactly once as a standalone line (not in backticks or a code fence) and do not repeat `text` — BB renders it as chat prose (skipping the Inbox when `query` is omitted) or as an interactive decision card + Inbox item when `query` is provided. Use `to: "<botId | projectId | botName | threadId | parent>"` (without `query`) for cross-bot or cross-thread communication.',
      presentation: {
        label: {
          pending: "Sending message",
          completed: "Sent message",
        },
        icon: { glyph: "Inbox" },
      },
      parameters: messageToolSchema,
      execute: (input, ctx) => inbox.executeMessageTool(input, ctx),
    });

    // 1. update_memory_state: manages the bot's markdown file directly
    bb.agents.registerTool({
      name: "update_memory_state",
      description:
        "Read or update this bot's persistent markdown memory file or associated GitHub Project metadata. Supports actions: read, add, append, fact, lesson, preference, forget, replace, set_github_project.",
      instructions: MEMORY_TOOL_GUIDANCE,
      parameters: memoryToolSchema,
      execute: async (input, ctx) => {
        const dreamSession = store.getDreamSession(ctx.threadId);
        let target: Awaited<ReturnType<typeof resolveThreadBot>> = null;
        if (dreamSession) {
          if (dreamSession.kind === "coordinator") {
            const bot = store.readCoordinatorBot(dreamSession.botId);
            if (bot) target = { kind: "coordinator", bot };
          } else if (dreamSession.kind === "thread") {
            const bot = store.readThreadBot(dreamSession.botId);
            if (bot) target = { kind: "thread", bot };
          } else if (dreamSession.projectId) {
            const projects = await refreshProjectCache();
            const project = projects.find((p) => p.id === dreamSession.projectId);
            if (project) target = { kind: "project", project, bot: store.ensureProjectBot(project).bot };
          }
        } else {
          target = await resolveThreadBot(bb, store, ctx.threadId, true);
        }
        if (!target) throw new Error("This conversation does not belong to a bot.");
        if (target.bot.systemRole === "dream") {
          throw new Error(
            "Refusing to write memory to a Dream bot file: no active Dream target session is registered for this thread.",
          );
        }
        return serial(target.bot.id, async () => {
          if (input.action === "set_github_project") {
            const nextGithubProject = input.text?.trim() || null;
            if (nextGithubProject && nextGithubProject.length > 300) {
              throw new Error("GitHub Project metadata must be at most 300 characters.");
            }
            const updated =
              target.kind === "project"
                ? store.updateProjectBot(target.project, { githubProject: nextGithubProject })
                : target.kind === "thread"
                  ? store.updateThreadBot(target.bot.id, { githubProject: nextGithubProject })
                  : store.updateCoordinatorBot(target.bot.id, { githubProject: nextGithubProject });
            publish();
            return JSON.stringify({
              botId: updated.id,
              kind: updated.kind,
              filePath: updated.filePath,
              githubProject: updated.githubProject ?? null,
              changed: true,
              summary: nextGithubProject
                ? `Set GitHub Project to ${nextGithubProject}.`
                : "Cleared GitHub Project.",
            });
          }
          const op = {
            action: input.action,
            text: input.text ?? undefined,
            section: input.section ?? undefined,
            confidence: input.confidence ?? undefined,
          };
          const result = store.updateBotMemory(
            target.kind === "project"
              ? { kind: "project", project: target.project }
              : target.kind === "thread"
                ? { kind: "thread", botId: target.bot.id }
                : { kind: "coordinator", botId: target.bot.id },
            op,
          );
          if (result.changed) publish();
          return JSON.stringify({
            botId: result.bot.id,
            kind: result.bot.kind,
            filePath: result.bot.filePath,
            changed: result.changed,
            summary: result.summary,
            memory: result.bot.memory,
          });
        });
      },
    });

    // 2. list_bots: discover coordinator bots, project bots, and thread bots
    bb.agents.registerTool({
      name: "list_bots",
      description:
        "List available bots (coordinator bots, project bots, and thread bots) with their IDs, names, roles, parent IDs, project paths, and activity status.",
      parameters: listBotsToolSchema,
      execute: async (input) => {
        const bots = await listAllBots(bb, store);
        const rawFilter = input.kind ?? "all";
        const filter = rawFilter === "unaffiliated" ? "coordinator" : rawFilter;
        const filtered = filter === "all" ? bots : bots.filter((b) => b.kind === filter);
        return JSON.stringify({ bots: filtered, total: filtered.length });
      },
    });

    // 2b. inspect_bot: check a bot's recent turns AND all queued follow-ups before re-steering
    bb.agents.registerTool({
      name: "inspect_bot",
      description:
        "Inspect another bot's active/recent threads, recent conversation turns, AND all queued follow-up messages so you have full context and avoid redundant re-steering.",
      parameters: inspectBotToolSchema,
      execute: async (input) => {
        const result = await inspectBot(bb, store, input.target, input.threadLimit ?? 5);
        return JSON.stringify(result);
      },
    });

    // Bind new coordinator/thread bot threads & dream sessions on first dispatch, and auto-generate project bot files
    bb.experimental_hooks.on("message.dispatch", async (ctx) => {
      store.setThreadSettled(ctx.thread.id, false);
      for (const block of ctx.input.blocks) {
        if (block.type !== "text" || block.visibility !== "agent-only") continue;
        const dreamToken = block.text.match(DREAM_MARKER)?.[1];
        if (dreamToken) {
          const dreamTarget = store.consumeDreamStart(dreamToken);
          if (dreamTarget) {
            store.registerDreamSession(ctx.thread.id, dreamTarget);
            return { action: "proceed" };
          }
        }
        const token = block.text.match(START_MARKER)?.[1];
        if (!token) continue;
        const staged = store.consumeStart(token);
        if (staged && staged.kind === "coordinator") {
          store.bindThread(ctx.thread.id, staged.botId);
          store.touchUsed(staged.botId);
          publish();
          return { action: "proceed" };
        }
      }

      const inherited = await resolveBoundBotOwner(bb, store, ctx.thread.id, true);
      if (inherited) {
        store.touchUsed(inherited);
        publish();
        return { action: "proceed" };
      }

      const stagedBotId = store.consumeComposeTarget(ctx.thread.projectId);
      if (stagedBotId && store.readCoordinatorBot(stagedBotId)) {
        store.bindThread(ctx.thread.id, stagedBotId);
        store.rememberViewed(stagedBotId, ctx.thread.id);
        publish();
        return { action: "proceed" };
      }

      const projects = await refreshProjectCache();
      const project = projects.find((p) => p.id === ctx.thread.projectId);
      if (project) {
        const { bot, created } = store.ensureProjectBot(project);
        store.touchUsed(bot.id);
        if (created) publish();
      }
      return { action: "proceed" };
    });

    bb.events.on("thread.created", async ({ thread }) => {
      if (thread.visibility === "hidden" || store.getDreamSession(thread.id)) return;
      const inherited = await resolveBoundBotOwner(bb, store, thread.id, true);
      if (inherited) {
        store.touchUsed(inherited);
        publish();
        return;
      }
      const stagedBotId = store.consumeComposeTarget(thread.projectId);
      if (stagedBotId && store.readCoordinatorBot(stagedBotId)) {
        store.bindThread(thread.id, stagedBotId);
        store.rememberViewed(stagedBotId, thread.id);
        publish();
        return;
      }
      const projects = await refreshProjectCache();
      const project = projects.find((p) => p.id === thread.projectId);
      if (project) {
        const { bot, created } = store.ensureProjectBot(project);
        store.touchUsed(bot.id);
        if (created) publish();
      }
    });

    bb.events.on("thread.archived", ({ thread }) => {
      if (store.setThreadBotArchivedByThreadId(thread.id, true)) {
        publish();
      }
    });

    bb.events.on("thread.unarchived", ({ thread }) => {
      if (store.setThreadBotArchivedByThreadId(thread.id, false)) {
        publish();
      }
    });

    // Automatic Dream Mode background schedule (checks every 15 minutes for root bots due to dream)
    bb.background.schedule("dream-sweep", "*/15 * * * *", async () => {
      await runDreamSweep(bb, store, publish);
    });

    // Automatic lifecycle sweep (auto-archive settled threads, auto-delete archived threads, auto-delete empty projects)
    bb.background.schedule("lifecycle-sweep", "*/15 * * * *", async () => {
      const currentSettings = await readPluginSettings();
      await runLifecycleSweep(bb, store, currentSettings, publish);
    });

    // CLI: bb project-bots list | inspect | message | dream
    bb.cli.register({
      name: "project-bots",
      summary: "List coordinator bots, project bots & thread bots and send attributed messages between them",
      commands: [
        { name: "list", summary: "List all bots", usage: "bb project-bots list [--json]" },
        {
          name: "inspect",
          summary: "Inspect a bot's recent threads, turns, and queued follow-up messages",
          usage: "bb project-bots inspect <bot-id-or-name> [--json]",
        },
        {
          name: "message",
          summary: "Send an asynchronous message to a bot",
          usage: "bb project-bots message <bot-id-or-name> <message> [--thread <id>] [--new-thread] [--json]",
        },
        {
          name: "dream",
          summary: "Run Dream Mode memory consolidation for a bot now",
          usage: "bb project-bots dream <bot-id-or-name> [--force] [--json]",
        },
      ],
      async run(argv, ctx) {
        try {
          const [sub, ...rest] = argv;
          if (!sub || sub === "help" || sub === "--help") {
            return { exitCode: 0, stdout: CLI_USAGE };
          }
          const json = rest.includes("--json");
          if (sub === "list") {
            const bots = await listAllBots(bb, store);
            if (json) return { exitCode: 0, stdout: JSON.stringify({ bots, total: bots.length }) };
            const lines = [
              "BOT ID\tKIND\tNAME\tROLE\tSTATUS\tDEFAULT THREAD\tPROJECT PATH",
              ...bots.map((b) =>
                [b.id, b.kind, b.name, b.role || "—", b.status, b.defaultThreadId ?? "—", b.projectPath ?? "—"].join("\t"),
              ),
            ];
            return { exitCode: 0, stdout: lines.join("\n") };
          }
          if (sub === "inspect") {
            const selector = rest.find((arg) => !arg.startsWith("--"));
            if (!selector) return { exitCode: 1, stderr: `Usage:\n${CLI_USAGE}` };
            const info = await inspectBot(bb, store, selector);
            if (json) return { exitCode: 0, stdout: JSON.stringify(info) };
            const lines = [
              `${info.name} (${info.id}, ${info.kind}) — status: ${info.status}, queued follow-ups: ${info.totalQueuedFollowUps}`,
              ...info.threads.flatMap((t) => [
                `  Thread ${t.threadId} [${t.status}] ${t.title} (${t.queuedFollowUps.length} queued)`,
                ...t.queuedFollowUps.map((q) => `    [queued:${q.state}] (${q.initiator}) ${q.text.replace(/\s+/g, " ").slice(0, 160)}`),
              ]),
            ];
            return { exitCode: 0, stdout: lines.join("\n") };
          }
          if (sub === "message") {
            let threadId: string | undefined;
            let newThread = false;
            const positional: string[] = [];
            for (let i = 0; i < rest.length; i++) {
              const arg = rest[i]!;
              if (arg === "--json") continue;
              if (arg === "--new-thread") {
                newThread = true;
                continue;
              }
              if (arg === "--thread") {
                threadId = rest[++i];
                continue;
              }
              positional.push(arg);
            }
            const [target, message] = positional;
            if (!target || !message) {
              return { exitCode: 1, stderr: `Usage:\n${CLI_USAGE}` };
            }
            const result = await sendBotMessage(
              bb,
              store,
              { senderThreadId: ctx.threadId ?? undefined, target, message, threadId, newThread },
              publish,
            );
            return {
              exitCode: 0,
              stdout: json
                ? JSON.stringify(result)
                : `Delivered to ${result.botName} (${result.botId}) in thread ${result.threadId}${result.spawned ? " (new thread)" : ""}.`,
            };
          }
          if (sub === "dream") {
            const selector = rest.find((arg) => !arg.startsWith("--"));
            if (!selector) return { exitCode: 1, stderr: `Usage:\n${CLI_USAGE}` };
            const force = rest.includes("--force");
            const target = await findBotTarget(bb, store, selector);
            const result = await runDreamForBot(bb, store, target, publish, { force });
            return {
              exitCode: result.status === "error" ? 1 : 0,
              stdout: json ? JSON.stringify(result) : `${result.botName} (${result.status}): ${result.summary}`,
            };
          }
          return { exitCode: 1, stderr: `Unknown command: ${sub}\n${CLI_USAGE}` };
        } catch (error) {
          return { exitCode: 1, stderr: error instanceof Error ? error.message : String(error) };
        }
      },
    });

    // @ mentions for coordinators, project bots, and ONLY the current project's own thread bots
    bb.ui.registerMentionProvider({
      id: "project-bots",
      label: "Project Bots",
      triggers: ["@"],
      async search({ trigger, query, projectId }) {
        if (trigger !== "@") return [];
        const needle = query.trim().toLowerCase();
        const bots = await listAllBots(bb, store);
        const items: Array<{ id: string; title: string; subtitle: string; icon: string }> = [];

        if (projectId) {
          const currentProjectBot = bots.find(
            (b) => b.kind === "project" && b.projectId === projectId,
          );
          if (currentProjectBot) {
            const threadBots = store.listThreadBotsForParent(currentProjectBot.id, {
              includeArchived: false,
              includeDream: false,
            });
            for (const tb of threadBots) {
              if (
                !needle ||
                tb.name.toLowerCase().includes(needle) ||
                tb.role.toLowerCase().includes(needle) ||
                (tb.threadId && tb.threadId.toLowerCase().includes(needle))
              ) {
                items.push({
                  id: tb.id,
                  title: tb.name,
                  subtitle: `Thread bot · ${currentProjectBot.name}`,
                  icon: "Sparkles",
                });
              }
            }
          }
        }

        for (const b of bots) {
          if (b.kind === "thread") continue;
          if (
            !needle ||
            b.name.toLowerCase().includes(needle) ||
            b.role.toLowerCase().includes(needle) ||
            b.id.toLowerCase().includes(needle)
          ) {
            items.push({
              id: b.id,
              title: b.name,
              subtitle: `${b.kind === "coordinator" ? "Coordinator" : "Project Bot"} · ${b.id}`,
              icon: "Bot",
            });
          }
        }
        return items.slice(0, 30);
      },
      async resolve(itemId) {
        const threadBot = store.readThreadBot(itemId);
        if (threadBot && !threadBot.archived && threadBot.systemRole !== "dream") {
          return {
            context: [
              `Referenced project thread bot: ${threadBot.name} (id: ${threadBot.id}${threadBot.threadId ? `, threadId: ${threadBot.threadId}` : ""}).`,
              `To message ${threadBot.name} from within this project, call \`message({ to: "${threadBot.role || threadBot.name}", text: "..." })\`. Messages from other projects are rejected.`,
            ].join("\n"),
          };
        }
        const bots = await listAllBots(bb, store);
        const bot = bots.find((b) => b.id === itemId);
        if (!bot) throw new Error(`Bot ${itemId} not found.`);
        return {
          context: [
            `Referenced ${bot.kind} bot: ${bot.name} (id: ${bot.id}${bot.projectPath ? `, project: ${bot.projectPath}` : ""}).`,
            `To coordinate with or delegate to this bot, call \`message({ to: "${bot.id}", text: "..." })\`.`,
          ].join("\n"),
        };
      },
    });

    // RPC handlers for the sidebar app
    bb.rpc.register(rpcContract, {
      sidebar_state: async () => {
        const [projects, hosts, personalProjectId, settings] = await Promise.all([
          refreshProjectCache(),
          bb.sdk.hosts.list(),
          getPersonalProjectId(bb),
          readPluginSettings(),
        ]);
        const coordinators = store.listCoordinatorBots();
        const projectBots = projects.map((project) => store.readProjectBot(project));
        const threadBots = store.listThreadBots({ includeArchived: false, includeDream: true });
        return {
          coordinators,
          projectBots,
          threadBots,
          hosts: hosts.map((host) => ({ id: host.id, name: host.name, connected: host.status === "connected" })),
          personalProjectId,
          threadBindings: store.allBindings(),
          lastViewed: store.allLastViewed(),
          lastUsedAt: store.allLastUsedAt(),
          pinnedBotIds: store.pinnedBotIds(),
          botOrder: store.botOrder(),
          settledBotIds: store.settledBotIds(),
          settledThreads: store.allSettledThreads(),
          threadOrder: store.allThreadOrders(),
          settings,
          dreamConfig: store.getDreamConfig(),
          dreamStates: store.allDreamStates(),
          automatedSummary: store.listAutomatedProjectSummaries(projects.map((p) => p.id)),
          rootDir: store.rootDir,
        };
      },

      bot_pin_set: async ({ botId, pinned }) => {
        if (pinned) store.setSettled(botId, false);
        const pinnedBotIds = store.setPinned(botId, pinned);
        publish();
        return { pinnedBotIds };
      },

      bot_reorder: async ({ botIds }) => {
        const botOrder = store.reorderBots(botIds);
        publish();
        return { botOrder };
      },

      bot_settle_set: async ({ botId, settled }) => {
        const settledBotIds = store.setSettled(botId, settled);
        publish();
        return { settledBotIds };
      },

      thread_settle_set: async ({ threadId, settled }) => {
        const settledThreads = store.setThreadSettled(threadId, settled);
        publish();
        return { settledThreads };
      },

      thread_reorder: async ({ botId, threadIds }) => {
        const saved = store.setThreadOrder(botId, threadIds);
        publish();
        return { botId, threadIds: saved };
      },

      bot_set_parent: async ({ botId, parentId }) =>
        serial(botId, async () => {
          if (parentId === botId) {
            throw new Error("A bot cannot be its own parent.");
          }
          const projects = await refreshProjectCache();
          const project = projects.find((p) => store.readProjectBot(p).id === botId || p.id === botId);
          if (!project) {
            throw new Error("Only project bots can be moved under a coordinator.");
          }
          if (parentId !== null) {
            const coord = store.readCoordinatorBot(parentId);
            if (!coord) {
              throw new Error(`Parent "${parentId}" must be a coordinator bot (max tree depth is 3: coordinator -> project -> thread).`);
            }
          }
          const updated = store.updateProjectBot(project, { parentId });
          publish();
          return updated;
        }),

      bot_create_coordinator: async (input) =>
        serial("registry", async () => {
          const created = store.createCoordinatorBot(input);
          publish();
          return created;
        }),

      bot_create_thread: async (input) =>
        serial("registry", async () => {
          const projects = await refreshProjectCache();
          const matchedProject = projects.find(
            (p) => store.readProjectBot(p).id === input.parentId || p.id === input.parentId,
          );
          if (!matchedProject) {
            throw new Error("Thread bots must be created under a project bot.");
          }
          const { bot: parentBot } = store.ensureProjectBot(matchedProject);

          let threadId = input.threadId;
          if (threadId) {
            const thread = await bb.sdk.threads.get({ threadId });
            if (!thread || thread.deletedAt !== null) {
              throw new Error(`Thread "${threadId}" not found.`);
            }
            if (thread.archivedAt !== null) {
              throw new Error(`Cannot promote archived thread "${threadId}".`);
            }
            if (thread.projectId !== matchedProject.id) {
              throw new Error(`Thread "${threadId}" does not belong to project "${matchedProject.name}".`);
            }
          } else {
            const trimmedName = input.name.trim();
            const rolePart = input.soul?.trim() ? `\n\n${input.soul.trim()}` : "";
            const spawned = await bb.sdk.threads.spawn({
              projectId: matchedProject.id,
              environment: { type: "project-default" },
              title: trimmedName,
              prompt: `You have been created as the **${trimmedName}** thread bot for ${matchedProject.name}.${rolePart}\n\nAcknowledge briefly that you are ready.`,
            });
            threadId = spawned.id;
          }

          const created = store.createThreadBot({
            parentId: parentBot.id,
            threadId,
            name: input.name,
            role: input.role,
            icon: input.icon,
            avatar: input.avatar,
            soul: input.soul,
            memory: input.memory,
            childThreads: input.childThreads ?? false,
            dream: input.dream ?? "off",
            export: input.export,
            projectId: matchedProject.id,
            projectPath: parentBot.projectPath,
            githubProject: input.githubProject,
          });
          store.rememberViewed(parentBot.id, threadId);
          publish();
          return { bot: created, threadId };
        }),

      bot_update: async (input) =>
        serial(input.botId, async () => {
          if (input.kind === "coordinator") {
            const updated = store.updateCoordinatorBot(input.botId, {
              name: input.name,
              role: input.role,
              avatar: input.avatar,
              soul: input.soul,
              memory: input.memory,
              childThreads: input.childThreads,
              dream: input.dream,
              export: input.export,
              githubProject: input.githubProject,
            });
            publish();
            return updated;
          }
          if (input.kind === "thread") {
            const updated = store.updateThreadBot(input.botId, {
              name: input.name,
              role: input.role,
              avatar: input.avatar,
              soul: input.soul,
              memory: input.memory,
              childThreads: input.childThreads,
              dream: input.dream,
              export: input.export,
              icon: input.icon,
              githubProject: input.githubProject,
            });
            publish();
            return updated;
          }
          const projects = await refreshProjectCache();
          const project = projects.find(
            (p) => p.id === input.projectId || store.readProjectBot(p).id === input.botId,
          );
          if (!project) throw new Error("Project for this bot was not found.");
          if (input.parentId !== undefined && input.parentId !== null) {
            if (input.parentId === input.botId || !store.readCoordinatorBot(input.parentId)) {
              throw new Error("Parent must be a valid coordinator bot.");
            }
          }
          const updated = store.updateProjectBot(project, {
            name: input.name,
            role: input.role,
            avatar: input.avatar,
            soul: input.soul,
            memory: input.memory,
            parentId: input.parentId,
            childThreads: input.childThreads,
            dream: input.dream,
            export: input.export,
            githubProject: input.githubProject,
          });
          publish();
          return updated;
        }),

      bot_delete: async ({ botId }) =>
        serial(botId, async () => {
          const threadBot = store.readThreadBot(botId);
          if (threadBot) {
            if (threadBot.systemRole === "dream") {
              throw new Error("Dream bots are managed automatically and cannot be deleted.");
            }
            store.deleteThreadBot(botId);
            publish();
            return { ok: true as const };
          }
          store.deleteCoordinatorBot(botId);
          publish();
          return { ok: true as const };
        }),

      dream_providers: async () => {
        const providerList = await bb.sdk.providers.list().catch(() => []);
        const results = await Promise.all(
          providerList.map(async (p) => {
            const resp = await bb.sdk.providers.models({ providerId: p.id }).catch(() => null);
            return {
              id: p.id,
              name: p.displayName || p.id,
              models: (resp?.models ?? []).map((m) => ({
                id: m.model || m.id,
                displayName: m.displayName || m.model || m.id,
                isDefault: Boolean(m.isDefault),
              })),
            };
          }),
        );
        return { providers: results };
      },

      dream_config_set: async (config) => {
        const saved = store.setDreamConfig(config);
        publish();
        return saved;
      },

      dream_run_now: async ({ kind, botId, projectId, force }) => {
        if (kind === "coordinator") {
          const bot = store.readCoordinatorBot(botId);
          if (!bot) throw new Error("Coordinator bot not found.");
          return runDreamForBot(bb, store, { kind: "coordinator", bot }, publish, { force: force ?? true });
        }
        if (kind === "thread") {
          const bot = store.readThreadBot(botId);
          if (!bot) throw new Error("Thread bot not found.");
          const projects = await refreshProjectCache();
          const parentProject = projects.find((p) => store.readProjectBot(p).id === bot.parentId);
          return runDreamForBot(bb, store, { kind: "thread", bot, parentProject }, publish, { force: force ?? true });
        }
        const projects = await refreshProjectCache();
        const project = projects.find((p) => p.id === projectId || store.readProjectBot(p).id === botId);
        if (!project) throw new Error("Project for this bot was not found.");
        return runDreamForBot(
          bb,
          store,
          { kind: "project", project, bot: store.readProjectBot(project) },
          publish,
          { force: force ?? true },
        );
      },

      automated_threads_get: async ({ projectId }) => {
        const projects = await refreshProjectCache();
        const project = projects.find((p) => p.id === projectId);
        if (!project) throw new Error(`Project "${projectId}" not found.`);
        const view = await inspectProjectAutomatedThreads(bb, store, project);
        return {
          ...view,
          items: view.items.map(({ definition, runtime, evaluation }) => ({
            definition,
            runtime: {
              threadId: runtime.threadId,
              enabledAt: runtime.enabledAt,
              lastSuccessAt: runtime.lastSuccessAt,
              lastAttemptAt: runtime.lastAttemptAt,
              lastWindowKey: runtime.lastWindowKey,
              lastSummary: runtime.lastSummary,
              lastError: runtime.lastError,
              consecutiveFailures: runtime.consecutiveFailures,
              backoffUntil: runtime.backoffUntil,
              inFlight: runtime.inFlight,
            },
            evaluation,
          })),
        };
      },

      automated_threads_save: async ({ projectId, definition }) =>
        serial(`auto:${projectId}`, async () => {
          const projects = await refreshProjectCache();
          const project = projects.find((p) => p.id === projectId);
          if (!project) throw new Error(`Project "${projectId}" not found.`);
          const saved = store.saveProjectAutomatedDefinition(projectId, definition);
          const view = await inspectProjectAutomatedThreads(bb, store, project);
          const item = view.items.find((i) => i.definition.id === saved.id);
          // Immediately sync visibility/model/reasoningLevel onto any live thread (including pre-existing threads)
          const liveThreadId = item?.runtime.threadId ?? store.getAutomatedThreadState(projectId, saved.id).threadId;
          if (liveThreadId) {
            await bb.sdk.threads
              .update({
                threadId: liveThreadId,
                visibility: saved.hidden ? "hidden" : "visible",
                ...(saved.model ? { model: saved.model } : {}),
                ...(saved.reasoningLevel ? { reasoningLevel: saved.reasoningLevel } : {}),
              })
              .catch(() => {});
          }
          publish();
          if (!item) throw new Error("Failed to reload saved automated thread definition.");
          return {
            definition: item.definition,
            runtime: {
              threadId: item.runtime.threadId,
              enabledAt: item.runtime.enabledAt,
              lastSuccessAt: item.runtime.lastSuccessAt,
              lastAttemptAt: item.runtime.lastAttemptAt,
              lastWindowKey: item.runtime.lastWindowKey,
              lastSummary: item.runtime.lastSummary,
              lastError: item.runtime.lastError,
              consecutiveFailures: item.runtime.consecutiveFailures,
              backoffUntil: item.runtime.backoffUntil,
              inFlight: item.runtime.inFlight,
            },
            evaluation: item.evaluation,
          };
        }),

      automated_threads_delete: async ({ projectId, definitionId }) =>
        serial(`auto:${projectId}`, async () => {
          store.deleteProjectAutomatedDefinition(projectId, definitionId);
          publish();
          return { ok: true as const };
        }),

      automated_threads_run_now: async ({ projectId, definitionId, action, force }) => {
        const projects = await refreshProjectCache();
        const project = projects.find((p) => p.id === projectId);
        if (!project) throw new Error(`Project "${projectId}" not found.`);
        return runAutomatedThreadAction(bb, store, project, definitionId, action, publish, {
          force: force ?? true,
        });
      },

      // Auto-generates the project bot's <hash6>.md file on the first time you enter a thread of the project
      conversation_viewed: async ({ threadId }) => {
        const boundId = await resolveBoundBotOwner(bb, store, threadId, true);
        if (boundId) {
          const threadBot = store.readThreadBot(boundId);
          if (threadBot && !threadBot.archived) {
            const changed = store.rememberViewed(threadBot.id, threadId);
            if (threadBot.parentId) store.rememberViewed(threadBot.parentId, threadId);
            if (changed) publish();
            return { botId: threadBot.id, materializedNow: false };
          }
          if (store.readCoordinatorBot(boundId)) {
            if (store.rememberViewed(boundId, threadId)) publish();
            return { botId: boundId, materializedNow: false };
          }
        }
        const thread = await bb.sdk.threads.get({ threadId }).catch(() => null);
        if (!thread) return { botId: null, materializedNow: false };
        const projects = await refreshProjectCache();
        const project = projects.find((p) => p.id === thread.projectId);
        if (!project) return { botId: null, materializedNow: false };
        const { bot, created } = store.ensureProjectBot(project);
        const remembered = store.rememberViewed(bot.id, threadId);
        if (created || remembered) publish();
        return { botId: bot.id, materializedNow: created };
      },

      deliver_message: async (input) =>
        sendBotMessage(
          bb,
          store,
          {
            senderThreadId: input.senderThreadId,
            target: input.target,
            message: input.message,
            threadId: input.threadId,
            newThread: input.newThread,
          },
          publish,
        ),

      conversation_create: async ({ kind, botId, request }) => {
        if (kind === "project") {
          const projects = await refreshProjectCache();
          const project = projects.find((p) => p.id === request.projectId);
          if (project) store.ensureProjectBot(project);
          const thread = await bb.sdk.threads.spawn(request);
          store.rememberViewed(botId, thread.id);
          publish();
          return { threadId: thread.id };
        }

        const bot = store.readCoordinatorBot(botId);
        if (!bot) throw new Error("Coordinator bot not found.");
        const personalProjectId = await getPersonalProjectId(bb);
        const token = randomUUID();
        store.stageStart(token, { botId: bot.id, kind: "coordinator", projectId: personalProjectId });
        const thread = await bb.sdk.threads.spawn({
          ...request,
          projectId: personalProjectId,
          input: [
            ...request.input,
            {
              type: "text",
              text: `[bb-project-bot-start:${token}]\nThis conversation belongs to coordinator bot ${bot.name} (${bot.id}).`,
              mentions: [],
              visibility: "agent-only",
            },
          ],
        });
        store.bindThread(thread.id, bot.id);
        store.consumeStart(token);
        store.rememberViewed(bot.id, thread.id);
        publish();
        return { threadId: thread.id };
      },

      stage_compose_start: async ({ botId }) => {
        if (!botId) {
          store.stageComposeTarget(null, null);
          return { ok: true as const };
        }
        if (!store.readCoordinatorBot(botId)) throw new Error("Coordinator bot not found.");
        const personalProjectId = await getPersonalProjectId(bb);
        store.stageComposeTarget(botId, personalProjectId);
        return { ok: true as const };
      },

      thread_bot_info: async ({ threadId }) => {
        const resolved = await resolveThreadBot(bb, store, threadId, false);
        if (!resolved) return { bot: null, tools: [], instructions: "" };
        const cfg = configForBot(resolved.bot);
        return {
          bot: resolved.bot,
          tools: cfg.tools,
          instructions: cfg.instructions,
        };
      },

      inbox_list: async (input) =>
        inbox.listInbox(input?.includeResolvedToday ?? true),

      thread_messages: async ({ threadId }) => ({
        messages: inbox.listThreadMessages(threadId),
      }),

      get_message: async ({ messageId }) => ({
        message: inbox.getMessage(messageId),
      }),

      answer_message: async ({ messageId, answers, note, text }) => ({
        message: await inbox.answerMessage(messageId, { answers, note, text }),
      }),

      dismiss_message: async ({ messageId }) => ({
        message: inbox.dismissMessage(messageId),
      }),

      open_counts_by_thread: async ({ keys }) =>
        inbox.openCountsByThread(keys),
    });

    bb.onInstall(async () => {
      const INBOX_PANEL_KEY = "bb-project-bots/inbox";
      try {
        const { preferences } = await bb.sdk.system.uiPreferences.list();
        const orderEntry = preferences["sidebar.pluginPanelOrder"];
        const visibleEntry = preferences["sidebar.visiblePluginPanels"];
        const currentOrder = Array.isArray(orderEntry.value) ? orderEntry.value : [];
        await bb.sdk.system.uiPreferences.set({
          key: "sidebar.pluginPanelOrder",
          value: [INBOX_PANEL_KEY, ...currentOrder.filter((id) => id !== INBOX_PANEL_KEY && id !== "inbox/inbox")],
          expectedRevision: orderEntry.revision,
        });
        if (Array.isArray(visibleEntry.value)) {
          const filtered = visibleEntry.value.filter((id) => id !== "inbox/inbox");
          if (!filtered.includes(INBOX_PANEL_KEY)) {
            await bb.sdk.system.uiPreferences.set({
              key: "sidebar.visiblePluginPanels",
              value: [INBOX_PANEL_KEY, ...filtered],
              expectedRevision: visibleEntry.revision,
            });
          }
        }
      } catch (error) {
        bb.log.warn(
          `Could not pin Inbox to top of sidebar on install: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    });
  };
}

export default createProjectBotsServer();
