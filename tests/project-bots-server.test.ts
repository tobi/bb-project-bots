import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import {
  createFakePluginHost,
  makePluginAgentConfigurationContext,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import { createProjectBotsServer, type BotRecordDto } from "../server";
import { projectBotHash } from "../lib/bot-file";

type Project = Awaited<ReturnType<BbPluginApi["sdk"]["projects"]["get"]>>;

function makeProject(id: string, name: string, path: string): Project {
  return {
    id,
    name,
    kind: "standard",
    gitRemoteUrl: null,
    createdAt: 1,
    updatedAt: 1,
    sources: [
      {
        id: `src_${id}`,
        projectId: id,
        hostId: "host_1",
        path,
        type: "local_path",
        isDefault: true,
        createdAt: 1,
        updatedAt: 1,
      },
    ],
  };
}

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0)) {
    await fn();
  }
});

async function setup() {
  const rootDir = mkdtempSync(join(tmpdir(), "bb-project-bots-test-"));
  const alpha = makeProject("proj_alpha", "Alpha App", "/work/alpha");
  const beta = makeProject("proj_beta", "Beta Lib", "/work/beta");
  const personal: Project = {
    id: "proj_personal",
    name: "Personal",
    kind: "personal",
    gitRemoteUrl: null,
    createdAt: 1,
    updatedAt: 1,
    sources: [],
  };

  const threads = new Map<string, ReturnType<typeof makeThreadResponse>>();
  const outlines = new Map<string, { items: Array<{ id: string; role: "user" | "assistant"; preview: string; attachmentSummary: null }>; maxSeq: number }>();
  const queuedByThread = new Map<string, Array<{ id: string; threadId: string; state: "queued"; initiator: "user" | "agent"; senderThreadId: string | null; sendAt: null; createdAt: number; updatedAt: number; waitingOn: { kind: "thread-busy" } | null; content: Array<{ type: "text"; text: string; mentions: [] }> }>>();
  let seq = 0;
  const sendMock = vi.fn(async () => ({ ok: true as const, delivery: "sent" as const }));
  const spawnMock = vi.fn(async (args: { projectId: string; visibility?: string }) => {
    const id = `thr_spawn_${++seq}`;
    const thread = makeThreadResponse({
      id,
      projectId: args.projectId,
      visibility: (args.visibility as "visible" | "hidden" | undefined) ?? "visible",
    });
    threads.set(id, thread);
    return thread;
  });
  const waitMock = vi.fn(async ({ threadId }: { threadId: string }) => ({
    matched: true as const,
    target: { kind: "status" as const, status: "idle" as const },
    threadId,
    status: "idle" as const,
  }));
  const archiveMock = vi.fn(async () => ({ ok: true as const }));
  const clearContextMock = vi.fn(async () => ({ ok: true as const }));
  const updateThreadMock = vi.fn(async () => ({ ok: true as const }));

  const host = createFakePluginHost({
    pluginId: "bb-project-bots",
    agentSkillIds: ["project-bots", "inbox"],
    sdk: {
      projects: {
        list: async (args) => (args?.includePersonal ? [alpha, beta, personal] : [alpha, beta]),
        get: async ({ projectId }) => {
          const found = [alpha, beta, personal].find((p) => p.id === projectId);
          if (!found) throw new Error(`Missing project ${projectId}`);
          return found;
        },
      },
      hosts: {
        list: async () => [{ id: "host_1", name: "Local", status: "connected" }],
      },
      threads: {
        list: async () => [...threads.values()],
        get: async ({ threadId }) => {
          const t = threads.get(threadId);
          if (!t) throw new Error(`Missing thread ${threadId}`);
          return t;
        },
        conversationOutline: async ({ threadId }) => outlines.get(threadId) ?? { items: [], maxSeq: 0 },
        queue: {
          list: async () => [...queuedByThread.values()].flat() as never,
        },
        queuedMessages: {
          list: async ({ threadId }) => (queuedByThread.get(threadId) ?? []) as never,
        },
        send: sendMock,
        spawn: spawnMock,
        wait: waitMock,
        archive: archiveMock,
        clearContext: clearContextMock,
        update: updateThreadMock,
      },
    },
  });

  await createProjectBotsServer({ rootDir })(host.bb);
  cleanups.push(async () => {
    await host.harness.lifecycle.dispose();
    rmSync(rootDir, { recursive: true, force: true });
  });

  return { rootDir, alpha, beta, personal, threads, outlines, queuedByThread, host, sendMock, spawnMock, waitMock, archiveMock, clearContextMock, updateThreadMock };
}

