# bb-project-bots

A BB plugin that gives every project its own bot, adds coordinator bots that work across projects, and gives agents one tool for talking to you and to each other: `message()`. Questions go to an **Inbox** where you answer them with interactive cards, either in the thread or from a single queue.

<p align="center">
  <img src="docs/screenshots/sidebar.png" alt="Project Bots sidebar with a coordinator, project bots, Special threads, and an Inbox badge" width="320">
</p>

## What you get

| | |
|---|---|
| **Coordinator bots** | Root bots that delegate across projects and can optionally adopt project bots as children in a tree. |
| **Project Bots** | One bot per BB project (auto-created), with its own avatar, identity (SOUL), optional `export`, and durable memory. |
| **Thread bots** | Single-thread role bots (Reviewer, Lander, …) with their own memory, `childThreads` toggle, and optional `export` injected into sibling threads. |
| **`message()`** | One tool for prose to the user, decision questions, and bot-to-bot or thread-to-thread messages. |
| **Inbox** | A queue of open questions from every bot, plus inline answer cards in each thread. |
| **Dream Mode** | A sleepy-moon Dream bot per root bot that consolidates memory strictly within each project. |
| **Lifecycle** | Idle threads settle automatically. Optional auto-archive and auto-delete. |

## Asking you questions: `message()` and the Inbox

Agents use one tool for all communication:

```ts
message({ text, to?, query? })
```

- **`to` omitted (or `"user"`) with no `query`**: `text` renders as normal chat prose. Nothing goes to the Inbox.
- **`to` omitted with a `query`**: the message becomes a **decision card**. The card renders inline in the thread and is also queued in the Inbox. The sidebar badge counts open items, and threads that are waiting on you show *waits on you* in BB's thread list.
- **`to: "<bot id | project id | bot name>"`, `"thr_…"`, `"parent"`, or a Special thread name**: an asynchronous message to another bot or thread. Delivery is attributed to the sender and queued if the target is busy.

The tool returns a `previewDirective` (`::inbox-message{id="…"}`). The agent copies it into its reply, and BB renders the prose or the card at that spot.

### Inline decision cards

<p align="center">
  <img src="docs/screenshots/inline.png" alt="An inline decision card with a recommended choice, a multi-select, and a yes/no question" width="680">
</p>

A `query` holds one or more questions. Each has one of these kinds:

| `kind` | Renders as | Notes |
|---|---|---|
| `choice` | One option | 2+ options with `label`, optional `key` (`a`–`z`), `detail`, `preview` (Markdown), `recommended` |
| `multi` | Any number of options | Same option fields as `choice` |
| `confirm` | Yes / No | |
| `text` | Free text | Optional `placeholder` |
| `scale` | A min–max scale | `scale: { min, max, low?, high? }`, at most 10 steps |

How the card behaves:

- **Recommended options** are pre-selected and marked *my pick*, so you can send a sensible default immediately.
- **One question at a time.** Questions open accordion-style with progress pills. Answered questions collapse to their answer (`1a Stale-while-revalidate`). Single-select questions advance on their own.
- **Escape hatches.** Every `choice`/`multi` question gets *Something else…*, and the card has a free-text note field. Agents must not add their own "Other" option. The server rejects it.
- **Undo.** *Send* gives you a 3-second undo window. Hold the button for one second to skip the window.
- **Reply format.** Answers go back to the thread as one compact reply, e.g. `1a. Cache strategy for product pages: Stale-while-revalidate`, plus your note. The agent continues from there.

### The Inbox panel

<p align="center">
  <img src="docs/screenshots/inbox.png" alt="Inbox panel with a queue switcher across bots and the current question" width="760">
</p>

The **Inbox** nav panel (also reachable from the yellow sidebar badge or the command *Inbox: Open Inbox*) shows every open question from every bot:

- A single-row **queue switcher** across bots, with ages. Long waits are highlighted.
- **Keyboard first:** `1–9` / `a–z` choose, `y` / `n` answer confirms, `o` opens *Something else*, `↑ ↓` move between questions, `Enter` sends, `/` jumps to the note, `Esc` backs out.
- **Instant:** cached-first loading, with optimistic answer and dismiss that move straight to the next item.
- Drafts are saved per message, so you can leave and come back.
- *Resolved today* keeps a short history.

## Bots & Trees

There are three bot kinds, arranged in a tree up to three levels deep (**Coordinator → Project → Thread**):

### Coordinator bots

- Root bots stored in `~/.bb/project-bots/coordinators/<botId>/bot.md` (legacy `unaffiliated/` bots are read automatically).
- Optionally adopt project bots as children by dragging a project bot onto a coordinator (or picking a Parent in the bot editor). Adopted projects render nested under their coordinator.
- Coordinate only: they don't edit repositories. They delegate to their child project bots and other coordinators via `list_bots`, `inspect_bot` and `message({ to, text })`.

### Project Bots (one per project)

