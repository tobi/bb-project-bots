import { useState } from "react";
import * as Popover from "@radix-ui/react-popover";
import type { BotKindDto, BotRecordDto, ThreadBotIconId } from "../contract";
import { EXPORT_MAX_CHARS, randomAvatar, type BotAvatar } from "../lib/appearance";
import { usePortalScopeProps } from "../lib/portal-scope";
import { AvatarAppearance } from "./avatar-appearance";
import { BotIcon } from "./bot-icon";
import { BUILT_IN_AUTOMATED_THREADS, type AutomatedThreadDefinition } from "../lib/automated-threads";
import { SpecialThreadBadgeIcon } from "./special-thread-icon";

const THREAD_ROLE_PRESETS = BUILT_IN_AUTOMATED_THREADS.filter((d) => d.builtInId !== "dream");
import { Button } from "./ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "./ui/dialog";
import { Input } from "./ui/input";

export type BotEditorTarget =
  | { mode: "create-coordinator" }
  | {
      mode: "create-thread";
      parentBotId: string;
      parentBotName: string;
      threadId?: string;
    }
  | { mode: "edit"; bot: BotRecordDto; initialTab?: "identity" | "memory" };

export function BotEditorDialog({
  target,
  coordinators,
  onClose,
  onCreateCoordinator,
  onCreateThreadBot,
  onUpdateBot,
  onDeleteBot,
  onUploadAvatarImage,
}: {
  target: BotEditorTarget;
  coordinators: BotRecordDto[];
  onClose: () => void;
  onCreateCoordinator: (input: {
    name: string;
    role: string;
    avatar: BotAvatar;
    soul: string;
    memory: string;
    childThreads: boolean;
    dream: "on" | "off";
    export?: string;
    githubProject?: string;
  }) => Promise<void>;
  onCreateThreadBot: (input: {
    parentId: string;
    threadId?: string;
    name: string;
    role: string;
    icon?: ThreadBotIconId;
    avatar: BotAvatar;
    soul: string;
    memory: string;
    childThreads: boolean;
    dream: "on" | "off";
    export?: string;
    githubProject?: string;
  }) => Promise<void>;
  onUpdateBot: (input: {
    kind: BotKindDto;
    botId: string;
    projectId?: string;
    name: string;
    role: string;
    avatar: BotAvatar;
    soul: string;
    memory: string;
    parentId?: string | null;
    childThreads: boolean;
    dream: "on" | "off";
    export: string | null;
    icon?: ThreadBotIconId | null;
    githubProject?: string | null;
  }) => Promise<void>;
  onDeleteBot: (botId: string) => Promise<void>;
  onUploadAvatarImage: (base64: string) => Promise<string>;
}) {
  const isCreateCoordinator = target.mode === "create-coordinator";
  const isCreateThread = target.mode === "create-thread";
  const isCreate = isCreateCoordinator || isCreateThread;
  const initialBot = target.mode === "edit" ? target.bot : null;
  const kind: BotKindDto = isCreateCoordinator
    ? "coordinator"
    : isCreateThread
      ? "thread"
      : initialBot!.kind;
  const isDreamBot = initialBot?.systemRole === "dream";
  const portalScope = usePortalScopeProps();

  const [tab, setTab] = useState<"identity" | "memory">(
    target.mode === "edit" && target.initialTab ? target.initialTab : "identity",
  );
  const [name, setName] = useState(initialBot?.name ?? "");
  const [role, setRole] = useState(
    initialBot?.role ??
      (isCreateCoordinator ? "Coordinator" : isCreateThread ? "" : "Project Bot"),
  );
  const [avatar, setAvatar] = useState<BotAvatar>(() => initialBot?.avatar ?? randomAvatar());
  const [icon, setIcon] = useState<ThreadBotIconId | undefined>(initialBot?.icon);
  const [parentId, setParentId] = useState<string>(initialBot?.parentId ?? "");
  const [childThreads, setChildThreads] = useState<boolean>(
    initialBot?.childThreads ?? (kind !== "thread"),
  );
  const [dream, setDream] = useState<"on" | "off">(
    isDreamBot ? "off" : (initialBot?.dream ?? "off"),
  );
  const [exportText, setExportText] = useState<string>(initialBot?.export ?? "");
  const [githubProject, setGithubProject] = useState<string>(initialBot?.githubProject ?? "");
  const [soul, setSoul] = useState(initialBot?.soul ?? "");
  const [memory, setMemory] = useState(
    initialBot?.memory ?? "## Facts\n\n## Lessons\n\n## Preferences\n",
  );
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const applyPreset = (preset: AutomatedThreadDefinition) => {
    setName(preset.name);
    setRole(preset.role || preset.name);
    setIcon(preset.icon);
    setAvatar((prev) => ({ ...prev, color: preset.color }));
    setExportText(preset.export ?? "");
    setSoul(preset.soul);
    setChildThreads(false);
  };

  const handleSave = async () => {
    const trimmedName = name.trim();
    if (!trimmedName) {
      setError("Name is required.");
      return;
    }
    setSaving(true);
    setError(null);
    const trimmedExport = exportText.trim();
    const trimmedGithubProject = githubProject.trim();
    try {
      if (isCreateCoordinator) {
        await onCreateCoordinator({
          name: trimmedName,
          role: role.trim(),
          avatar,
          soul,
          memory,
          childThreads,
          dream,
          ...(trimmedExport ? { export: trimmedExport } : {}),
          ...(trimmedGithubProject ? { githubProject: trimmedGithubProject } : {}),
        });
      } else if (isCreateThread) {
        await onCreateThreadBot({
          parentId: target.parentBotId,
          ...(target.threadId ? { threadId: target.threadId } : {}),
          name: trimmedName,
          role: role.trim() || trimmedName,
          ...(icon ? { icon } : {}),
          avatar,
          soul,
          memory,
          childThreads,
          dream,
          ...(trimmedExport ? { export: trimmedExport } : {}),
          ...(trimmedGithubProject ? { githubProject: trimmedGithubProject } : {}),
        });
      } else if (initialBot) {
        await onUpdateBot({
          kind: initialBot.kind,
          botId: initialBot.id,
          projectId: initialBot.projectId,
          name: trimmedName,
          role: role.trim(),
          avatar,
          soul,
          memory,
          ...(initialBot.kind === "project" ? { parentId: parentId || null } : {}),
          childThreads,
          dream: isDreamBot ? "off" : dream,
          export: isDreamBot ? null : (trimmedExport || null),
          ...(initialBot.kind === "thread" ? { icon: icon ?? null } : {}),
          githubProject: isDreamBot ? null : (trimmedGithubProject || null),
        });
      }
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async () => {
    if (!initialBot || initialBot.kind === "project" || isDreamBot) return;
    setSaving(true);
    setError(null);
    try {
      await onDeleteBot(initialBot.id);
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      setSaving(false);
    }
  };

  const title = isCreateCoordinator
    ? "New coordinator bot"
    : isCreateThread
      ? target.threadId
        ? `Promote to bot automated thread · ${target.parentBotName}`
        : `New bot automated thread · ${target.parentBotName}`
      : initialBot?.kind === "project"
        ? `Edit project bot · ${initialBot.name}`
        : initialBot?.kind === "thread"
          ? `Edit bot automated thread · ${initialBot.name}`
          : `Edit coordinator · ${initialBot?.name ?? ""}`;

  const description =
    kind === "coordinator"
      ? "Coordinator bot. Optionally adopts project bots as children and delegates work by messaging them."
      : kind === "thread"
        ? "Bot automated thread owning one dedicated thread (and optional child threads). Its export is injected into sibling threads on this project."
        : "Project bot stored in ~/.bb/project-bots/ as frontmatter + markdown memory.";

  const exportOverCap = exportText.trim().length > EXPORT_MAX_CHARS;

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !saving) onClose(); }}>
      <DialogContent className="max-h-[88vh] flex flex-col sm:max-w-lg" onOpenAutoFocus={(e) => e.preventDefault()}>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>

        {isCreateThread ? (
          <div className="flex flex-wrap gap-1.5 border-b border-border pb-2.5">
            {THREAD_ROLE_PRESETS.map((preset) => (
              <button
                key={preset.id}
                type="button"
                onClick={() => applyPreset(preset)}
                className="inline-flex items-center gap-1.5 rounded-md border border-border bg-muted/40 px-2 py-1 text-xs hover:bg-muted transition-colors"
              >
                <SpecialThreadBadgeIcon icon={preset.icon} color={preset.color} size="sm" />
                <span>{preset.name}</span>
              </button>
            ))}
          </div>
        ) : null}

        <div className="flex items-center gap-3 border-b border-border pb-3">
          <div className="flex items-center gap-1">
            <Popover.Root>
              <Popover.Trigger asChild>
                <button
                  type="button"
                  aria-label="Edit bot appearance"
                  className="flex size-12 items-center justify-center rounded-xl border border-border bg-muted/40 hover:bg-muted/80 transition-colors"
                >
                  <BotIcon avatar={avatar} size={36} />
                </button>
              </Popover.Trigger>
              <Popover.Portal>
                <Popover.Content {...portalScope} className="z-50 w-80 rounded-lg border border-border bg-popover p-3 text-popover-foreground shadow-md" align="start" sideOffset={6}>
                  <AvatarAppearance avatar={avatar} onChange={setAvatar} onUploadImage={onUploadAvatarImage} />
                </Popover.Content>
              </Popover.Portal>
            </Popover.Root>
            <Button
              type="button"
              size="icon"
              variant="ghost"
              className="size-7"
              aria-label="Randomize appearance"
              onClick={() => setAvatar(randomAvatar())}
            >
              🎲
            </Button>
          </div>
          <div className="flex-1 space-y-1.5">
            <Input
              aria-label="Bot name"
              placeholder={isCreateCoordinator ? "e.g. Chief of Staff" : isCreateThread ? "e.g. Reviewer" : "Bot name"}
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
            <Input
              aria-label="Bot role"
              placeholder="Short role (e.g. Coordinator, Reviewer, Lander)"
              value={role}
              onChange={(e) => setRole(e.target.value)}
            />
          </div>
        </div>

        <div className="flex gap-1 border-b border-border pb-2">
          <Button type="button" size="sm" variant={tab === "identity" ? "secondary" : "ghost"} onClick={() => setTab("identity")}>
            Identity
          </Button>
          <Button type="button" size="sm" variant={tab === "memory" ? "secondary" : "ghost"} onClick={() => setTab("memory")}>
            Memory
          </Button>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto space-y-3 py-1">
          {tab === "identity" ? (
            <>
              {kind === "project" && coordinators.length > 0 ? (
                <div className="space-y-1">
                  <label className="text-xs font-medium text-muted-foreground" htmlFor="pb-parent">
                    Parent coordinator
                  </label>
                  <select
                    id="pb-parent"
                    className="w-full rounded-md border border-input bg-background px-2.5 py-1.5 text-xs text-foreground shadow-xs focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                    value={parentId}
                    onChange={(e) => setParentId(e.target.value)}
                  >
                    <option value="">None (Root project bot)</option>
                    {coordinators.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name}{c.role ? ` · ${c.role}` : ""}
                      </option>
                    ))}
                  </select>
                </div>
              ) : null}

              {!isDreamBot ? (
                <div className="space-y-1">
                  <div className="flex items-center justify-between">
                    <label className="text-xs font-medium text-muted-foreground" htmlFor="pb-github-project">
                      GitHub Project (optional)
                    </label>
                    {/^https?:\/\//i.test(githubProject.trim()) ? (
                      <a
                        href={githubProject.trim()}
                        target="_blank"
                        rel="noreferrer"
                        className="text-[11px] text-primary hover:underline"
                      >
                        Open ↗
                      </a>
                    ) : null}
                  </div>
                  <Input
                    id="pb-github-project"
                    value={githubProject}
                    onChange={(e) => setGithubProject(e.target.value)}
                    placeholder="e.g. https://github.com/orgs/acme/projects/12 or owner/12"
                    maxLength={300}
                    className="h-8 text-xs font-mono"
                  />
                </div>
              ) : null}

              {!isDreamBot ? (
                <div className="flex flex-wrap items-center gap-4 text-xs">
                  <label className="inline-flex items-center gap-1.5 cursor-pointer select-none">
                    <input
                      type="checkbox"
                      checked={childThreads}
                      onChange={(e) => setChildThreads(e.target.checked)}
                    />
                    <span>Work through child threads</span>
                  </label>
                  {kind === "thread" ? (
                    <label className="inline-flex items-center gap-1.5 cursor-pointer select-none">
                      <input
                        type="checkbox"
                        checked={dream === "on"}
                        onChange={(e) => setDream(e.target.checked ? "on" : "off")}
                      />
                      <span>Consolidate memory during project Dream</span>
                    </label>
                  ) : null}
                </div>
              ) : null}

              {!isDreamBot ? (
                <div className="space-y-1">
                  <div className="flex items-center justify-between">
                    <label className="text-xs font-medium text-muted-foreground" htmlFor="pb-export">
                      Export (optional — injected into other threads of the project)
                    </label>
                    <span className={`text-[11px] tabular-nums ${exportOverCap ? "text-amber-400" : "text-muted-foreground"}`}>
                      {exportText.trim().length} / {EXPORT_MAX_CHARS}
                    </span>
                  </div>
                  <textarea
                    id="pb-export"
                    rows={3}
                    className="w-full rounded-md border border-input bg-background px-3 py-2 text-xs text-foreground shadow-xs focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                    placeholder='e.g. All merges to main go through Lander: message({ to: "Lander", text: branch + summary }).'
                    value={exportText}
                    onChange={(e) => setExportText(e.target.value)}
                  />
                </div>
              ) : null}

              <div className="space-y-1">
                <label className="text-xs font-medium text-muted-foreground" htmlFor="pb-soul">
                  SOUL / Instructions
                </label>
                <textarea
                  id="pb-soul"
                  rows={5}
                  className="w-full rounded-md border border-input bg-background px-3 py-2 text-xs text-foreground shadow-xs focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                  placeholder="Describe this bot's focus, tone, and responsibilities..."
                  value={soul}
                  onChange={(e) => setSoul(e.target.value)}
                />
              </div>
              {initialBot ? (
                <div className="rounded-md bg-muted/50 px-2.5 py-2 text-[11px] text-muted-foreground space-y-0.5">
                  <div className="font-mono truncate" title={initialBot.filePath}>
                    File: {initialBot.filePath}
                  </div>
                  {initialBot.kind === "project" ? (
                    <div>
                      Status: {initialBot.materialized ? "Initialized on disk" : "Preview (will initialize on first thread entry or Save)"}
                    </div>
                  ) : null}
                </div>
              ) : null}
            </>
          ) : null}

          {tab === "memory" ? (
            <div className="space-y-1">
              <label className="text-xs font-medium text-muted-foreground" htmlFor="pb-memory">
                Memory (Markdown body)
              </label>
              <textarea
                id="pb-memory"
                rows={10}
                className="w-full rounded-md border border-input bg-background px-3 py-2 font-mono text-xs text-foreground shadow-xs focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                value={memory}
                onChange={(e) => setMemory(e.target.value)}
              />
            </div>
          ) : null}
        </div>

        {error ? <p role="alert" className="text-xs text-destructive">{error}</p> : null}

        <DialogFooter className="flex items-center justify-between gap-2 border-t border-border pt-3">
          <div>
            {!isCreate && initialBot && initialBot.kind !== "project" && !isDreamBot ? (
              <Button type="button" size="sm" variant="destructive" onClick={() => void handleDelete()} disabled={saving}>
                {initialBot.kind === "thread" ? "Demote thread bot" : "Delete coordinator"}
              </Button>
            ) : null}
          </div>
          <div className="flex gap-2">
            <Button type="button" size="sm" variant="ghost" onClick={onClose} disabled={saving}>
              Cancel
            </Button>
            <Button type="button" size="sm" onClick={() => void handleSave()} disabled={saving}>
              {saving ? "Saving…" : isCreate ? "Create" : "Save"}
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
