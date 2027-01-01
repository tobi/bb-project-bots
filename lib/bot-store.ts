import { createHash, randomUUID } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DREAM_AVATAR, type BotAvatar } from "./appearance";
import { AVATAR_IMAGE_MAX_BYTES, avatarImageExtension, isAvatarImageName } from "./avatar-image";
import {
  SPECIAL_THREAD_ICON_IDS,
  automatedThreadDefinitionSchema,
  specialThreadSchema,
  type SpecialThreadDto,
  type ThreadBotIconId,
} from "../contract";
import {
  emptyAutomatedRuntimeState,
  isBuiltInAutomatedThreadId,
  mergeProjectAutomatedDefinitions,
  type AutomatedThreadDefinition,
  type AutomatedThreadRuntimeState,
} from "./automated-threads";
import {
  applyMemoryOperation,
  DEFAULT_MEMORY_TEMPLATE,
  defaultChildThreadsForKind,
  defaultCoordinatorSoul,
  defaultDreamSoul,
  defaultProjectSoul,
  defaultThreadBotSoul,
  deterministicAvatar,
  isValidColor,
  isValidExpression,
  isValidMotion,
  isValidShape,
  parseBotMarkdown,
  projectBotHash,
  projectBotIdForPath,
  serializeBotMarkdown,
  type BotDreamMode,
  type BotFrontmatter,
  type BotKind,
  type BotSystemRole,
  type MemoryOperation,
} from "./bot-file";

export type ProjectSummary = {
  id: string;
  kind: "standard" | "personal";
  name: string;
  sources?: Array<{ id: string; hostId: string; path: string; isDefault: boolean }>;
};

export type BotRecord = {
  id: string;
  kind: BotKind;
  name: string;
  role: string;
  parentId?: string;
  threadId?: string;
  childThreads?: boolean;
  dream?: BotDreamMode;
  export?: string;
  systemRole?: BotSystemRole;
  archived?: boolean;
  icon?: ThreadBotIconId;
  avatar: BotAvatar;
  soul: string;
  memory: string;
  filePath: string;
  directoryPath?: string;
  projectId?: string;
  projectPath?: string;
  projectHostId?: string;
  githubProject?: string;
  fileHash?: string;
  materialized: boolean;
  createdAt: number;
  updatedAt: number;
};

export type DreamConfig = {
  enabled: boolean;
  providerId: string;
  model: string;
  intervalMinutes: number;
};

export type BotDreamState = {
  lastDreamAt: number | null;
  lastDreamSummary: string | null;
  lastDreamError: string | null;
  processedThreadSeq: Record<string, number>;
};

type PersistedDreamSession = DreamSessionTarget & {
  expiresAt: number;
};

const CURRENT_STATE_SCHEMA_VERSION = 2;

type RuntimeState = {
  schemaVersion: number;
  threadBindings: Record<string, string>;
  lastViewed: Record<string, string>;
  lastUsedAt: Record<string, number>;
  pinnedBotIds: string[];
  settledBotIds: string[];
  settledThreads: Record<string, number>;
  threadOrder: Record<string, string[]>;
  specialThreads: Record<string, SpecialThreadDto>;
  dreamConfig: DreamConfig;
  dreamThreadId: string | null;
  legacyDreamThreadId: string | null;
  dreamState: Record<string, BotDreamState>;
  automatedThreads: Record<string, AutomatedThreadDefinition[]>;
  automatedThreadStates: Record<string, Record<string, AutomatedThreadRuntimeState>>;
  activeDreamSessions: Record<string, PersistedDreamSession>;
};

export const DEFAULT_DREAM_CONFIG: DreamConfig = {
  enabled: false,
  providerId: "",
  model: "",
  intervalMinutes: 60,
};

export type DreamSessionTarget = {
  botId: string;
  kind: BotKind;
  projectId?: string;
};

type PendingStart = {
  botId: string;
  kind: BotKind;
  projectId: string;
  createdAt: number;
};

function atomicWrite(filePath: string, content: string | Uint8Array): void {
  const tmp = `${filePath}.${randomUUID()}.tmp`;
  writeFileSync(tmp, content);
  try {
    renameSync(tmp, filePath);
  } catch (error) {
    try {
      unlinkSync(tmp);
    } catch {
      // ignore cleanup errors
    }
    throw error;
  }
}

export function resolveProjectPath(project: ProjectSummary): string {
  const defaultSource = project.sources?.find((source) => source.isDefault) ?? project.sources?.[0];
  return defaultSource?.path?.trim() || project.id;
}

export function resolveProjectHostId(project: ProjectSummary): string | undefined {
  const defaultSource = project.sources?.find((source) => source.isDefault) ?? project.sources?.[0];
  return defaultSource?.hostId || undefined;
}

export function defaultRootDir(): string {
  return process.env.BB_PROJECT_BOTS_DIR?.trim() || join(homedir(), ".bb", "project-bots");
}

function assertSafeBotId(botId: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(botId)) {
    throw new Error(`Invalid bot ID: ${botId}`);
  }
}

function isValidIcon(value: unknown): value is ThreadBotIconId {
  return typeof value === "string" && (SPECIAL_THREAD_ICON_IDS as readonly string[]).includes(value);
}

function buildAvatar(fm: Partial<BotFrontmatter>, fallback: BotAvatar): BotAvatar {
  return {
    color: isValidColor(fm.color) ? fm.color : fallback.color,
    shape: isValidShape(fm.shape) ? fm.shape : fallback.shape,
    expression: isValidExpression(fm.expression) ? fm.expression : fallback.expression,
    motion: isValidMotion(fm.motion) ? fm.motion : fallback.motion,
    ...(isAvatarImageName(fm.avatarImage) ? { image: fm.avatarImage } : {}),
  };
}