- Every standard BB project gets a bot automatically, either at the root or nested under a coordinator. When a project spans hosts, a host pill appears in front of the name.
- On first thread entry, the bot's file is created at `~/.bb/project-bots/<sha256(projectPath)[0:6]>.md`.
  - Frontmatter stores `kind`, `name`, `role`, optional `parentId`, `childThreads`, `dream` (`on` | `off`), optional `export`, appearance (`color`, `shape`, `expression`, `motion`), `soul`, `projectId` and `projectPath`.
  - The body is durable memory (`## Facts`, `## Lessons`, `## Preferences`), managed with `update_memory_state`.
  - Memory entries carry `[date | confidence]` tags. Stale entries are flagged so agents verify them against the code before relying on them.

### Thread bots

<p align="center">
  <img src="docs/screenshots/special.png" alt="Unified bot editor editing the Reviewer thread bot with role, childThreads toggle, Dream toggle, export, and SOUL" width="520">
</p>

Promote any thread of a project bot to a **Thread bot** (`~/.bb/project-bots/threads/<id>.md`), or create one from the project bot's **+** button. Presets: **Reviewer**, **Lander**, **Deployer**, **Design Reviewer**, **Critic**.

- **Owns one thread** (plus optional child threads). Toggle **Work through child threads** (`childThreads`) per bot — off by default for Reviewer/Lander so their prompt tells them to work directly in-thread.
- **Optional `export`:** injected into every other thread on the same project (capped at 600 characters per export), e.g. *"All merges to main go through Lander."*
- **Routing by name or role:** `message({ to: "Reviewer", text })` reaches the thread bot directly within the same project. Cross-project calls are rejected, and ambiguous names error instead of guessing.
- Thread bots and Dream bots automatically stay at the end of their parent bot's thread list and never auto-settle. Archiving the thread archives the thread bot while keeping its memory; unarchiving restores it.

### Sidebar

- Bots are pinned first, then sorted by most recent activity.
- Conversations nest under their bot, with animated status icons: working, waiting for input, error, unread or read.
- Drag a thread to reorder it, or use *Move to top / up / down* in its context menu. New conversations always appear above your saved order.
- **Personal chats** sit in a collapsible *Chats* section at the bottom.

#### Next to BB's own thread list

By default Project Bots is a thread list, so it takes the place of BB's. To keep BB's list and have the bots as a separate block above it:

1. Turn on **Show bots above BB's thread list** in **Settings → Plugins → Project Bots**.
2. Choose BB's own list in **Settings → Appearance → Thread list**.

The block can be collapsed and resized, and leaves out *Chats*, which BB's list already shows.

## Dream Mode

Dream Mode periodically consolidates each active bot's recent conversations into its memory:

- Runs as a dedicated **Dream thread bot** (sleepy moon avatar, `dream: off`, no `export`) **per root bot** (each coordinator and each root project bot).
- Visits every active bot in that root's tree that hasn't set `dream: off`.
- **No cross-project leakage:** context is cleared on every project switch (`clearContext`), same-project memories are supplied once per project group, and Dream writes **memory only** (never exports or SOUL).
- Configure provider, model, and cadence with the moon button in the sidebar header, or run on demand with `bb project-bots dream <bot>`.

## Lifecycle settings

These live in **Settings → Plugins → Project Bots**:

| Setting | Default |
|---|---|
| Show bots above BB's thread list | Off |
| Auto-settle idle threads (never the most recent thread per bot) | On, 72 h |
| Auto-archive settled threads | Off, 7 days |
| Auto-delete archived threads | Off, 30 days |
| Auto-settle idle project bots | Off, 168 h |
| Auto-delete projects with no active threads (bot files stay on disk) | Off, 30 days |

Settled threads collect behind a small *N settled ▸* toggle under each bot.

## Agent tools

| Tool | Purpose |
|---|---|
| `message` | User prose, Inbox decisions, and bot or thread messaging |
| `update_memory_state` | Read and edit the bot's memory |
| `list_bots` | Discover project bots and coordinator bots |
| `inspect_bot` | See another bot's recent threads, turns and queued messages |

## CLI

```bash
bb project-bots list [--json]
bb project-bots inspect <bot-id-or-name> [--json]
bb project-bots message <bot-id-or-name> "<message>" [--thread <id>] [--new-thread] [--json]
bb project-bots dream <bot-id-or-name> [--force] [--json]
```

## Development

```bash
npm run typecheck
npm test
bb plugin build
bb plugin reload bb-project-bots
```

### Screenshots

Screenshots are rendered from **synthetic fixtures** in [`scripts/screenshots/fixtures.ts`](scripts/screenshots/fixtures.ts) through the SDK's test runtime. They use the real plugin components and CSS, with BB's theme. Never capture live sidebars or conversations. To regenerate them:

```bash
bb plugin build
node scripts/screenshots/capture.mjs   # writes docs/screenshots/*.png
```

The script finds BB's app stylesheet under `~/bb/app` automatically. Override it with `BB_HOST_CSS=…`, and the browser with `CHROME=…`.