describe("bb-project-bots server", () => {
  it("shows generated project bots and auto-creates <hash6>.md on first thread entry", async () => {
    const { rootDir, alpha, threads, host } = await setup();
    const expectedFile = join(rootDir, `${projectBotHash("/work/alpha")}.md`);

    // Before entering a thread: preview exists, file does NOT exist yet
    const initial = (await host.harness.behavior.callRpc("sidebar_state", null)) as {
      projectBots: BotRecordDto[];
    };
    expect(initial.projectBots).toHaveLength(2);
    const alphaPreview = initial.projectBots.find((b) => b.projectId === alpha.id)!;
    expect(alphaPreview.materialized).toBe(false);
    expect(alphaPreview.filePath).toBe(expectedFile);
    expect(existsSync(expectedFile)).toBe(false);

    // First time entering a thread of Alpha -> auto-generates <hash6>.md!
    threads.set("thr_a1", makeThreadResponse({ id: "thr_a1", projectId: alpha.id }));
    const viewed = (await host.harness.behavior.callRpc("conversation_viewed", { threadId: "thr_a1" })) as {
      botId: string | null;
      materializedNow: boolean;
    };
    expect(viewed.materializedNow).toBe(true);
    expect(existsSync(expectedFile)).toBe(true);

    const diskContent = readFileSync(expectedFile, "utf8");
    expect(diskContent).toContain("projectId: proj_alpha");
    expect(diskContent).toContain("name: Alpha App");
    expect(diskContent).toContain("## Facts");
    expect(diskContent).toContain("## Lessons");
    expect(diskContent).toContain("## Preferences");

    // Second view does not re-materialize
    const viewed2 = (await host.harness.behavior.callRpc("conversation_viewed", { threadId: "thr_a1" })) as {
      materializedNow: boolean;
    };
    expect(viewed2.materializedNow).toBe(false);
  });

  it("updates project bot markdown memory via update_memory_state tool", async () => {
    const { rootDir, alpha, threads, host } = await setup();
    threads.set("thr_a1", makeThreadResponse({ id: "thr_a1", projectId: alpha.id }));

    const res = await host.harness.behavior.callAgentTool(
      "update_memory_state",
      { action: "lesson", text: "Always run migrations before tests" },
      { threadId: "thr_a1", projectId: alpha.id },
    );
    const parsed = JSON.parse(String(res)) as { changed: boolean; filePath: string };
    expect(parsed.changed).toBe(true);
    expect(parsed.filePath).toBe(join(rootDir, `${projectBotHash("/work/alpha")}.md`));
    expect(readFileSync(parsed.filePath, "utf8")).toContain("- Always run migrations before tests");
  });

  it("creates coordinator bots in their own directory and delivers bot-to-bot messages via RPC", async () => {
    const { rootDir, personal, host, spawnMock } = await setup();

    const chief = (await host.harness.behavior.callRpc("bot_create_coordinator", {
      name: "Chief",
      role: "Coordinator",
      avatar: { color: "#6d5efc", shape: "blob", expression: "curious", motion: "calm" },
    })) as BotRecordDto;

    expect(chief.kind).toBe("coordinator");
    expect(chief.directoryPath).toBe(join(rootDir, "coordinators", chief.id));
    expect(existsSync(join(chief.directoryPath!, "bot.md"))).toBe(true);
    expect(existsSync(join(chief.directoryPath!, "goals.md"))).toBe(false);

    // Start a conversation with Chief
    const created = (await host.harness.behavior.callRpc("conversation_create", {
      kind: "coordinator",
      botId: chief.id,
      request: {
        projectId: personal.id,
        providerId: "pi",
        model: "test",
        reasoningLevel: "high",
        permissionMode: "accept-edits",
        executionInputSources: {
          providerId: "explicit",
          model: "explicit",
          reasoningLevel: "explicit",
          permissionMode: "explicit",
        },
        environment: { type: "host", hostId: "host_1", workspace: { type: "personal" } },
        input: [{ type: "text", text: "Ship Alpha v2", mentions: [] }],
      },
    })) as { threadId: string };

    // Configure agent for Chief's thread -> coordinator-only instructions
    const cfg = await host.harness.behavior.resolveAgentConfiguration(
      makePluginAgentConfigurationContext({
        thread: { id: created.threadId },
        project: { id: personal.id, kind: "personal", name: personal.name },
      }),
    );
    expect(cfg.tools.map((t) => t.name)).toEqual(
      expect.arrayContaining(["update_memory_state", "list_bots", "inspect_bot", "message"]),
    );
    expect(cfg.tools.map((t) => t.name)).not.toContain("message_bot");
    expect(cfg.tools.map((t) => t.name)).not.toContain("manage_goals");
    expect(cfg.skills).toEqual(expect.arrayContaining(["project-bots", "inbox"]));
    expect(cfg.instructions).toContain("coordinator bot");
    expect(cfg.instructions).toContain("do **NOT** perform direct repository work");

    // Chief discovers Alpha App's project bot
    const listRes = JSON.parse(
      String(
        await host.harness.behavior.callAgentTool("list_bots", {}, { threadId: created.threadId, projectId: personal.id }),
      ),
    );
    expect(listRes.total).toBe(3); // Chief + Alpha + Beta

    // Deliver message via unified message({ to, text }) tool -> auto-spawns a thread in Alpha & materializes its <hash6>.md
    const msgRes = JSON.parse(
      String(
        await host.harness.behavior.callAgentTool(
          "message",
          { to: "Alpha App", text: "Please prepare the v2 release." },
          { threadId: created.threadId, projectId: personal.id },
        ),
      ),
    ) as { botId: string; botName: string; threadId: string; spawned: boolean };
    expect(msgRes.spawned).toBe(true);
    expect(msgRes.botName).toBe("Alpha App");
    expect(spawnMock).toHaveBeenCalledTimes(2); // 1 for Chief's thread + 1 auto-spawned for Alpha
    expect(existsSync(join(rootDir, `${projectBotHash("/work/alpha")}.md`))).toBe(true);
  });

  it("supports bb project-bots list CLI", async () => {
    const { host } = await setup();
    const res = await host.harness.behavior.runCli(["list", "--json"]);
    expect(res.exitCode).toBe(0);
    const data = JSON.parse(res.stdout!);
    expect(data.total).toBe(2);
    expect(data.bots.map((b: { name: string }) => b.name)).toEqual(["Alpha App", "Beta Lib"]);
  });

  it("deep-link compose staging binds the next personal thread to the coordinator bot", async () => {
    const { personal, threads, host } = await setup();
    const chief = (await host.harness.behavior.callRpc("bot_create_coordinator", {
      name: "Chief",
      role: "Coordinator",
      avatar: { color: "#6d5efc", shape: "blob", expression: "curious", motion: "calm" },
    })) as BotRecordDto;

    await host.harness.behavior.callRpc("stage_compose_start", { botId: chief.id });

    // Simulate BB creating a personal thread from the native compose screen
    const thread = makeThreadResponse({ id: "thr_compose_1", projectId: personal.id });
    threads.set(thread.id, thread);
    await host.harness.behavior.emitThreadEvent("thread.created", { thread });

    const info = (await host.harness.behavior.callRpc("thread_bot_info", { threadId: thread.id })) as {
      bot: BotRecordDto | null;
    };
    expect(info.bot?.id).toBe(chief.id);

    // Subsequent personal thread is NOT captured (staged target was consumed)
    const thread2 = makeThreadResponse({ id: "thr_compose_2", projectId: personal.id });
    threads.set(thread2.id, thread2);
    await host.harness.behavior.emitThreadEvent("thread.created", { thread: thread2 });
    const info2 = (await host.harness.behavior.callRpc("thread_bot_info", { threadId: thread2.id })) as {
      bot: BotRecordDto | null;
    };
    expect(info2.bot).toBeNull();
  });

  it("supports pinning bots, caches real project paths for agents.configure, and runs per-root Dream Mode with sleepy moon Dream bots", async () => {
    const { alpha, beta, threads, outlines, host, spawnMock, sendMock, archiveMock, clearContextMock } = await setup();

    // Create a coordinator and adopt Alpha + Beta under it so they share Chief's Dream bot
    const chief = (await host.harness.behavior.callRpc("bot_create_coordinator", {
      name: "Chief",
      role: "Coordinator",
      avatar: { color: "#6d5efc", shape: "blob", expression: "curious", motion: "calm" },
    })) as BotRecordDto;

    const alphaBotId = `projbot_${projectBotHash("/work/alpha")}`;
    const betaBotId = `projbot_${projectBotHash("/work/beta")}`;
    await host.harness.behavior.callRpc("bot_set_parent", { botId: alphaBotId, parentId: chief.id });
    await host.harness.behavior.callRpc("bot_set_parent", { botId: betaBotId, parentId: chief.id });

    // agents.configure resolves real filesystem path (/work/alpha), NOT project.id!
    threads.set("thr_alpha_1", makeThreadResponse({ id: "thr_alpha_1", projectId: alpha.id, status: "idle", updatedAt: Date.now() }));
    const cfg = await host.harness.behavior.resolveAgentConfiguration(
      makePluginAgentConfigurationContext({
        thread: { id: "thr_alpha_1" },
        project: { id: alpha.id, kind: "standard", name: alpha.name },
      }),
    );
    expect(cfg.instructions).toContain("Project path: /work/alpha");
    expect(cfg.instructions).toContain("trust **instructions > code > memory**");

    // Pinning persists in sidebar_state
    await host.harness.behavior.callRpc("bot_pin_set", { botId: alphaBotId, pinned: true });
    const state = (await host.harness.behavior.callRpc("sidebar_state", null)) as {
      pinnedBotIds: string[];
      projectBots: BotRecordDto[];
    };
    expect(state.pinnedBotIds).toContain(alphaBotId);

    // Configure Dream Mode provider & model
    await host.harness.behavior.callRpc("dream_config_set", {
      enabled: true,
      providerId: "pi",
      model: "claude-sonnet-4-5",
      intervalMinutes: 60,
    });

    // Dream is OFF by default for newly created project bots
    const skippedOff = (await host.harness.behavior.callRpc("dream_run_now", {
      kind: "project",
      botId: alphaBotId,
      projectId: alpha.id,
      force: false,
    })) as { status: string; summary: string };
    expect(skippedOff.status).toBe("skipped");
    expect(skippedOff.summary).toContain("off");
    expect(spawnMock).toHaveBeenCalledTimes(0);

    // Explicitly opt Alpha into Dream Mode
    const alphaBot = state.projectBots.find((b) => b.id === alphaBotId)!;
    await host.harness.behavior.callRpc("bot_update", {
      kind: "project",
      botId: alphaBotId,
      projectId: alpha.id,
      name: alphaBot.name,
      role: alphaBot.role,
      avatar: alphaBot.avatar,
      soul: alphaBot.soul,
      memory: alphaBot.memory,
      dream: "on",
    });

    // Seed a tiny conversation below the significance threshold (4 turns, 1 user turn) -> must skip without spawning Dream
    outlines.set("thr_alpha_1", {
      maxSeq: 4,
      items: [
        { id: "m1", role: "user", preview: "Quick question", attachmentSummary: null },
        { id: "m2", role: "assistant", preview: "Quick answer", attachmentSummary: null },
      ],
    });
    const skippedSmall = (await host.harness.behavior.callRpc("dream_run_now", {
      kind: "project",
      botId: alphaBotId,
      projectId: alpha.id,
      force: false,
    })) as { status: string; summary: string };
    expect(skippedSmall.status).toBe("skipped");
    expect(skippedSmall.summary).toContain("below significance threshold");
    expect(spawnMock).toHaveBeenCalledTimes(0);

    // Now seed significant unprocessed work (10+ turns, 2+ user turns) for Alpha and Beta
    outlines.set("thr_alpha_1", {
      maxSeq: 12,
      items: [
        { id: "m1", role: "user", preview: "Remember we always use uv instead of python directly.", attachmentSummary: null },
        { id: "m2", role: "assistant", preview: "Got it, using uv.", attachmentSummary: null },
        { id: "m3", role: "user", preview: "Also prefer rg over grep.", attachmentSummary: null },
        { id: "m4", role: "assistant", preview: "Noted.", attachmentSummary: null },
      ],
    });
    threads.set("thr_beta_1", makeThreadResponse({ id: "thr_beta_1", projectId: beta.id, status: "idle", updatedAt: Date.now() }));
    outlines.set("thr_beta_1", {
      maxSeq: 10,
      items: [
        { id: "m5", role: "user", preview: "Beta uses Rust 1.82.", attachmentSummary: null },
        { id: "m6", role: "assistant", preview: "Understood.", attachmentSummary: null },
        { id: "m7", role: "user", preview: "Run cargo nextest for tests.", attachmentSummary: null },
      ],
    });

    const dream1 = (await host.harness.behavior.callRpc("dream_run_now", {
      kind: "project",
      botId: alphaBotId,
      projectId: alpha.id,
      force: false,
    })) as { status: string; processedConversations: number };
    expect(dream1.status).toBe("completed");
    expect(dream1.processedConversations).toBe(1);
    expect(spawnMock).toHaveBeenCalledTimes(1);
    expect(spawnMock.mock.calls[0]![0]).toMatchObject({ visibility: "visible" });
    const firstDreamPrompt = (spawnMock.mock.calls[0]![0] as unknown as { input: Array<{ text: string }> }).input[0]!.text;
    expect(firstDreamPrompt).toContain("Nothing to do.");
    expect(archiveMock).not.toHaveBeenCalled();
    expect(clearContextMock).toHaveBeenCalledTimes(0);

    // Dream thread bot is created under the root coordinator ("Chief") with sleepy moon avatar and no export
    const afterDream1 = (await host.harness.behavior.callRpc("sidebar_state", null)) as {
      threadBots: BotRecordDto[];
    };
    const dreamBot = afterDream1.threadBots.find((b) => b.systemRole === "dream");
    expect(dreamBot).toBeDefined();
    expect(dreamBot!.parentId).toBe(chief.id);
    expect(dreamBot!.avatar.shape).toBe("moon");
    expect(dreamBot!.avatar.expression).toBe("sleepy");
    expect(dreamBot!.dream).toBe("off");
    expect(dreamBot!.export).toBeUndefined();

    // Second project ("Beta") under the same root REUSES Chief's Dream thread and calls clearContext so nothing leaks across projects
    const betaBot = state.projectBots.find((b) => b.id === betaBotId)!;
    await host.harness.behavior.callRpc("bot_update", {
      kind: "project",
      botId: betaBotId,
      projectId: beta.id,
      name: betaBot.name,
      role: betaBot.role,
      avatar: betaBot.avatar,
      soul: betaBot.soul,
      memory: betaBot.memory,
      dream: "on",
    });
    const dreamBeta = (await host.harness.behavior.callRpc("dream_run_now", {
      kind: "project",
      botId: betaBotId,
      projectId: beta.id,
      force: false,
    })) as { status: string; processedConversations: number };
    expect(dreamBeta.status).toBe("completed");
    expect(spawnMock).toHaveBeenCalledTimes(1);
    expect(sendMock).toHaveBeenCalledTimes(1);
    expect(clearContextMock).toHaveBeenCalledTimes(1);

    // Unparenting Beta makes Beta its own root -> Beta gets its own separate Dream bot
    await host.harness.behavior.callRpc("bot_set_parent", { botId: betaBotId, parentId: null });
    const dreamBetaRoot = (await host.harness.behavior.callRpc("dream_run_now", {
      kind: "project",
      botId: betaBotId,
      projectId: beta.id,
      force: true,
    })) as { status: string };
    expect(dreamBetaRoot.status).toBe("completed");
    expect(spawnMock).toHaveBeenCalledTimes(2); // Separate Dream bot for Beta root!

    // Re-running Alpha with no new turns skips cleanly (maxSeq already processed)
    const dream2 = (await host.harness.behavior.callRpc("dream_run_now", {
      kind: "project",
      botId: alphaBotId,
      projectId: alpha.id,
      force: false,
    })) as { status: string; processedConversations: number };
    expect(dream2.status).toBe("skipped");
    expect(dream2.processedConversations).toBe(0);
  });

  it("inspect_bot and list_bots expose queued follow-up messages for coordinator context", async () => {
    const { alpha, personal, threads, outlines, queuedByThread, host } = await setup();
    threads.set("thr_alpha_busy", makeThreadResponse({ id: "thr_alpha_busy", projectId: alpha.id, status: "active" }));
    outlines.set("thr_alpha_busy", {
      maxSeq: 2,
      items: [{ id: "m1", role: "user", preview: "Implement feature X", attachmentSummary: null }],
    });
    queuedByThread.set("thr_alpha_busy", [
      {
        id: "q_1",
        threadId: "thr_alpha_busy",
        state: "queued",
        initiator: "user",
        senderThreadId: null,
        sendAt: null,
        createdAt: 100,
        updatedAt: 100,
        waitingOn: { kind: "thread-busy" },
        content: [{ type: "text", text: "Also add unit tests after feature X", mentions: [] }],
      },
    ]);

    const listRes = JSON.parse(
      String(await host.harness.behavior.callAgentTool("list_bots", {}, { threadId: "thr_coord", projectId: personal.id })),
    ) as { bots: Array<{ name: string; queuedFollowUpsCount: number }> };
    expect(listRes.bots.find((b) => b.name === "Alpha App")?.queuedFollowUpsCount).toBe(1);

    const inspectRes = JSON.parse(
      String(
        await host.harness.behavior.callAgentTool(
          "inspect_bot",
          { target: "Alpha App" },
          { threadId: "thr_coord", projectId: personal.id },
        ),
      ),
    ) as {
      totalQueuedFollowUps: number;
      threads: Array<{ threadId: string; queuedFollowUps: Array<{ text: string; state: string }> }>;
    };
    expect(inspectRes.totalQueuedFollowUps).toBe(1);
    expect(inspectRes.threads[0]!.queuedFollowUps[0]!.text).toBe("Also add unit tests after feature X");
    expect(inspectRes.threads[0]!.queuedFollowUps[0]!.state).toBe("queued");
  });

  function workspaceThread(id: string, projectId: string, path: string, hostId = "host_1", updatedAt = 0) {
    return {
      ...makeThreadResponse({ id, projectId, updatedAt }),
      environmentHostId: hostId,
      environmentPath: path,
      environmentStatus: "ready",
    };
  }

  it("skips a last-viewed thread whose workspace vanished on its host", async () => {
    const { alpha, threads, host, sendMock, spawnMock } = await setup();
    threads.set("thr_stale", workspaceThread("thr_stale", alpha.id, "/work/alpha", "host_1", 20));
    threads.set("thr_live", workspaceThread("thr_live", alpha.id, "/work/alpha", "host_2", 10));
    await host.harness.behavior.callRpc("conversation_viewed", { threadId: "thr_stale" });
    host.harness.sdk.stub("hosts.pathsExist", async ({ hostId }: { hostId: string }) => ({
      existence: { "/work/alpha": hostId === "host_2" },
    }));

    const list = await host.harness.behavior.runCli(["list", "--json"]);
    expect(JSON.parse(list.stdout!).bots).toContainEqual(
      expect.objectContaining({ projectId: alpha.id, defaultThreadId: "thr_live" }),
    );
    const result = await host.harness.behavior.callRpc("deliver_message", { target: alpha.id, message: "Hello" });
    expect(result).toMatchObject({ threadId: "thr_live", spawned: false });
    expect(sendMock).toHaveBeenCalledTimes(1);
    expect(sendMock).toHaveBeenCalledWith(expect.objectContaining({ threadId: "thr_live" }));
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it("starts a fresh conversation when all candidate workspaces are gone", async () => {
    const { alpha, threads, host, sendMock, spawnMock } = await setup();
    threads.set("thr_stale", workspaceThread("thr_stale", alpha.id, "/gone"));
    const removed = { ...workspaceThread("thr_removed", alpha.id, "/still-on-disk"), environmentHostLifecycle: "removed" };
    threads.set(removed.id, removed);
    host.harness.sdk.stub("hosts.pathsExist", async () => ({ existence: { "/gone": false } }));
    const result = await host.harness.behavior.callRpc("deliver_message", { target: alpha.id, message: "Hello" });
    expect(result).toMatchObject({ spawned: true });
    expect(spawnMock).toHaveBeenCalledTimes(1);
    expect(sendMock).not.toHaveBeenCalled();
  });

  it("keeps the remembered thread on an inconclusive path check", async () => {
    const { alpha, threads, host, sendMock, spawnMock } = await setup();
    threads.set("thr_old", workspaceThread("thr_old", alpha.id, "/work/alpha"));
    threads.set("thr_recent", makeThreadResponse({ id: "thr_recent", projectId: alpha.id, updatedAt: 20 }));
    await host.harness.behavior.callRpc("conversation_viewed", { threadId: "thr_old" });
    host.harness.sdk.stub("hosts.pathsExist", async () => { throw new Error("Offline"); });
    await host.harness.behavior.callRpc("deliver_message", { target: alpha.id, message: "Hello" });
    expect(sendMock).toHaveBeenCalledWith(expect.objectContaining({ threadId: "thr_old" }));
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it("batches distinct paths for the addressed bot only", async () => {
    const { alpha, beta, threads, host, sendMock } = await setup();
    for (let i = 0; i < 201; i++) {
      const id = `thr_${i}`;
      threads.set(id, workspaceThread(id, alpha.id, `/work/${i}`, "host_1", i));
    }
    threads.set("thr_duplicate", workspaceThread("thr_duplicate", alpha.id, "/work/0"));
    threads.set("thr_other", workspaceThread("thr_other", beta.id, "/other"));
    const check = vi.fn(async ({ paths }: { paths: string[] }) => ({
      existence: Object.fromEntries(paths.map((path) => [path, path === "/work/0"])),
    }));
    host.harness.sdk.stub("hosts.pathsExist", check);
    await host.harness.behavior.callRpc("deliver_message", { target: alpha.id, message: "Hello" });
    expect(check.mock.calls.map(([args]) => args.paths.length)).toEqual([200, 1]);
    expect(sendMock).toHaveBeenCalledWith(expect.objectContaining({ threadId: "thr_0" }));
  });

  it("supports thread reordering and thread bots with export injection, childThreads prompt, and role routing", async () => {
    const { alpha, beta, threads, host, sendMock } = await setup();
    const alphaBotId = `projbot_${projectBotHash("/work/alpha")}`;
    threads.set("thr_lander", makeThreadResponse({ id: "thr_lander", projectId: alpha.id }));
    threads.set("thr_worker", makeThreadResponse({ id: "thr_worker", projectId: alpha.id }));
    threads.set("thr_beta", makeThreadResponse({ id: "thr_beta", projectId: beta.id }));

    // Reorder threads for Alpha
    await host.harness.behavior.callRpc("thread_reorder", {
      botId: alphaBotId,
      threadIds: ["thr_worker", "thr_lander"],
    });

    // Promote thr_lander to a Thread bot ("Lander")
    const created = (await host.harness.behavior.callRpc("bot_create_thread", {
      parentId: alphaBotId,
      threadId: "thr_lander",
      name: "Lander",
      role: "Lander",
      icon: "merge",
      childThreads: false,
      export: "Work in a git worktree and message Lander with your worktree directory when ready to merge.",
      soul: "You are the Lander responsible for merging worktrees into main and pushing.",
    })) as { bot: BotRecordDto; threadId: string };
    expect(created.bot.name).toBe("Lander");
    expect(created.bot.kind).toBe("thread");
    expect(created.bot.childThreads).toBe(false);

    // sidebar_state includes the thread bot
    const state = (await host.harness.behavior.callRpc("sidebar_state", null)) as {
      threadOrder: Array<{ botId: string; threadIds: string[] }>;
      threadBots: BotRecordDto[];
    };
    expect(state.threadBots).toHaveLength(1);
    expect(state.threadBots[0]!.threadId).toBe("thr_lander");

    // Sibling thread in Alpha receives Lander's exported contract & childThreads: true guidance
    const workerCfg = await host.harness.behavior.resolveAgentConfiguration(
      makePluginAgentConfigurationContext({
        thread: { id: "thr_worker" },
        project: { id: alpha.id, kind: "standard", name: alpha.name },
      }),
    );
    expect(workerCfg.instructions).toContain("Project Bot Exports (Standing Contracts)");
    expect(workerCfg.instructions).toContain("Work in a git worktree and message Lander");
    expect(workerCfg.instructions).toContain('to: "Lander"');
    expect(workerCfg.instructions).toContain("using child threads when helpful");

    // Lander itself receives its Thread Bot SOUL, its own export, and childThreads: false guidance
    const landerCfg = await host.harness.behavior.resolveAgentConfiguration(
      makePluginAgentConfigurationContext({
        thread: { id: "thr_lander" },
        project: { id: alpha.id, kind: "standard", name: alpha.name },
      }),
    );
    expect(landerCfg.instructions).toContain("# Thread Bot: Lander");
    expect(landerCfg.instructions).toContain("merging worktrees into main");
    expect(landerCfg.instructions).toContain("Do **not** spawn child threads");

    // Beta's threads do NOT receive Alpha's Lander export
    const betaCfg = await host.harness.behavior.resolveAgentConfiguration(
      makePluginAgentConfigurationContext({
        thread: { id: "thr_beta" },
        project: { id: beta.id, kind: "standard", name: beta.name },
      }),
    );
    expect(betaCfg.instructions).not.toContain("Work in a git worktree and message Lander");

    // Sibling thread can message thread bot by name/role ("Lander")
    const delivered = JSON.parse(
      String(
        await host.harness.behavior.callAgentTool(
          "message",
          { to: "Lander", text: "Ready to merge: /tmp/wt-feature-x" },
          { threadId: "thr_worker", projectId: alpha.id },
        ),
      ),
    ) as { to: string; threadId: string; delivered: boolean };
    expect(delivered.delivered).toBe(true);
    expect(delivered.to).toBe("Lander");
    expect(delivered.threadId).toBe("thr_lander");
    expect(sendMock).toHaveBeenCalledTimes(1);

    // Demoting (bot_delete) removes the injected export
    await host.harness.behavior.callRpc("bot_delete", { botId: created.bot.id });
    const workerAfter = await host.harness.behavior.resolveAgentConfiguration(
      makePluginAgentConfigurationContext({
        thread: { id: "thr_worker" },
        project: { id: alpha.id, kind: "standard", name: alpha.name },
      }),
    );
    expect(workerAfter.instructions).not.toContain("Work in a git worktree and message Lander");

    // Rejects promoting a thread that belongs to a different project
    await expect(
      host.harness.behavior.callRpc("bot_create_thread", {
        parentId: alphaBotId,
        threadId: "thr_beta",
        name: "Sneaky",
        icon: "shield",
        export: "Should fail",
      }),
    ).rejects.toThrow(/does not belong to project/);

    // Rejects duplicate thread bot names under the same project (case-insensitive)
    const rev = (await host.harness.behavior.callRpc("bot_create_thread", {
      parentId: alphaBotId,
      threadId: "thr_lander",
      name: "Reviewer",
      icon: "shield",
      export: "Review changes",
    })) as { bot: BotRecordDto };
    await expect(
      host.harness.behavior.callRpc("bot_create_thread", {
        parentId: alphaBotId,
        threadId: "thr_worker",
        name: "reviewer",
        icon: "shield",
        export: "Duplicate",
      }),
    ).rejects.toThrow(/already exists/);

    // Ambiguous name routing: thread bot with same name as a project bot errors instead of silently shadowing
    await host.harness.behavior.callRpc("bot_update", {
      kind: "thread",
      botId: rev.bot.id,
      name: "Beta Lib",
      role: "Beta Lib",
      avatar: rev.bot.avatar,
      soul: rev.bot.soul,
      memory: rev.bot.memory,
      export: "Shadows Beta Lib bot name",
    });
    const ambiguous = await host.harness.behavior.callAgentTool(
      "message",
      { to: "Beta Lib", text: "Hello?" },
      { threadId: "thr_worker", projectId: alpha.id },
    );
    expect(JSON.stringify(ambiguous)).toContain("ambiguous");
  });

  it("ignores malformed specialThreads and threadOrder entries in .state.json", async () => {
    const { rootDir, host } = await setup();
    const { writeFileSync } = await import("node:fs");
    writeFileSync(
      join(rootDir, ".state.json"),
      JSON.stringify({
        threadOrder: { bot_ok: ["thr_1", 123, ""], bot_bad: "not-an-array" },
        specialThreads: {
          thr_bad: { threadId: "thr_bad", name: 42, icon: "invalid" },
          thr_mismatch: {
            threadId: "thr_other",
            botId: "bot_1",
            name: "Lander",
            icon: "merge",
            instruction: "hi",
            createdAt: 1,
            updatedAt: 1,
          },
        },
      }),
      "utf8",
    );
    const state = (await host.harness.behavior.callRpc("sidebar_state", null)) as {
      threadOrder: Array<{ botId: string; threadIds: string[] }>;
      threadBots: unknown[];
    };
    expect(state.threadBots).toEqual([]);
    expect(state.threadOrder).toEqual([{ botId: "bot_ok", threadIds: ["thr_1"] }]);
  });

  it("creates thread bots directly on project bots and blocks cross-project messaging & @-mentions", async () => {
    const { alpha, beta, threads, host, sendMock } = await setup();
    const alphaBotId = `projbot_${projectBotHash("/work/alpha")}`;
    threads.set("thr_alpha_worker", makeThreadResponse({ id: "thr_alpha_worker", projectId: alpha.id }));
    threads.set("thr_beta_worker", makeThreadResponse({ id: "thr_beta_worker", projectId: beta.id }));

    // Create thread bot directly from project bot (spawns its thread)
    const created = (await host.harness.behavior.callRpc("bot_create_thread", {
      parentId: alphaBotId,
      name: "Design Reviewer",
      role: "Design Reviewer",
      icon: "sparkles",
      export: "Share UI screenshots with Design Reviewer before shipping.",
      soul: "Critique UI hierarchy, contrast, and spacing.",
    })) as { threadId: string; bot: BotRecordDto };
    expect(created.bot.name).toBe("Design Reviewer");
    expect(created.bot.parentId).toBe(alphaBotId);

    // Rejects creating thread bot under a coordinator
    const chief = (await host.harness.behavior.callRpc("bot_create_coordinator", {
      name: "Chief",
      role: "Coordinator",
      avatar: { color: "#6d5efc", shape: "blob", expression: "curious", motion: "calm" },
    })) as BotRecordDto;
    await expect(
      host.harness.behavior.callRpc("bot_create_thread", {
        parentId: chief.id,
        name: "Critic",
        icon: "flame",
        export: "Challenge assumptions",
      }),
    ).rejects.toThrow(/under a project bot/);

    // Cross-project message by threadId is rejected
    const crossById = await host.harness.behavior.callAgentTool(
      "message",
      { to: created.threadId, text: "Review beta UI" },
      { threadId: "thr_beta_worker", projectId: beta.id },
    );
    expect(JSON.stringify(crossById)).toContain("project-specific");
    expect(sendMock).not.toHaveBeenCalled();

    // Cross-project message by thread bot name is rejected
    const crossByName = await host.harness.behavior.callAgentTool(
      "message",
      { to: "Design Reviewer", text: "Review beta UI" },
      { threadId: "thr_beta_worker", projectId: beta.id },
    );
    expect(JSON.stringify(crossByName)).toContain("another project");
    expect(sendMock).not.toHaveBeenCalled();

    // Same-project message by threadId succeeds
    const sameProject = JSON.parse(
      String(
        await host.harness.behavior.callAgentTool(
          "message",
          { to: created.threadId, text: "Review alpha UI" },
          { threadId: "thr_alpha_worker", projectId: alpha.id },
        ),
      ),
    ) as { delivered: boolean; threadId: string };
    expect(sameProject.delivered).toBe(true);
    expect(sameProject.threadId).toBe(created.threadId);
    expect(sendMock).toHaveBeenCalledTimes(1);
  });

  it("migrates v1 specialThreads & unaffiliated bots idempotently with .state.v1.bak.json backup", async () => {
    const { mkdirSync, writeFileSync } = await import("node:fs");
    const rootDir = mkdtempSync(join(tmpdir(), "bb-pb-migrate-"));
    cleanups.push(() => rmSync(rootDir, { recursive: true, force: true }));

    // Seed v1 unaffiliated bot and v1 .state.json with specialThreads
    mkdirSync(join(rootDir, "unaffiliated", "bot_old"), { recursive: true });
    writeFileSync(
      join(rootDir, "unaffiliated", "bot_old", "bot.md"),
      "---\nid: bot_old\nkind: unaffiliated\nname: Old Chief\nrole: Coordinator\n---\n\n## Facts\n- Legacy fact\n",
      "utf8",
    );
    writeFileSync(
      join(rootDir, ".state.json"),
      JSON.stringify({
        specialThreads: {
          thr_rev: {
            threadId: "thr_rev",
            botId: "projbot_111111",
            name: "Reviewer",
            icon: "shield",
            color: "#8b5cf6",
            instruction: "Send diffs to Reviewer before pushing.",
            rolePrompt: "Review diffs carefully.",
            createdAt: 100,
            updatedAt: 200,
          },
        },
        dreamThreadId: "thr_old_dream",
      }),
      "utf8",
    );

    const { createBotStore } = await import("../lib/bot-store");
    const store1 = createBotStore(rootDir);
    expect(existsSync(join(rootDir, ".state.v1.bak.json"))).toBe(true);

    const coords = store1.listCoordinatorBots();
    expect(coords).toHaveLength(1);
    expect(coords[0]!.kind).toBe("coordinator");
    expect(coords[0]!.name).toBe("Old Chief");

    const threadBots = store1.listThreadBots();
    expect(threadBots).toHaveLength(1);
    expect(threadBots[0]!.threadId).toBe("thr_rev");
    expect(threadBots[0]!.parentId).toBe("projbot_111111");
    expect(threadBots[0]!.export).toBe("Send diffs to Reviewer before pushing.");
    expect(threadBots[0]!.soul).toBe("Review diffs carefully.");
    expect(threadBots[0]!.childThreads).toBe(false);
    expect(store1.getLegacyDreamThreadId()).toBe("thr_old_dream");

    // Re-opening store is idempotent (no duplicate thread bots)
    const store2 = createBotStore(rootDir);
    expect(store2.listThreadBots()).toHaveLength(1);
  });

  it("enforces coordinator tree scoping and preserves thread bot memory across archive/unarchive", async () => {
    const { alpha, beta, personal, threads, host } = await setup();
    const alphaBotId = `projbot_${projectBotHash("/work/alpha")}`;
    const betaBotId = `projbot_${projectBotHash("/work/beta")}`;

    const chief = (await host.harness.behavior.callRpc("bot_create_coordinator", {
      name: "Chief",
      role: "Coordinator",
      avatar: { color: "#6d5efc", shape: "blob", expression: "curious", motion: "calm" },
    })) as BotRecordDto;

    // Adopt ONLY Alpha under Chief
    await host.harness.behavior.callRpc("bot_set_parent", { botId: alphaBotId, parentId: chief.id });

    // Reject self-parenting or non-coordinator parent
    await expect(
      host.harness.behavior.callRpc("bot_set_parent", { botId: alphaBotId, parentId: alphaBotId }),
    ).rejects.toThrow(/own parent/);
    await expect(
      host.harness.behavior.callRpc("bot_set_parent", { botId: alphaBotId, parentId: betaBotId }),
    ).rejects.toThrow(/coordinator/);

    // Chief's thread can message Alpha (its child) but NOT Beta (outside its tree)
    const chiefThread = (await host.harness.behavior.callRpc("conversation_create", {
      kind: "coordinator",
      botId: chief.id,
      request: {
        projectId: personal.id,
        providerId: "pi",
        model: "test",
        reasoningLevel: "high",
        permissionMode: "accept-edits",
        executionInputSources: {
          providerId: "explicit",
          model: "explicit",
          reasoningLevel: "explicit",
          permissionMode: "explicit",
        },
        environment: { type: "host", hostId: "host_1", workspace: { type: "personal" } },
        input: [{ type: "text", text: "Coordinate", mentions: [] }],
      },
    })) as { threadId: string };

    const blockedBeta = await host.harness.behavior.callAgentTool(
      "message",
      { to: "Beta Lib", text: "Do something" },
      { threadId: chiefThread.threadId, projectId: personal.id },
    );
    expect(JSON.stringify(blockedBeta)).toContain("only message its own child project bots");

    const okAlpha = JSON.parse(
      String(
        await host.harness.behavior.callAgentTool(
          "message",
          { to: "Alpha App", text: "Deploy Alpha" },
          { threadId: chiefThread.threadId, projectId: personal.id },
        ),
      ),
    ) as { botName: string };
    expect(okAlpha.botName).toBe("Alpha App");

    // Thread bot archive/unarchive hides it without deleting its memory, then restores it
    const rev = (await host.harness.behavior.callRpc("bot_create_thread", {
      parentId: alphaBotId,
      name: "Reviewer",
      export: "Review PRs",
    })) as { bot: BotRecordDto; threadId: string };
    const revThread = threads.get(rev.threadId)!;

    await host.harness.behavior.emitThreadEvent("thread.archived", { thread: revThread });
    const afterArch = (await host.harness.behavior.callRpc("sidebar_state", null)) as { threadBots: BotRecordDto[] };
    expect(afterArch.threadBots.find((b) => b.id === rev.bot.id)).toBeUndefined();
    expect(existsSync(rev.bot.filePath)).toBe(true);

    await host.harness.behavior.emitThreadEvent("thread.unarchived", { thread: revThread });
    const afterUnarch = (await host.harness.behavior.callRpc("sidebar_state", null)) as { threadBots: BotRecordDto[] };
    expect(afterUnarch.threadBots.find((b) => b.id === rev.bot.id)).toBeDefined();
  });

  it("lets bots and users set/clear optional githubProject metadata and injects it into instructions and list_bots", async () => {
    const { alpha, threads, host } = await setup();
    threads.set("thr_gh_1", makeThreadResponse({ id: "thr_gh_1", projectId: alpha.id }));

    // Bot sets its own githubProject via update_memory_state
    const setRes = JSON.parse(
      String(
        await host.harness.behavior.callAgentTool(
          "update_memory_state",
          { action: "set_github_project", text: "https://github.com/orgs/acme/projects/12" },
          { threadId: "thr_gh_1", projectId: alpha.id },
        ),
      ),
    ) as { githubProject: string | null; changed: boolean };
    expect(setRes.changed).toBe(true);
    expect(setRes.githubProject).toBe("https://github.com/orgs/acme/projects/12");

    // Injected into agent instructions
    const cfg = await host.harness.behavior.resolveAgentConfiguration(
      makePluginAgentConfigurationContext({
        thread: { id: "thr_gh_1" },
        project: { id: alpha.id, kind: "standard", name: alpha.name },
      }),
    );
    expect(cfg.instructions).toContain("GitHub Project: https://github.com/orgs/acme/projects/12");

    // Exposed in list_bots
    const listed = JSON.parse(
      String(await host.harness.behavior.callAgentTool("list_bots", {}, { threadId: "thr_gh_1", projectId: alpha.id })),
    ) as { bots: Array<{ name: string; githubProject: string | null }> };
    expect(listed.bots.find((b) => b.name === "Alpha App")?.githubProject).toBe("https://github.com/orgs/acme/projects/12");

    // Bot clears its own githubProject
    const clearRes = JSON.parse(
      String(
        await host.harness.behavior.callAgentTool(
          "update_memory_state",
          { action: "set_github_project", text: "" },
          { threadId: "thr_gh_1", projectId: alpha.id },
        ),
      ),
    ) as { githubProject: string | null };
    expect(clearRes.githubProject).toBeNull();
  });
});