function cleanOptionalText(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function deterministicThreadBotId(threadId: string): string {
  const hash = createHash("sha256").update(threadId, "utf8").digest("hex").slice(0, 10);
  return `thrbot_${hash}`;
}

export function dreamBotIdForRoot(rootBotId: string): string {
  const hash = createHash("sha256").update(`dream:${rootBotId}`, "utf8").digest("hex").slice(0, 10);
  return `dreambot_${hash}`;
}

export function createBotStore(rootDir: string = defaultRootDir()) {
  const coordinatorsRoot = join(rootDir, "coordinators");
  const avatarsRoot = join(rootDir, "avatars");
  const legacyUnaffiliatedRoot = join(rootDir, "unaffiliated");
  const threadsRoot = join(rootDir, "threads");
  const statePath = join(rootDir, ".state.json");
  const v1BackupPath = join(rootDir, ".state.v1.bak.json");
  const v2BackupPath = join(rootDir, ".state.v2.bak.json");
  const pendingStarts = new Map<string, PendingStart>();
  const pendingDreams = new Map<string, DreamSessionTarget & { createdAt: number }>();
  const dreamSessions = new Map<string, PersistedDreamSession>();
  let stagedCompose: { botId: string; projectId: string; expiresAt: number } | null = null;

  function ensureDirs(): void {
    mkdirSync(rootDir, { recursive: true });
    mkdirSync(coordinatorsRoot, { recursive: true });
    mkdirSync(threadsRoot, { recursive: true });
  }

  function emptyState(): RuntimeState {
    return {
      schemaVersion: CURRENT_STATE_SCHEMA_VERSION,
      threadBindings: {},
      lastViewed: {},
      lastUsedAt: {},
      pinnedBotIds: [],
      settledBotIds: [],
      settledThreads: {},
      threadOrder: {},
      specialThreads: {},
      dreamConfig: { ...DEFAULT_DREAM_CONFIG },
      dreamThreadId: null,
      legacyDreamThreadId: null,
      dreamState: {},
      automatedThreads: {},
      automatedThreadStates: {},
      activeDreamSessions: {},
    };
  }

  function loadState(): RuntimeState {
    if (!existsSync(statePath)) return emptyState();
    try {
      const parsed = JSON.parse(readFileSync(statePath, "utf8")) as Partial<RuntimeState>;
      const dc = parsed.dreamConfig;
      const rawThreadOrder =
        parsed.threadOrder && typeof parsed.threadOrder === "object" && !Array.isArray(parsed.threadOrder)
          ? parsed.threadOrder
          : {};
      const cleanThreadOrder: Record<string, string[]> = {};
      for (const [botId, ids] of Object.entries(rawThreadOrder)) {
        if (!Array.isArray(ids)) continue;
        const validIds = ids.filter((x): x is string => typeof x === "string" && x.trim().length > 0);
        if (validIds.length > 0) cleanThreadOrder[botId] = [...new Set(validIds)];
      }

      const rawSpecials =
        parsed.specialThreads && typeof parsed.specialThreads === "object" && !Array.isArray(parsed.specialThreads)
          ? parsed.specialThreads
          : {};
      const cleanSpecials: Record<string, SpecialThreadDto> = {};
      for (const [threadId, value] of Object.entries(rawSpecials)) {
        const res = specialThreadSchema.safeParse(value);
        if (res.success && res.data.threadId === threadId) {
          cleanSpecials[threadId] = res.data;
        }
      }

      const cleanAutomatedThreads: Record<string, AutomatedThreadDefinition[]> = {};
      const rawAutoThreads =
        parsed.automatedThreads && typeof parsed.automatedThreads === "object"
          ? (parsed.automatedThreads as Record<string, unknown>)
          : {};
      for (const [projectId, defs] of Object.entries(rawAutoThreads)) {
        if (!Array.isArray(defs)) continue;
        const validDefs: AutomatedThreadDefinition[] = [];
        for (const item of defs) {
          const res = automatedThreadDefinitionSchema.safeParse(item);
          if (res.success) validDefs.push(res.data);
        }
        if (validDefs.length > 0) cleanAutomatedThreads[projectId] = validDefs;
      }

      const cleanAutomatedStates: Record<string, Record<string, AutomatedThreadRuntimeState>> = {};
      const rawAutoStates =
        parsed.automatedThreadStates && typeof parsed.automatedThreadStates === "object"
          ? (parsed.automatedThreadStates as Record<string, unknown>)
          : {};
      for (const [projectId, byDef] of Object.entries(rawAutoStates)) {
        if (!byDef || typeof byDef !== "object") continue;
        const projectMap: Record<string, AutomatedThreadRuntimeState> = {};
        for (const [defId, rawSt] of Object.entries(byDef as Record<string, unknown>)) {
          if (!rawSt || typeof rawSt !== "object") continue;
          const st = rawSt as Partial<AutomatedThreadRuntimeState>;
          projectMap[defId] = {
            threadId: typeof st.threadId === "string" && st.threadId ? st.threadId : null,
            enabledAt: typeof st.enabledAt === "number" ? st.enabledAt : null,
            lastSuccessAt: typeof st.lastSuccessAt === "number" ? st.lastSuccessAt : null,
            lastAttemptAt: typeof st.lastAttemptAt === "number" ? st.lastAttemptAt : null,
            lastWindowKey: typeof st.lastWindowKey === "string" ? st.lastWindowKey : null,
            lastSummary: typeof st.lastSummary === "string" ? st.lastSummary : null,
            lastError: typeof st.lastError === "string" ? st.lastError : null,
            consecutiveFailures:
              typeof st.consecutiveFailures === "number" && st.consecutiveFailures >= 0
                ? Math.floor(st.consecutiveFailures)
                : 0,
            backoffUntil: typeof st.backoffUntil === "number" ? st.backoffUntil : null,
            inFlight:
              st.inFlight &&
              typeof st.inFlight === "object" &&
              typeof st.inFlight.runId === "string" &&
              typeof st.inFlight.startedAt === "number" &&
              typeof st.inFlight.leaseExpiresAt === "number"
                ? {
                    runId: st.inFlight.runId,
                    startedAt: st.inFlight.startedAt,
                    leaseExpiresAt: st.inFlight.leaseExpiresAt,
                  }
                : null,
            processedThreadSeq:
              st.processedThreadSeq && typeof st.processedThreadSeq === "object"
                ? Object.fromEntries(
                    Object.entries(st.processedThreadSeq).filter(
                      (e): e is [string, number] => typeof e[1] === "number" && Number.isFinite(e[1]),
                    ),
                  )
                : {},
          };
        }
        cleanAutomatedStates[projectId] = projectMap;
      }

      const cleanActiveDreamSessions: Record<string, PersistedDreamSession> = {};
      const rawSessions =
        parsed.activeDreamSessions && typeof parsed.activeDreamSessions === "object"
          ? (parsed.activeDreamSessions as Record<string, unknown>)
          : {};
      const now = Date.now();
      for (const [threadId, rawSess] of Object.entries(rawSessions)) {
        if (!rawSess || typeof rawSess !== "object") continue;
        const s = rawSess as Partial<PersistedDreamSession>;
        if (
          typeof s.botId === "string" &&
          (s.kind === "coordinator" || s.kind === "project" || s.kind === "thread") &&
          typeof s.expiresAt === "number" &&
          s.expiresAt > now
        ) {
          cleanActiveDreamSessions[threadId] = {
            botId: s.botId,
            kind: s.kind,
            ...(typeof s.projectId === "string" ? { projectId: s.projectId } : {}),
            expiresAt: s.expiresAt,
          };
        }
      }

      return {
        schemaVersion: typeof parsed.schemaVersion === "number" ? parsed.schemaVersion : 1,
        threadBindings: parsed.threadBindings && typeof parsed.threadBindings === "object" ? parsed.threadBindings : {},
        lastViewed: parsed.lastViewed && typeof parsed.lastViewed === "object" ? parsed.lastViewed : {},
        lastUsedAt: parsed.lastUsedAt && typeof parsed.lastUsedAt === "object" ? parsed.lastUsedAt : {},
        pinnedBotIds: Array.isArray(parsed.pinnedBotIds) ? parsed.pinnedBotIds.filter((x): x is string => typeof x === "string") : [],
        settledBotIds: Array.isArray(parsed.settledBotIds) ? parsed.settledBotIds.filter((x): x is string => typeof x === "string") : [],
        settledThreads: parsed.settledThreads && typeof parsed.settledThreads === "object" ? parsed.settledThreads : {},
        threadOrder: cleanThreadOrder,
        specialThreads: cleanSpecials,
        dreamConfig: {
          enabled: Boolean(dc?.enabled),
          providerId: typeof dc?.providerId === "string" ? dc.providerId : "",
          model: typeof dc?.model === "string" ? dc.model : "",
          intervalMinutes: typeof dc?.intervalMinutes === "number" && dc.intervalMinutes >= 5 ? dc.intervalMinutes : 60,
        },
        dreamThreadId: typeof parsed.dreamThreadId === "string" && parsed.dreamThreadId ? parsed.dreamThreadId : null,
        legacyDreamThreadId:
          typeof parsed.legacyDreamThreadId === "string" && parsed.legacyDreamThreadId
            ? parsed.legacyDreamThreadId
            : null,
        dreamState: parsed.dreamState && typeof parsed.dreamState === "object" ? parsed.dreamState : {},
        automatedThreads: cleanAutomatedThreads,
        automatedThreadStates: cleanAutomatedStates,
        activeDreamSessions: cleanActiveDreamSessions,
      };
    } catch {
      return emptyState();
    }
  }

  function saveState(state: RuntimeState): void {
    ensureDirs();
    atomicWrite(statePath, `${JSON.stringify(state, null, 2)}\n`);
  }

  // --- Custom avatar pictures (<rootDir>/avatars/<content hash>.<ext>) ---

  function saveAvatarImage(bytes: Uint8Array): string {
    if (bytes.length > AVATAR_IMAGE_MAX_BYTES) {
      throw new Error(`Avatar pictures can be at most ${AVATAR_IMAGE_MAX_BYTES / 1024} KB.`);
    }
    const extension = avatarImageExtension(bytes);
    if (!extension) throw new Error("Avatar pictures must be PNG or WebP.");
    const name = `${createHash("sha256").update(bytes).digest("hex").slice(0, 32)}.${extension}`;
    const filePath = join(avatarsRoot, name);
    if (!existsSync(filePath)) {
      mkdirSync(avatarsRoot, { recursive: true });
      atomicWrite(filePath, bytes);
    }
    return name;
  }

  function readAvatarImage(name: string): Uint8Array<ArrayBuffer> | null {
    if (!isAvatarImageName(name)) return null;
    const filePath = join(avatarsRoot, name);
    return existsSync(filePath) ? new Uint8Array(readFileSync(filePath)) : null;
  }

  // --- Project Bots (<rootDir>/<hash6>.md) ---

  function projectBotFilePath(projectPath: string): { fileHash: string; filePath: string } {
    const fileHash = projectBotHash(projectPath);
    return { fileHash, filePath: join(rootDir, `${fileHash}.md`) };
  }

  function buildProjectFrontmatter(project: ProjectSummary, projectPath: string, now: number): BotFrontmatter {
    const avatar = deterministicAvatar(projectPath);
    return {
      id: projectBotIdForPath(projectPath),
      kind: "project",
      projectId: project.id,
      projectPath,
      name: project.name,
      role: "Project Bot",
      childThreads: true,
      dream: "off",
      color: avatar.color,
      shape: avatar.shape,
      expression: avatar.expression,
      motion: avatar.motion,
      soul: defaultProjectSoul(project.name),
      createdAt: now,
      updatedAt: now,
    };
  }

  function readProjectBot(project: ProjectSummary): BotRecord {
    const projectPath = resolveProjectPath(project);
    const projectHostId = resolveProjectHostId(project);
    const { fileHash, filePath } = projectBotFilePath(projectPath);
    const fallbackAvatar = deterministicAvatar(projectPath);
    const defaultId = projectBotIdForPath(projectPath);

    if (!existsSync(filePath)) {
      return {
        id: defaultId,
        kind: "project",
        name: project.name,
        role: "Project Bot",
        childThreads: true,
        dream: "off",
        avatar: fallbackAvatar,
        soul: defaultProjectSoul(project.name),
        memory: DEFAULT_MEMORY_TEMPLATE,
        filePath,
        projectId: project.id,
        projectPath,
        ...(projectHostId ? { projectHostId } : {}),
        fileHash,
        materialized: false,
        createdAt: 0,
        updatedAt: 0,
      };
    }

    const parsed = parseBotMarkdown(readFileSync(filePath, "utf8"));
    const fm = parsed.frontmatter;
    const parentId = cleanOptionalText(fm.parentId);
    const exportText = cleanOptionalText(fm.export);
    const githubProject = cleanOptionalText(fm.githubProject);
    return {
      id: typeof fm.id === "string" && fm.id ? fm.id : defaultId,
      kind: "project",
      name: typeof fm.name === "string" && fm.name.trim() ? fm.name.trim() : project.name,
      role: typeof fm.role === "string" ? fm.role : "Project Bot",
      ...(parentId ? { parentId } : {}),
      childThreads: typeof fm.childThreads === "boolean" ? fm.childThreads : true,
      dream: fm.dream === "on" ? "on" : "off",
      ...(exportText ? { export: exportText } : {}),
      ...(githubProject ? { githubProject } : {}),
      avatar: buildAvatar(fm, fallbackAvatar),
      soul: typeof fm.soul === "string" ? fm.soul : defaultProjectSoul(project.name),
      memory: parsed.body || DEFAULT_MEMORY_TEMPLATE,
      filePath,
      projectId: project.id,
      projectPath,
      ...(projectHostId ? { projectHostId } : {}),
      fileHash,
      materialized: true,
      createdAt: typeof fm.createdAt === "number" ? fm.createdAt : 0,
      updatedAt: typeof fm.updatedAt === "number" ? fm.updatedAt : 0,
    };
  }

  function ensureProjectBot(project: ProjectSummary): { bot: BotRecord; created: boolean } {
    ensureDirs();
    const projectPath = resolveProjectPath(project);
    const { filePath } = projectBotFilePath(projectPath);
    if (existsSync(filePath)) {
      return { bot: readProjectBot(project), created: false };
    }
    const now = Date.now();
    const fm = buildProjectFrontmatter(project, projectPath, now);
    atomicWrite(filePath, serializeBotMarkdown(fm, DEFAULT_MEMORY_TEMPLATE));
    return { bot: readProjectBot(project), created: true };
  }

  function updateProjectBot(
    project: ProjectSummary,
    patch: {
      name?: string;
      role?: string;
      avatar?: BotAvatar;
      soul?: string;
      memory?: string;
      parentId?: string | null;
      childThreads?: boolean;
      dream?: BotDreamMode;
      export?: string | null;
      githubProject?: string | null;
    },
  ): BotRecord {
    const { bot } = ensureProjectBot(project);
    const now = Math.max(Date.now(), bot.updatedAt + 1);
    const nextParentId =
      patch.parentId === null
        ? undefined
        : patch.parentId !== undefined
          ? cleanOptionalText(patch.parentId)
          : bot.parentId;
    const nextExport =
      patch.export === null
        ? undefined
        : patch.export !== undefined
          ? cleanOptionalText(patch.export)
          : bot.export;
    const nextGithubProject =
      patch.githubProject === null
        ? undefined
        : patch.githubProject !== undefined
          ? cleanOptionalText(patch.githubProject)
          : bot.githubProject;
    const nextFm: BotFrontmatter = {
      id: bot.id,
      kind: "project",
      projectId: project.id,
      projectPath: bot.projectPath,
      ...(nextGithubProject ? { githubProject: nextGithubProject } : {}),
      name: patch.name !== undefined ? patch.name.trim() || bot.name : bot.name,
      role: patch.role !== undefined ? patch.role.trim() : bot.role,
      ...(nextParentId ? { parentId: nextParentId } : {}),
      childThreads: patch.childThreads !== undefined ? patch.childThreads : (bot.childThreads ?? true),
      dream: patch.dream !== undefined ? patch.dream : (bot.dream ?? "off"),
      ...(nextExport ? { export: nextExport } : {}),
      color: patch.avatar?.color ?? bot.avatar.color,
      shape: patch.avatar?.shape ?? bot.avatar.shape,
      expression: patch.avatar?.expression ?? bot.avatar.expression,
      motion: patch.avatar?.motion ?? bot.avatar.motion,
      avatarImage: (patch.avatar ?? bot.avatar).image,
      soul: patch.soul !== undefined ? patch.soul : bot.soul,
      createdAt: bot.createdAt || now,
      updatedAt: now,
    };
    const nextBody = patch.memory !== undefined ? patch.memory : bot.memory;
    atomicWrite(bot.filePath, serializeBotMarkdown(nextFm, nextBody));
    return readProjectBot(project);
  }

  // --- Coordinator Bots (<rootDir>/coordinators/<id>/bot.md + legacy unaffiliated/<id>/bot.md) ---

  function locateCoordinatorDir(botId: string): string | null {
    assertSafeBotId(botId);
    const primary = join(coordinatorsRoot, botId);
    if (existsSync(join(primary, "bot.md"))) return primary;
    const legacy = join(legacyUnaffiliatedRoot, botId);
    if (existsSync(join(legacy, "bot.md"))) return legacy;
    return null;
  }

  function readCoordinatorBot(botId: string): BotRecord | null {
    const dir = locateCoordinatorDir(botId);
    if (!dir) return null;
    const botFile = join(dir, "bot.md");
    const parsed = parseBotMarkdown(readFileSync(botFile, "utf8"));
    const fm = parsed.frontmatter;
    const fallbackAvatar = deterministicAvatar(botId);
    const name = typeof fm.name === "string" && fm.name.trim() ? fm.name.trim() : botId;
    const role = typeof fm.role === "string" ? fm.role : "Coordinator";
    const exportText = cleanOptionalText(fm.export);
    const githubProject = cleanOptionalText(fm.githubProject);
    return {
      id: typeof fm.id === "string" && fm.id ? fm.id : botId,
      kind: "coordinator",
      name,
      role,
      childThreads: typeof fm.childThreads === "boolean" ? fm.childThreads : true,
      dream: fm.dream === "on" ? "on" : "off",
      ...(exportText ? { export: exportText } : {}),
      ...(githubProject ? { githubProject } : {}),
      avatar: buildAvatar(fm, fallbackAvatar),
      soul: typeof fm.soul === "string" ? fm.soul : defaultCoordinatorSoul(name, role),
      memory: parsed.body || DEFAULT_MEMORY_TEMPLATE,
      filePath: botFile,
      directoryPath: dir,
      materialized: true,
      createdAt: typeof fm.createdAt === "number" ? fm.createdAt : 0,
      updatedAt: typeof fm.updatedAt === "number" ? fm.updatedAt : 0,
    };
  }

  function listCoordinatorBots(): BotRecord[] {
    const seen = new Set<string>();
    const bots: BotRecord[] = [];
    for (const dirRoot of [coordinatorsRoot, legacyUnaffiliatedRoot]) {
      if (!existsSync(dirRoot)) continue;
      for (const entry of readdirSync(dirRoot, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(entry.name)) continue;
        if (seen.has(entry.name)) continue;
        const bot = readCoordinatorBot(entry.name);
        if (bot) {
          seen.add(entry.name);
          bots.push(bot);
        }
      }
    }
    return bots.sort((a, b) => a.createdAt - b.createdAt || a.name.localeCompare(b.name));
  }

  function createCoordinatorBot(input: {
    name: string;
    role: string;
    avatar: BotAvatar;
    soul?: string;
    memory?: string;
    childThreads?: boolean;
    dream?: BotDreamMode;
    export?: string;
    githubProject?: string;
  }): BotRecord {
    ensureDirs();
    const id = `bot_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    const dir = join(coordinatorsRoot, id);
    mkdirSync(dir, { recursive: true });
    const now = Date.now();
    const name = input.name.trim();
    const role = input.role.trim();
    const exportText = cleanOptionalText(input.export);
    const githubProject = cleanOptionalText(input.githubProject);
    const fm: BotFrontmatter = {
      id,
      kind: "coordinator",
      name,
      role,
      childThreads: input.childThreads ?? true,
      dream: input.dream ?? "off",
      ...(exportText ? { export: exportText } : {}),
      ...(githubProject ? { githubProject } : {}),
      color: input.avatar.color,
      shape: input.avatar.shape,
      expression: input.avatar.expression,
      motion: input.avatar.motion,
      avatarImage: input.avatar.image,
      soul: input.soul?.trim() ? input.soul : defaultCoordinatorSoul(name, role),
      createdAt: now,
      updatedAt: now,
    };
    const memory = input.memory?.trim() ? input.memory : DEFAULT_MEMORY_TEMPLATE;
    atomicWrite(join(dir, "bot.md"), serializeBotMarkdown(fm, memory));
    return readCoordinatorBot(id)!;
  }

  function updateCoordinatorBot(
    botId: string,
    patch: {
      name?: string;
      role?: string;
      avatar?: BotAvatar;
      soul?: string;
      memory?: string;
      childThreads?: boolean;
      dream?: BotDreamMode;
      export?: string | null;
      githubProject?: string | null;
    },
  ): BotRecord {
    const existing = readCoordinatorBot(botId);
    if (!existing) throw new Error(`Coordinator bot ${botId} not found.`);
    const now = Math.max(Date.now(), existing.updatedAt + 1);
    const nextExport =
      patch.export === null
        ? undefined
        : patch.export !== undefined
          ? cleanOptionalText(patch.export)
          : existing.export;
    const nextGithubProject =
      patch.githubProject === null
        ? undefined
        : patch.githubProject !== undefined
          ? cleanOptionalText(patch.githubProject)
          : existing.githubProject;
    const nextFm: BotFrontmatter = {
      id: existing.id,
      kind: "coordinator",
      name: patch.name !== undefined ? patch.name.trim() || existing.name : existing.name,
      role: patch.role !== undefined ? patch.role.trim() : existing.role,
      childThreads: patch.childThreads !== undefined ? patch.childThreads : (existing.childThreads ?? true),
      dream: patch.dream !== undefined ? patch.dream : (existing.dream ?? "off"),
      ...(nextExport ? { export: nextExport } : {}),
      ...(nextGithubProject ? { githubProject: nextGithubProject } : {}),
      color: patch.avatar?.color ?? existing.avatar.color,
      shape: patch.avatar?.shape ?? existing.avatar.shape,
      expression: patch.avatar?.expression ?? existing.avatar.expression,
      motion: patch.avatar?.motion ?? existing.avatar.motion,
      avatarImage: (patch.avatar ?? existing.avatar).image,
      soul: patch.soul !== undefined ? patch.soul : existing.soul,
      createdAt: existing.createdAt || now,
      updatedAt: now,
    };
    const nextBody = patch.memory !== undefined ? patch.memory : existing.memory;
    atomicWrite(existing.filePath, serializeBotMarkdown(nextFm, nextBody));
    return readCoordinatorBot(botId)!;
  }

  function cleanupBotRuntimeState(botId: string): void {
    const state = loadState();
    let changed = false;
    for (const [threadId, boundBotId] of Object.entries(state.threadBindings)) {
      if (boundBotId === botId) {
        delete state.threadBindings[threadId];
        changed = true;
      }
    }
    if (state.lastViewed[botId]) {
      delete state.lastViewed[botId];
      changed = true;
    }
    if (state.lastUsedAt[botId]) {
      delete state.lastUsedAt[botId];
      changed = true;
    }
    if (state.pinnedBotIds.includes(botId)) {
      state.pinnedBotIds = state.pinnedBotIds.filter((id) => id !== botId);
      changed = true;
    }
    if (state.settledBotIds.includes(botId)) {
      state.settledBotIds = state.settledBotIds.filter((id) => id !== botId);
      changed = true;
    }
    if (state.threadOrder[botId]) {
      delete state.threadOrder[botId];
      changed = true;
    }
    if (state.dreamState[botId]) {
      delete state.dreamState[botId];
      changed = true;
    }
    if (changed) saveState(state);
  }

  function deleteCoordinatorBot(botId: string): void {
    const dir = locateCoordinatorDir(botId);
    if (dir && existsSync(dir)) {
      rmSync(dir, { recursive: true, force: true });
    }
    // Detach any project bots that had this coordinator as parentId
    if (existsSync(rootDir)) {
      for (const entry of readdirSync(rootDir, { withFileTypes: true })) {
        if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
        const fp = join(rootDir, entry.name);
        try {
          const parsed = parseBotMarkdown(readFileSync(fp, "utf8"));
          if (parsed.frontmatter.parentId === botId && parsed.frontmatter.id) {
            const fm = { ...parsed.frontmatter } as BotFrontmatter;
            delete fm.parentId;
            fm.updatedAt = Date.now();
            atomicWrite(fp, serializeBotMarkdown(fm, parsed.body));
          }
        } catch {
          // ignore unreadable files
        }
      }
    }
    // Delete its Dream bot if any
    const dreamBot = findDreamBotForRoot(botId);
    if (dreamBot) deleteThreadBot(dreamBot.id);
    cleanupBotRuntimeState(botId);
  }

  // --- Thread Bots (<rootDir>/threads/<id>.md) ---

  function threadBotFilePath(botId: string): string {
    assertSafeBotId(botId);
    return join(threadsRoot, `${botId}.md`);
  }

  function readThreadBot(botId: string): BotRecord | null {
    const filePath = threadBotFilePath(botId);
    if (!existsSync(filePath)) return null;
    const parsed = parseBotMarkdown(readFileSync(filePath, "utf8"));
    const fm = parsed.frontmatter;
    const isDream = fm.systemRole === "dream";
    const fallbackAvatar = isDream ? DREAM_AVATAR : deterministicAvatar(botId);
    const name = typeof fm.name === "string" && fm.name.trim() ? fm.name.trim() : botId;
    const role = typeof fm.role === "string" && fm.role.trim() ? fm.role.trim() : name;
    const parentId = cleanOptionalText(fm.parentId);
    const threadId = cleanOptionalText(fm.threadId);
    const exportText = isDream ? undefined : cleanOptionalText(fm.export);
    const githubProject = cleanOptionalText(fm.githubProject);
    return {
      id: typeof fm.id === "string" && fm.id ? fm.id : botId,
      kind: "thread",
      name,
      role,
      ...(parentId ? { parentId } : {}),
      ...(threadId ? { threadId } : {}),
      childThreads: typeof fm.childThreads === "boolean" ? fm.childThreads : defaultChildThreadsForKind("thread"),
      dream: isDream ? "off" : fm.dream === "on" ? "on" : "off",
      ...(exportText ? { export: exportText } : {}),
      ...(githubProject ? { githubProject } : {}),
      ...(isDream ? { systemRole: "dream" as const } : {}),
      ...(fm.archived === true ? { archived: true } : {}),
      ...(isValidIcon(fm.icon) ? { icon: fm.icon } : {}),
      avatar: buildAvatar(fm, fallbackAvatar),
      soul: typeof fm.soul === "string" ? fm.soul : defaultThreadBotSoul(name, role),
      memory: parsed.body || DEFAULT_MEMORY_TEMPLATE,
      filePath,
      ...(typeof fm.projectId === "string" && fm.projectId ? { projectId: fm.projectId } : {}),
      ...(typeof fm.projectPath === "string" && fm.projectPath ? { projectPath: fm.projectPath } : {}),
      materialized: true,
      createdAt: typeof fm.createdAt === "number" ? fm.createdAt : 0,
      updatedAt: typeof fm.updatedAt === "number" ? fm.updatedAt : 0,
    };
  }

  function listThreadBots(options?: { includeArchived?: boolean; includeDream?: boolean }): BotRecord[] {
    if (!existsSync(threadsRoot)) return [];
    const includeArchived = options?.includeArchived ?? false;
    const includeDream = options?.includeDream ?? true;
    const bots: BotRecord[] = [];
    for (const entry of readdirSync(threadsRoot, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
      const id = entry.name.slice(0, -3);
      if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(id)) continue;
      const bot = readThreadBot(id);
      if (!bot) continue;
      if (!includeArchived && bot.archived) continue;
      if (!includeDream && bot.systemRole === "dream") continue;
      bots.push(bot);
    }
    return bots.sort((a, b) => a.createdAt - b.createdAt || a.name.localeCompare(b.name));
  }

  function listThreadBotsForParent(
    parentId: string,
    options?: { includeArchived?: boolean; includeDream?: boolean },
  ): BotRecord[] {
    return listThreadBots(options).filter((b) => b.parentId === parentId);
  }

  function findThreadBotByThreadId(threadId: string, includeArchived = true): BotRecord | null {
    return listThreadBots({ includeArchived, includeDream: true }).find((b) => b.threadId === threadId) ?? null;
  }

  function findDreamBotForRoot(rootBotId: string): BotRecord | null {
    return (
      listThreadBots({ includeArchived: true, includeDream: true }).find(
        (b) => b.parentId === rootBotId && b.systemRole === "dream",
      ) ?? null
    );
  }

  function createThreadBot(input: {
    id?: string;
    parentId: string;
    threadId: string;
    name: string;
    role?: string;
    icon?: ThreadBotIconId;
    avatar?: BotAvatar;
    soul?: string;
    memory?: string;
    childThreads?: boolean;
    dream?: BotDreamMode;
    export?: string;
    projectId?: string;
    projectPath?: string;
    githubProject?: string;
  }): BotRecord {
    ensureDirs();
    const trimmedName = input.name.trim();
    const trimmedRole = (input.role ?? trimmedName).trim() || trimmedName;
    const lowerName = trimmedName.toLowerCase();
    const duplicate = listThreadBotsForParent(input.parentId, { includeArchived: false, includeDream: false }).find(
      (b) =>
        b.threadId !== input.threadId &&
        (b.name.toLowerCase() === lowerName || b.role.toLowerCase() === lowerName),
    );
    if (duplicate) {
      throw new Error(
        `A thread bot named "${duplicate.name}" (${duplicate.id}) already exists under this bot. Pick a unique name.`,
      );
    }

    const existingByThread = findThreadBotByThreadId(input.threadId, true);
    const id = input.id ?? existingByThread?.id ?? deterministicThreadBotId(input.threadId);
    const now = Date.now();
    const avatar = input.avatar ?? deterministicAvatar(input.threadId);
    const exportText = cleanOptionalText(input.export);
    const githubProject = cleanOptionalText(input.githubProject);
    const fm: BotFrontmatter = {
      id,
      kind: "thread",
      parentId: input.parentId,
      threadId: input.threadId,
      ...(input.projectId ? { projectId: input.projectId } : {}),
      ...(input.projectPath ? { projectPath: input.projectPath } : {}),
      ...(githubProject ? { githubProject } : {}),
      name: trimmedName,
      role: trimmedRole,
      childThreads: input.childThreads ?? false,
      dream: input.dream ?? "off",
      ...(exportText ? { export: exportText } : {}),
      ...(input.icon ? { icon: input.icon } : {}),
      color: avatar.color,
      shape: avatar.shape,
      expression: avatar.expression,
      motion: avatar.motion,
      avatarImage: avatar.image,
      soul: input.soul?.trim() ? input.soul : defaultThreadBotSoul(trimmedName, trimmedRole),
      createdAt: existingByThread?.createdAt ?? now,
      updatedAt: now,
    };
    const memory = input.memory?.trim() ? input.memory : existingByThread?.memory || DEFAULT_MEMORY_TEMPLATE;
    atomicWrite(threadBotFilePath(id), serializeBotMarkdown(fm, memory));

    // Bind thread to this bot and un-settle it
    const state = loadState();
    state.threadBindings[input.threadId] = id;
    delete state.settledThreads[input.threadId];
    saveState(state);

    return readThreadBot(id)!;
  }

  function upsertDreamBot(input: { rootBotId: string; rootName: string; threadId: string }): BotRecord {
    ensureDirs();
    const existing = findDreamBotForRoot(input.rootBotId);
    const id = existing?.id ?? dreamBotIdForRoot(input.rootBotId);
    const now = Date.now();
    const fm: BotFrontmatter = {
      id,
      kind: "thread",
      parentId: input.rootBotId,
      threadId: input.threadId,
      name: "Dream",
      role: "Dream",
      childThreads: false,
      dream: "off",
      systemRole: "dream",
      color: DREAM_AVATAR.color,
      shape: DREAM_AVATAR.shape,
      expression: DREAM_AVATAR.expression,
      motion: DREAM_AVATAR.motion,
      soul: existing?.soul || defaultDreamSoul(input.rootName),
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    const memory = existing?.memory || DEFAULT_MEMORY_TEMPLATE;
    atomicWrite(threadBotFilePath(id), serializeBotMarkdown(fm, memory));

    const state = loadState();
    state.threadBindings[input.threadId] = id;
    delete state.settledThreads[input.threadId];
    saveState(state);

    return readThreadBot(id)!;
  }

  function updateThreadBot(
    botId: string,
    patch: {
      name?: string;
      role?: string;
      avatar?: BotAvatar;
      soul?: string;
      memory?: string;
      childThreads?: boolean;
      dream?: BotDreamMode;
      export?: string | null;
      icon?: ThreadBotIconId | null;
      archived?: boolean;
      threadId?: string;
      githubProject?: string | null;
    },
  ): BotRecord {
    const existing = readThreadBot(botId);
    if (!existing) throw new Error(`Thread bot ${botId} not found.`);
    const isDream = existing.systemRole === "dream";
    const nextName = patch.name !== undefined ? patch.name.trim() || existing.name : existing.name;
    const nextRole = patch.role !== undefined ? patch.role.trim() || nextName : existing.role;

    if (!isDream && existing.parentId && (patch.name !== undefined || patch.role !== undefined)) {
      const lower = nextName.toLowerCase();
      const duplicate = listThreadBotsForParent(existing.parentId, { includeArchived: false, includeDream: false }).find(
        (b) => b.id !== existing.id && (b.name.toLowerCase() === lower || b.role.toLowerCase() === lower),
      );
      if (duplicate) {
        throw new Error(
          `A thread bot named "${duplicate.name}" (${duplicate.id}) already exists under this bot. Pick a unique name.`,
        );
      }
    }

    const now = Math.max(Date.now(), existing.updatedAt + 1);
    const nextExport = isDream
      ? undefined
      : patch.export === null
        ? undefined
        : patch.export !== undefined
          ? cleanOptionalText(patch.export)
          : existing.export;
    const nextIcon =
      patch.icon === null ? undefined : patch.icon !== undefined ? patch.icon : existing.icon;
    const nextArchived = patch.archived !== undefined ? patch.archived : existing.archived;
    const nextGithubProject =
      patch.githubProject === null
        ? undefined
        : patch.githubProject !== undefined
          ? cleanOptionalText(patch.githubProject)
          : existing.githubProject;
    const nextFm: BotFrontmatter = {
      id: existing.id,
      kind: "thread",
      ...(existing.parentId ? { parentId: existing.parentId } : {}),
      ...(patch.threadId ?? existing.threadId ? { threadId: patch.threadId ?? existing.threadId } : {}),
      ...(existing.projectId ? { projectId: existing.projectId } : {}),
      ...(existing.projectPath ? { projectPath: existing.projectPath } : {}),
      ...(nextGithubProject ? { githubProject: nextGithubProject } : {}),
      name: nextName,
      role: nextRole,
      childThreads: isDream ? false : (patch.childThreads !== undefined ? patch.childThreads : (existing.childThreads ?? false)),
      dream: isDream ? "off" : (patch.dream !== undefined ? patch.dream : (existing.dream ?? "off")),
      ...(nextExport ? { export: nextExport } : {}),
      ...(isDream ? { systemRole: "dream" as const } : {}),
      ...(nextArchived ? { archived: true } : {}),
      ...(nextIcon ? { icon: nextIcon } : {}),
      color: patch.avatar?.color ?? existing.avatar.color,
      shape: patch.avatar?.shape ?? existing.avatar.shape,
      expression: patch.avatar?.expression ?? existing.avatar.expression,
      motion: patch.avatar?.motion ?? existing.avatar.motion,
      avatarImage: (patch.avatar ?? existing.avatar).image,
      soul: patch.soul !== undefined ? patch.soul : existing.soul,
      createdAt: existing.createdAt || now,
      updatedAt: now,
    };
    const nextBody = patch.memory !== undefined ? patch.memory : existing.memory;
    atomicWrite(existing.filePath, serializeBotMarkdown(nextFm, nextBody));
    return readThreadBot(botId)!;
  }

  function setThreadBotArchivedByThreadId(threadId: string, archived: boolean): boolean {
    const bot = findThreadBotByThreadId(threadId, true);
    if (!bot) return false;
    if (Boolean(bot.archived) === archived) return false;
    updateThreadBot(bot.id, { archived });
    return true;
  }

  function deleteThreadBot(botId: string): boolean {
    const existing = readThreadBot(botId);
    if (!existing) return false;
    if (existsSync(existing.filePath)) {
      rmSync(existing.filePath, { force: true });
    }
    cleanupBotRuntimeState(botId);
    return true;
  }

  // --- Unified Memory Operations ---

  function updateBotMemory(
    bot:
      | { kind: "project"; project: ProjectSummary }
      | { kind: "coordinator"; botId: string }
      | { kind: "thread"; botId: string },
    op: MemoryOperation,
  ): { bot: BotRecord; changed: boolean; summary: string } {
    if (bot.kind === "project") {
      const current = ensureProjectBot(bot.project).bot;
      const result = applyMemoryOperation(current.memory, op);
      if (!result.changed) return { bot: current, changed: false, summary: result.summary };
      const updated = updateProjectBot(bot.project, { memory: result.body });
      return { bot: updated, changed: true, summary: result.summary };
    }
    if (bot.kind === "thread") {
      const current = readThreadBot(bot.botId);
      if (!current) throw new Error(`Thread bot ${bot.botId} not found.`);
      const result = applyMemoryOperation(current.memory, op);
      if (!result.changed) return { bot: current, changed: false, summary: result.summary };
      const updated = updateThreadBot(bot.botId, { memory: result.body });
      return { bot: updated, changed: true, summary: result.summary };
    }
    const current = readCoordinatorBot(bot.botId);
    if (!current) throw new Error(`Coordinator bot ${bot.botId} not found.`);
    const result = applyMemoryOperation(current.memory, op);
    if (!result.changed) return { bot: current, changed: false, summary: result.summary };
    const updated = updateCoordinatorBot(bot.botId, { memory: result.body });
    return { bot: updated, changed: true, summary: result.summary };
  }

  // --- Idempotent v1 -> v2 Migration ---

  function migrateV1ToV2(): void {
    if (!existsSync(statePath)) return;
    const state = loadState();
    const specialEntries = Object.values(state.specialThreads);
    const hasLegacyDream = Boolean(state.dreamThreadId);
    if (specialEntries.length === 0 && !hasLegacyDream) return;

    ensureDirs();
    if (!existsSync(v1BackupPath)) {
      try {
        copyFileSync(statePath, v1BackupPath);
      } catch {
        // non-fatal
      }
    }

    let mutated = false;
    for (const special of specialEntries) {
      const existing = findThreadBotByThreadId(special.threadId, true);
      const id = existing?.id ?? deterministicThreadBotId(special.threadId);
      if (!existing) {
        const baseAvatar = deterministicAvatar(special.threadId);
        const avatar: BotAvatar = {
          ...baseAvatar,
          ...(special.color && isValidColor(special.color) ? { color: special.color } : {}),
        };
        const fm: BotFrontmatter = {
          id,
          kind: "thread",
          parentId: special.botId,
          threadId: special.threadId,
          name: special.name,
          role: special.name,
          childThreads: false,
          dream: "off",
          export: special.instruction,
          icon: special.icon,
          color: avatar.color,
          shape: avatar.shape,
          expression: avatar.expression,
          motion: avatar.motion,
          soul: special.rolePrompt?.trim() || defaultThreadBotSoul(special.name, special.name),
          createdAt: special.createdAt,
          updatedAt: special.updatedAt,
        };
        atomicWrite(threadBotFilePath(id), serializeBotMarkdown(fm, DEFAULT_MEMORY_TEMPLATE));
      }
      state.threadBindings[special.threadId] = id;
      delete state.settledThreads[special.threadId];
      delete state.specialThreads[special.threadId];
      mutated = true;
    }

    if (state.dreamThreadId) {
      if (!state.legacyDreamThreadId) {
        state.legacyDreamThreadId = state.dreamThreadId;
      }
      state.dreamThreadId = null;
      mutated = true;
    }

    if (mutated) saveState(state);
  }

  /**
   * Idempotent migration to schemaVersion 2 (per-project automated threads,
   * Dream & auto-create OFF by default including implicit legacy defaults).
   * Preserves all existing threads, dreamState history, memory files, and
   * any explicit per-project automated thread choices.
   */
  function migrateAutomatedDefaultsV2(): void {
    if (!existsSync(statePath)) return;
    const state = loadState();
    if (state.schemaVersion >= CURRENT_STATE_SCHEMA_VERSION) return;

    ensureDirs();
    if (!existsSync(v2BackupPath)) {
      try {
        copyFileSync(statePath, v2BackupPath);
      } catch {
        // non-fatal
      }
    }

    // Turn OFF legacy implicit global Dream auto-run while preserving provider/model defaults
    state.dreamConfig.enabled = false;
    state.schemaVersion = CURRENT_STATE_SCHEMA_VERSION;
    saveState(state);
  }

  // Run idempotent migrations immediately on store creation
  migrateV1ToV2();
  migrateAutomatedDefaultsV2();

  // --- Runtime State Helpers ---

  function bindThread(threadId: string, botId: string): boolean {
    const state = loadState();
    if (state.threadBindings[threadId] === botId) return false;
    state.threadBindings[threadId] = botId;
    saveState(state);
    return true;
  }

  function threadBinding(threadId: string): string | null {
    return loadState().threadBindings[threadId] ?? null;
  }

  function allBindings(): Array<{ threadId: string; botId: string }> {
    return Object.entries(loadState().threadBindings).map(([threadId, botId]) => ({ threadId, botId }));
  }

  function rememberViewed(botId: string, threadId: string): boolean {
    const state = loadState();
    const now = Date.now();
    const viewChanged = state.lastViewed[botId] !== threadId;
    state.lastViewed[botId] = threadId;
    state.lastUsedAt[botId] = Math.max(now, state.lastUsedAt[botId] ?? 0);
    saveState(state);
    return viewChanged;
  }

  function touchUsed(botId: string, at: number = Date.now()): void {
    const state = loadState();
    const prev = state.lastUsedAt[botId] ?? 0;
    const wasSettled = state.settledBotIds.includes(botId);
    if (at <= prev && !wasSettled) return;
    state.lastUsedAt[botId] = Math.max(at, prev);
    if (wasSettled) {
      state.settledBotIds = state.settledBotIds.filter((id) => id !== botId);
    }
    saveState(state);
  }

  function allLastUsedAt(): Array<{ botId: string; lastUsedAt: number }> {
    return Object.entries(loadState().lastUsedAt).map(([botId, lastUsedAt]) => ({ botId, lastUsedAt }));
  }

  function setPinned(botId: string, pinned: boolean): string[] {
    const state = loadState();
    const has = state.pinnedBotIds.includes(botId);
    if (pinned && !has) {
      state.pinnedBotIds = [...state.pinnedBotIds, botId];
      saveState(state);
    } else if (!pinned && has) {
      state.pinnedBotIds = state.pinnedBotIds.filter((id) => id !== botId);
      saveState(state);
    }
    return state.pinnedBotIds;
  }

  function pinnedBotIds(): string[] {
    return loadState().pinnedBotIds;
  }

  function setSettled(botId: string, settled: boolean): string[] {
    const state = loadState();
    const has = state.settledBotIds.includes(botId);
    if (settled && !has) {
      state.settledBotIds = [...state.settledBotIds, botId];
      state.pinnedBotIds = state.pinnedBotIds.filter((id) => id !== botId);
      saveState(state);
    } else if (!settled && has) {
      state.settledBotIds = state.settledBotIds.filter((id) => id !== botId);
      state.lastUsedAt[botId] = Math.max(Date.now(), state.lastUsedAt[botId] ?? 0);
      saveState(state);
    }
    return state.settledBotIds;
  }

  function settledBotIds(): string[] {
    return loadState().settledBotIds;
  }

  function setThreadSettled(threadId: string, settled: boolean): Array<{ threadId: string; settledAt: number }> {
    const state = loadState();
    if (settled) {
      state.settledThreads[threadId] = Date.now();
      saveState(state);
    } else if (state.settledThreads[threadId] !== undefined) {
      delete state.settledThreads[threadId];
      saveState(state);
    }
    return Object.entries(state.settledThreads).map(([id, settledAt]) => ({ threadId: id, settledAt }));
  }

  function allSettledThreads(): Array<{ threadId: string; settledAt: number }> {
    return Object.entries(loadState().settledThreads).map(([threadId, settledAt]) => ({ threadId, settledAt }));
  }

  function getDreamConfig(): DreamConfig {
    return loadState().dreamConfig;
  }

  function getLegacyDreamThreadId(): string | null {
    return loadState().legacyDreamThreadId;
  }

  function clearLegacyDreamThreadId(): void {
    const state = loadState();
    if (!state.legacyDreamThreadId) return;
    state.legacyDreamThreadId = null;
    saveState(state);
  }

  function setDreamConfig(config: DreamConfig): DreamConfig {
    const state = loadState();
    state.dreamConfig = {
      enabled: Boolean(config.enabled),
      providerId: config.providerId.trim(),
      model: config.model.trim(),
      intervalMinutes: Math.max(5, Math.min(1440, Math.round(config.intervalMinutes || 60))),
    };
    saveState(state);
    return state.dreamConfig;
  }

  function getDreamState(botId: string): BotDreamState {
    const existing = loadState().dreamState[botId];
    if (existing) return existing;
    return { lastDreamAt: null, lastDreamSummary: null, lastDreamError: null, processedThreadSeq: {} };
  }

  function allDreamStates(): Array<{ botId: string; lastDreamAt: number | null; lastDreamSummary: string | null; lastDreamError: string | null }> {
    return Object.entries(loadState().dreamState).map(([botId, s]) => ({
      botId,
      lastDreamAt: s.lastDreamAt ?? null,
      lastDreamSummary: s.lastDreamSummary ?? null,
      lastDreamError: s.lastDreamError ?? null,
    }));
  }

  function updateDreamState(botId: string, patch: Partial<BotDreamState>): BotDreamState {
    const state = loadState();
    const prev: BotDreamState = state.dreamState[botId] ?? {
      lastDreamAt: null,
      lastDreamSummary: null,
      lastDreamError: null,
      processedThreadSeq: {},
    };
    const next: BotDreamState = {
      lastDreamAt: patch.lastDreamAt !== undefined ? patch.lastDreamAt : prev.lastDreamAt,
      lastDreamSummary: patch.lastDreamSummary !== undefined ? patch.lastDreamSummary : prev.lastDreamSummary,
      lastDreamError: patch.lastDreamError !== undefined ? patch.lastDreamError : prev.lastDreamError,
      processedThreadSeq: patch.processedThreadSeq
        ? { ...prev.processedThreadSeq, ...patch.processedThreadSeq }
        : prev.processedThreadSeq,
    };
    state.dreamState[botId] = next;
    saveState(state);
    return next;
  }

  function registerDreamSession(threadId: string, target: DreamSessionTarget, ttlMs = 15 * 60_000): void {
    const entry: PersistedDreamSession = {
      ...target,
      expiresAt: Date.now() + ttlMs,
    };
    dreamSessions.set(threadId, entry);
    const state = loadState();
    state.activeDreamSessions[threadId] = entry;
    saveState(state);
  }

  function getDreamSession(threadId: string): DreamSessionTarget | null {
    const now = Date.now();
    const mem = dreamSessions.get(threadId);
    if (mem) {
      if (mem.expiresAt > now) {
        return {
          botId: mem.botId,
          kind: mem.kind,
          ...(mem.projectId ? { projectId: mem.projectId } : {}),
        };
      }
      dreamSessions.delete(threadId);
    }
    const persisted = loadState().activeDreamSessions[threadId];
    if (!persisted || persisted.expiresAt <= now) return null;
    dreamSessions.set(threadId, persisted);
    return {
      botId: persisted.botId,
      kind: persisted.kind,
      ...(persisted.projectId ? { projectId: persisted.projectId } : {}),
    };
  }

  function clearDreamSession(threadId: string): void {
    dreamSessions.delete(threadId);
    const state = loadState();
    if (state.activeDreamSessions[threadId]) {
      delete state.activeDreamSessions[threadId];
      saveState(state);
    }
  }

  // --- Per-Project Automated Thread Definitions & Runtime State ---

  function hasExplicitAutomatedDefinition(projectId: string, definitionId: string): boolean {
    return Boolean(loadState().automatedThreads[projectId]?.some((d) => d.id === definitionId));
  }

  function getProjectAutomatedDefinitions(projectId: string): AutomatedThreadDefinition[] {
    const stored = loadState().automatedThreads[projectId];
    return mergeProjectAutomatedDefinitions(stored);
  }

  function saveProjectAutomatedDefinition(
    projectId: string,
    definition: AutomatedThreadDefinition,
  ): AutomatedThreadDefinition {
    const parsed = automatedThreadDefinitionSchema.parse(definition);
    const builtInId = isBuiltInAutomatedThreadId(parsed.id) ? parsed.id : undefined;
    const { builtInId: _dropBuiltIn, ...restParsed } = parsed;
    const normalized: AutomatedThreadDefinition = {
      ...restParsed,
      ...(builtInId ? { builtInId } : {}),
      isCustom: !builtInId,
    };
    const state = loadState();
    const existing = state.automatedThreads[projectId] ?? [];
    const idx = existing.findIndex((d) => d.id === normalized.id);
    const prevDef = idx >= 0 ? existing[idx] : undefined;
    const wasActiveHeartbeat = Boolean(prevDef?.enabled && prevDef?.heartbeat);
    const isActiveHeartbeat = normalized.enabled && normalized.heartbeat;
    if (idx >= 0) {
      existing[idx] = normalized;
    } else {
      existing.push(normalized);
    }
    state.automatedThreads[projectId] = existing;

    // Record enabledAt when transitioning into active heartbeat so nightly/cron
    // schedules wait for the next scheduled fire time rather than firing immediately.
    if (!wasActiveHeartbeat && isActiveHeartbeat) {
      if (!state.automatedThreadStates[projectId]) state.automatedThreadStates[projectId] = {};
      const prevSt = state.automatedThreadStates[projectId]![normalized.id] ?? emptyAutomatedRuntimeState();
      state.automatedThreadStates[projectId]![normalized.id] = {
        ...prevSt,
        enabledAt: Date.now(),
      };
    } else if (!isActiveHeartbeat && state.automatedThreadStates[projectId]?.[normalized.id]) {
      state.automatedThreadStates[projectId]![normalized.id] = {
        ...state.automatedThreadStates[projectId]![normalized.id]!,
        enabledAt: null,
      };
    }

    saveState(state);
    return mergeProjectAutomatedDefinitions(existing).find((d) => d.id === normalized.id) ?? normalized;
  }

  function deleteProjectAutomatedDefinition(projectId: string, definitionId: string): void {
    if (isBuiltInAutomatedThreadId(definitionId)) {
      throw new Error("Built-in automated thread definitions cannot be deleted. Disable them instead.");
    }
    const state = loadState();
    const existing = state.automatedThreads[projectId];
    if (existing) {
      state.automatedThreads[projectId] = existing.filter((d) => d.id !== definitionId);
      if (state.automatedThreads[projectId]!.length === 0) {
        delete state.automatedThreads[projectId];
      }
    }
    if (state.automatedThreadStates[projectId]?.[definitionId]) {
      delete state.automatedThreadStates[projectId]![definitionId];
    }
    saveState(state);
  }

  function getAutomatedThreadState(projectId: string, definitionId: string): AutomatedThreadRuntimeState {
    const existing = loadState().automatedThreadStates[projectId]?.[definitionId];
    return existing ? { ...existing, processedThreadSeq: { ...existing.processedThreadSeq } } : emptyAutomatedRuntimeState();
  }

  function updateAutomatedThreadState(
    projectId: string,
    definitionId: string,
    patch: Partial<AutomatedThreadRuntimeState>,
  ): AutomatedThreadRuntimeState {
    const state = loadState();
    if (!state.automatedThreadStates[projectId]) {
      state.automatedThreadStates[projectId] = {};
    }
    const prev = state.automatedThreadStates[projectId]![definitionId] ?? emptyAutomatedRuntimeState();
    const next: AutomatedThreadRuntimeState = {
      threadId: patch.threadId !== undefined ? patch.threadId : prev.threadId,
      enabledAt: patch.enabledAt !== undefined ? patch.enabledAt : prev.enabledAt,
      lastSuccessAt: patch.lastSuccessAt !== undefined ? patch.lastSuccessAt : prev.lastSuccessAt,
      lastAttemptAt: patch.lastAttemptAt !== undefined ? patch.lastAttemptAt : prev.lastAttemptAt,
      lastWindowKey: patch.lastWindowKey !== undefined ? patch.lastWindowKey : prev.lastWindowKey,
      lastSummary: patch.lastSummary !== undefined ? patch.lastSummary : prev.lastSummary,
      lastError: patch.lastError !== undefined ? patch.lastError : prev.lastError,
      consecutiveFailures:
        patch.consecutiveFailures !== undefined ? patch.consecutiveFailures : prev.consecutiveFailures,
      backoffUntil: patch.backoffUntil !== undefined ? patch.backoffUntil : prev.backoffUntil,
      inFlight: patch.inFlight !== undefined ? patch.inFlight : prev.inFlight,
      processedThreadSeq: patch.processedThreadSeq
        ? { ...prev.processedThreadSeq, ...patch.processedThreadSeq }
        : prev.processedThreadSeq,
    };
    state.automatedThreadStates[projectId]![definitionId] = next;
    saveState(state);
    return next;
  }

  function acquireAutomatedThreadLease(
    projectId: string,
    definitionId: string,
    runId: string,
    leaseMs: number,
    now: number = Date.now(),
  ): boolean {
    const state = loadState();
    if (!state.automatedThreadStates[projectId]) {
      state.automatedThreadStates[projectId] = {};
    }
    const prev = state.automatedThreadStates[projectId]![definitionId] ?? emptyAutomatedRuntimeState();
    if (prev.inFlight && prev.inFlight.leaseExpiresAt > now) {
      return false;
    }
    state.automatedThreadStates[projectId]![definitionId] = {
      ...prev,
      lastAttemptAt: now,
      inFlight: {
        runId,
        startedAt: now,
        leaseExpiresAt: now + leaseMs,
      },
    };
    saveState(state);
    return true;
  }

  function releaseAutomatedThreadLease(projectId: string, definitionId: string, runId: string): void {
    const state = loadState();
    const prev = state.automatedThreadStates[projectId]?.[definitionId];
    if (!prev || !prev.inFlight || prev.inFlight.runId !== runId) return;
    state.automatedThreadStates[projectId]![definitionId] = {
      ...prev,
      inFlight: null,
    };
    saveState(state);
  }

  function allAutomatedThreadIds(): Set<string> {
    const ids = new Set<string>();
    const states = loadState().automatedThreadStates;
    for (const byDef of Object.values(states)) {
      for (const st of Object.values(byDef)) {
        if (st.threadId) ids.add(st.threadId);
      }
    }
    return ids;
  }

  function listAutomatedProjectSummaries(projectIds: readonly string[]): Array<{
    projectId: string;
    enabledCount: number;
    dreamEnabled: boolean;
  }> {
    const state = loadState();
    return projectIds.map((projectId) => {
      const defs = mergeProjectAutomatedDefinitions(state.automatedThreads[projectId]);
      const enabledCount = defs.filter((d) => d.enabled && (d.autoCreate || d.heartbeat)).length;
      const dream = defs.find((d) => d.id === "dream");
      const dreamEnabled = Boolean(dream?.enabled && (dream.autoCreate || dream.heartbeat));
      return { projectId, enabledCount, dreamEnabled };
    });
  }

  function stageDreamStart(token: string, target: DreamSessionTarget): void {
    const cutoff = Date.now() - 10 * 60 * 1000;
    for (const [k, v] of pendingDreams) {
      if (v.createdAt < cutoff) pendingDreams.delete(k);
    }
    pendingDreams.set(token, { ...target, createdAt: Date.now() });
  }

  function consumeDreamStart(token: string): DreamSessionTarget | null {
    const val = pendingDreams.get(token) ?? null;
    if (val) pendingDreams.delete(token);
    return val;
  }

  function lastViewedThreadId(botId: string): string | null {
    return loadState().lastViewed[botId] ?? null;
  }

  function allLastViewed(): Array<{ botId: string; threadId: string }> {
    return Object.entries(loadState().lastViewed).map(([botId, threadId]) => ({ botId, threadId }));
  }

  function stageStart(token: string, start: Omit<PendingStart, "createdAt">): void {
    const cutoff = Date.now() - 10 * 60 * 1000;
    for (const [key, value] of pendingStarts) {
      if (value.createdAt < cutoff) pendingStarts.delete(key);
    }
    pendingStarts.set(token, { ...start, createdAt: Date.now() });
  }

  function consumeStart(token: string): PendingStart | null {
    const value = pendingStarts.get(token) ?? null;
    if (value) pendingStarts.delete(token);
    return value;
  }

  function setThreadOrder(botId: string, threadIds: string[]): string[] {
    const deduped = [...new Set(threadIds.filter((t) => typeof t === "string" && t.trim().length > 0))];
    const state = loadState();
    state.threadOrder[botId] = deduped;
    saveState(state);
    return deduped;
  }

  function threadOrderForBot(botId: string): string[] {
    return loadState().threadOrder[botId] ?? [];
  }

  function allThreadOrders(): Array<{ botId: string; threadIds: string[] }> {
    return Object.entries(loadState().threadOrder).map(([botId, threadIds]) => ({
      botId,
      threadIds: Array.isArray(threadIds) ? threadIds : [],
    }));
  }

  function stageComposeTarget(botId: string | null, projectId: string | null): void {
    if (!botId || !projectId) {
      stagedCompose = null;
      return;
    }
    stagedCompose = { botId, projectId, expiresAt: Date.now() + 10 * 60 * 1000 };
  }

  function consumeComposeTarget(projectId: string): string | null {
    if (!stagedCompose) return null;
    if (Date.now() > stagedCompose.expiresAt) {
      stagedCompose = null;
      return null;
    }
    if (stagedCompose.projectId !== projectId) return null;
    const botId = stagedCompose.botId;
    stagedCompose = null;
    return botId;
  }

  return {
    rootDir,
    saveAvatarImage,
    readAvatarImage,
    readProjectBot,
    ensureProjectBot,
    updateProjectBot,
    readCoordinatorBot,
    listCoordinatorBots,
    createCoordinatorBot,
    updateCoordinatorBot,
    deleteCoordinatorBot,
    readThreadBot,
    listThreadBots,
    listThreadBotsForParent,
    findThreadBotByThreadId,
    findDreamBotForRoot,
    createThreadBot,
    upsertDreamBot,
    updateThreadBot,
    setThreadBotArchivedByThreadId,
    deleteThreadBot,
    updateBotMemory,
    bindThread,
    threadBinding,
    allBindings,
    rememberViewed,
    lastViewedThreadId,
    allLastViewed,
    touchUsed,
    allLastUsedAt,
    setPinned,
    pinnedBotIds,
    setSettled,
    settledBotIds,
    setThreadSettled,
    allSettledThreads,
    setThreadOrder,
    threadOrderForBot,
    allThreadOrders,
    getDreamConfig,
    setDreamConfig,
    getLegacyDreamThreadId,
    clearLegacyDreamThreadId,
    getDreamState,
    allDreamStates,
    updateDreamState,
    registerDreamSession,
    getDreamSession,
    clearDreamSession,
    hasExplicitAutomatedDefinition,
    getProjectAutomatedDefinitions,
    saveProjectAutomatedDefinition,
    deleteProjectAutomatedDefinition,
    getAutomatedThreadState,
    updateAutomatedThreadState,
    acquireAutomatedThreadLease,
    releaseAutomatedThreadLease,
    allAutomatedThreadIds,
    listAutomatedProjectSummaries,
    stageDreamStart,
    consumeDreamStart,
    stageStart,
    consumeStart,
    stageComposeTarget,
    consumeComposeTarget,
  };
}

export type BotStore = ReturnType<typeof createBotStore>;
