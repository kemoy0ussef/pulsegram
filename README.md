# pulsegram

Unified Telegram notification, interactive prompt, and two-way relay toolkit for Node.js (`>=22.13.0`). Exposes a **TypeScript SDK**, a **CLI**, and a **stdio MCP server** backed by a single local (or remote) **Hub Daemon**.

## Why the Hub Daemon?

Telegram's Bot API allows only **one** active `getUpdates` long-poller per bot token—running two scripts or a script plus an MCP server directly causes `409 Conflict` errors.

`pulsegram` solves this with a lightweight localhost HTTP Hub Daemon (`127.0.0.1:47821`):

- **Single poller, many clients:** Unlimited concurrent scripts, CLI commands, and MCP sessions share one Telegram poller with zero `409 Conflict`.
- **SQLite WAL persistence (`node:sqlite`):** Messages, pending prompts, button state, dedupe cooldowns, and mute windows survive restarts with zero native C++ build dependencies.
- **Auto-spawn + direct fallback:** Local SDK/CLI calls auto-spawn the hub daemon on demand. If the hub is unavailable, one-way `send` / `sendFile` / `edit` / `delete` can fall back directly to the Telegram Bot API.
- **Cross-platform:** Runs cleanly on Windows and Linux (local desktop or 24/7 headless server).

---

## Quick Start (Zero Clone via `npx`)

Requires **Node.js `>=22.13.0`**. Create a bot with `@BotFather` first, then run:

```bash
# 1. Interactive setup: validates token and sets a registration password
npx pulsegram init

# 2. Verify environment, SQLite, bot token, password, receivers, and hub health
npx pulsegram doctor

# 3. Start the hub daemon and have receivers send /start (+ password) to your bot
npx pulsegram daemon start

# 4. List registered receivers and send your first alert
npx pulsegram receivers list
npx pulsegram send "Backup completed" --to @alice --level success --title "Nightly Job"
```

You can also run directly from GitHub (`npx github:kemoy0ussef/pulsegram ...`) or install globally for faster startup:

```bash
npm install -g pulsegram
```

> **24/7 daemon note:** `npx` runs binaries from an ephemeral `_npx` cache directory that npm may prune later. For long-running background/24-7 hub daemons (e.g., under `systemd`, `pm2`, or Task Scheduler), install `pulsegram` globally or in a pinned project directory and run `pulsegram daemon start --foreground`.

---

## TypeScript SDK

```bash
pnpm add pulsegram
# or: npm install pulsegram
```

### Client & Top-Level Helpers

Use `createClient()` for explicit configuration or the top-level helpers (`configureDefaultClient`, `notify`, `send`, `sendFile`, `ask`, `waitForReply`, `getReplies`, `getMessages`, `editMessage`, `deleteMessage`, `listPrompts`, `cancelPrompt`, `cancelAllPrompts`, `downloadFile`, `getStatus`):

```ts
import { createClient } from "pulsegram";

const pg = createClient({
  defaultSource: "deploy-watcher",
  // Optional overrides (otherwise read from env / <dataDir>/config.json):
  // botToken: process.env.PULSEGRAM_BOT_TOKEN,
  // registrationPassword: process.env.PULSEGRAM_REGISTER_PASSWORD,
  // mode: "auto", // "auto" | "hub" | "direct"
});

// Structured alert to one registered receiver (or use pg.broadcast for many / all)
const handle = await pg.notify({
  to: "@alice",
  level: "warn",
  title: "Disk Usage High",
  text: "Root volume crossed 85%.",
  fields: { host: "prod-1", mount: "/" },
  dedupeKey: "disk-prod-1",
  cooldownMs: 300_000,
});

await handle.edit("Disk usage recovered to 62%.");
await pg.sendFile("./logs/report.txt", {
  to: "@alice",
  caption: "Full disk breakdown",
});

// Real-time SSE stream
const unsubscribe = pg.subscribe({
  onMessageReceived: (msg) => console.error("Owner said:", msg.text),
  onPromptUpdated: (prompt) =>
    console.error("Prompt:", prompt.shortId, prompt.status),
});
// later: unsubscribe();
```

### Workflow 1: Blocking Interactive Prompt (`ask`)

Send a question with inline buttons and/or text/regex matchers, wake up immediately on reply, or handle timeout cleanly:

```ts
import { createClient } from "pulsegram";

const pg = createClient({ defaultSource: "release-bot" });

const res = await pg.ask("Deploy v2.4.0 to production?", {
  to: "@alice",
  buttons: [
    { label: "Approve", value: "approve" },
    { label: "Rollback", value: "rollback" },
  ],
  match: /^(approve|rollback)$/iu,
  onMismatch: "reprompt", // "resolve" (default) | "reprompt"
  maxReprompts: 2,
  timeoutMs: 120_000,
});

if (res.status === "answered" && res.matched && res.value === "approve") {
  console.log("Approved via", res.source);
} else if (res.status === "timed_out") {
  console.log("No response in time; skipping deploy.");
} else {
  console.log("Aborted:", res.status, res.value);
}
```

### Workflow 2: Deferred Check (`send` + `waitForReply` / `getReplies`)

Send a message, continue doing work, and check later for a reply:

```ts
import { createClient } from "pulsegram";

const pg = createClient({ defaultSource: "health-monitor" });

const msg = await pg.send(
  "Queue depth spiked to 1,200. Reply 'drain' to flush workers.",
  { to: "@alice" }
);

// Continue other monitoring work...
await new Promise((r) => setTimeout(r, 10_000));

// Check already-arrived replies immediately, or wait briefly for one
const existing = await msg.getReplies();
if (existing.length > 0) {
  console.log("Owner already replied:", existing[0]?.text);
} else {
  const reply = await msg.waitForReply({ timeoutMs: 20_000, match: "drain" });
  if (reply.status === "answered" && reply.matched) {
    console.log("Draining workers now.");
  }
}
```

### Custom Bot Logic & Extensions

Build full custom Telegram bots—with custom persistent menu buttons, slash commands, inline actions, lifecycle stage messages, flexible onboarding, multi-step interactive flows (`ctx.ask`), and SQLite-backed per-user state (`ctx.state`)—while keeping 100% backward compatibility with the standard hub when no extension is configured.

Define your bot logic **once** and run it in any of three ways:

1. **In-process embedded daemon:** `createBot({ ... }).start()` (or pass a `defineBot()` / `BotExtension` to `startHubDaemon({ config, extension })`).
2. **Remote attachment to a standalone hub daemon:** `bot.connect({ hubUrl, hubSecret })` or `client.attachBot(bot, options)` — streams invocations and aborts over SSE with automatic exponential-backoff reconnect, guards against conflicting static extensions with **HTTP 409**, and restores vanilla hub behavior cleanly on `disconnect()`.
3. **Standalone CLI module loading:** `pulsegram daemon start --extension ./my-bot.mjs` (or set `PULSEGRAM_BOT_EXTENSION`). Supports default exports, named `extension` / `bot` exports, `defineBot()` builders, and sync/async factory functions.

```ts
import { createBot, defineBot, inlineButton } from "pulsegram";

const supportBot = defineBot()
  // 1. Flexible registration ("open" or "password") with pre-registration hooks
  .registration({
    mode: "open",
    beforeRegister: async (ctx) => {
      const ans = await ctx.ask("What is your team name?", {
        timeoutMs: 60_000,
        validate: (r) =>
          (r.text?.trim().length ?? 0) >= 2 ? true : "Enter at least 2 chars.",
      });
      if (ans.status !== "answered" || !ans.matched) {
        return { action: "deny", message: "Onboarding cancelled." };
      }
      await ctx.state.set("team", ans.text?.trim());
      return { action: "allow" };
    },
    beforeFinalizeRegister: async () => ({ action: "allow" }),
  })

  // 2. Lifecycle stage hooks ("replace" | "before" | "after"):
  //    beforeRegisterPrompt, unregisteredMessage, invalidPassword,
  //    passwordLockout, afterRegister, alreadyRegistered,
  //    help, leave, removedByAdmin, unknownCommand
  .stage("afterRegister", {
    mode: "replace",
    message: async (ctx) => {
      const team = await ctx.state.get("team");
      return {
        text: `Welcome to ${String(team ?? "Pulsegram")}!`,
        inlineButtons: [
          [
            inlineButton.action("Quick Tour", "tour", "start"),
            inlineButton.url(
              "Docs",
              "https://github.com/kemoy0ussef/pulsegram"
            ),
          ],
        ],
      };
    },
  })

  // 3. Customize built-in reply keyboard (hide, rename, custom layout, unregisteredKeyboard)
  .keyboard({
    hideBuiltins: ["mute"],
    builtinLabels: { leave: "Exit" },
    inputFieldPlaceholder: "Choose an action or type a command...",
  })

  // 4. Custom persistent menu buttons (static or async visibility, placement, row, order)
  .menuButton({
    id: "new_ticket",
    label: "New Ticket",
    placement: "top",
    row: 0,
    order: 0,
    visibility: async (ctx) => (await ctx.state.get("team")) !== undefined,
    concurrency: "cancel-previous", // "cancel-previous" | "ignore" | "parallel"
    handler: async (ctx) => {
      // Multi-step interactive flow (non-blocking: never deadlocks the poller)
      const subject = await ctx.ask("Ticket subject?", { timeoutMs: 120_000 });
      if (subject.status !== "answered") return;
      await ctx.state.set("lastTicket", subject.text);
      await ctx.reply({
        text: `Created ticket: ${subject.text ?? ""}`,
        inlineButtons: [[inlineButton.action("Close", "close_ticket", "t-1")]],
      });
    },
  })

  // 5. Custom slash commands (showInMenu syncs to Telegram setMyCommands)
  .command(
    "me",
    {
      description: "Show saved profile",
      access: "registered",
      showInMenu: true,
    },
    async (ctx) => {
      const all = await ctx.state.getAll(); // get / set / delete / getAll / clear
      await ctx.reply(`State: ${JSON.stringify(all)}`);
    }
  )

  // 6. Reusable custom inline actions (pgext: callback namespace)
  //    Also usable on outbound client.send / broadcast / sendFile / editMessage via inlineButtons
  .action("close_ticket", async (ctx) => {
    await ctx.answer(`Closed ${ctx.payload ?? ""}`);
    await ctx.clearButtons();
    await ctx.edit(`Ticket ${ctx.payload ?? ""} closed.`);
  })

  // 7. Middleware, fallback onMessage, error boundary, and copy overrides
  .use(async (ctx, next) => {
    ctx.logger.debug("Handling update", { chatId: ctx.chatId });
    await next();
  })
  .onMessage(async (ctx) => {
    await ctx.reply(`Received: ${ctx.text}`);
  })
  .onError(async (error, ctx) => {
    ctx.logger.error("Bot handler failed", {
      error: error instanceof Error ? error.message : String(error),
    });
  })
  .copy({
    toasts: { cancelled: "Cancelled" },
  });

// Run in-process with an embedded hub daemon:
const app = createBot({ defaultSource: "support", extension: supportBot });
const running = await app.start();
// Later: await running.stop();

// Or attach remotely to an already-running hub daemon:
// const connected = await app.connect({ hubUrl: "http://127.0.0.1:47821", hubSecret: "..." });
// Or via an existing PulsegramClient:
// const attached = await pg.attachBot(supportBot);
// Later: await connected.disconnect();
```

---

## CLI Reference

```text
pulsegram <command> [options]
```

| Command | Description | Key Options |
| --- | --- | --- |
| `init` | Configure bot token, admin user, & self-registration password | `--token`, `--password`, `--admin <userId>`, `--port`, `--force` |
| `send [text]` | Send text, stdin, file/photo, or button prompt to receiver(s) | `--to <id\|@user>` (repeatable), `--all`, `--stdin`, `--title`, `--level`, `--source`, `--field k=v`, `--file`, `--photo`, `--caption`, `--buttons "Yes=yes\|No=no"`, `--ttl`, `--dedupe-key`, `--cooldown`, `--oversize chunk\|document`, `--silent`, `--force`, `--reply-to` |
| `ask <question>` | Ask a registered receiver and block until reply/timeout | `--to <id\|@user>` (required), `--buttons`, `--match`, `--regex`, `--case-sensitive`, `--on-mismatch resolve\|reprompt`, `--max-reprompts`, `--timeout`, `--ttl`, `--no-unreplied`, `--source`, `--silent` |
| `wait <id>` | Wait for reply to a prompt ID/shortId or numeric Telegram message ID | `--to <id\|@user>`, `--timeout`, `--match`, `--regex`, `--case-sensitive`, `--no-unreplied` |
| `messages` | List recent messages | `--to <id\|@user>`, `--direction inbound\|outbound\|all`, `--limit`, `--since <duration>` |
| `edit <msgId> <text>` | Edit a sent Telegram message | `--to <id\|@user>` (required), `--plain` |
| `delete <msgId>` | Delete a sent Telegram message | `--to <id\|@user>` (required) |
| `cancel <id\|all>` | Cancel a pending prompt or `all` | `--to <id\|@user>` (with `all`) |
| `receivers <action>` | Manage registered receivers (`list`, `remove <id\|@user>`) | — |
| `admin <action>` | Manage bot admin user (`show`, `set <userId>`, `clear`) | — |
| `daemon <action>` | Manage hub daemon (`start`, `stop`, `status`, `restart`) | `--foreground` (with `start`), `--extension <path>` (with `start`, `restart`) |
| `mcp` | Start the stdio MCP server (strictly JSON-RPC on stdout) | Global flags |
| `doctor` | Check Node version, `node:sqlite`, config, Telegram API, receivers, and hub | Global flags |

**Global flags:** `--json`, `--data-dir <path>`, `--hub-url <url>`, `--hub-port <port>`, `--mode auto|hub|direct`, `--no-spawn`, `--no-fallback`, `-h/--help`, `-v/--version`.

### Exit Codes

| Code | Meaning                                                         |
| ---- | --------------------------------------------------------------- |
| `0`  | Success (or `ask`/`wait` received a matching reply)             |
| `1`  | Error (config, validation, Telegram API, or unhealthy `doctor`) |
| `2`  | Timeout waiting for reply                                       |
| `3`  | Reply received, but did not match `--match` / `--regex`         |
| `4`  | Prompt cancelled (including `Ctrl+C` / `SIGINT` / `SIGTERM`)    |

---

## MCP Server Setup (`supergateway` for ChatGPT & Gemini)

Expose the stdio MCP server over Streamable HTTP / SSE via `supergateway`:

```bash
# Zero-clone via npx
npx -y supergateway --stdio "npx -y pulsegram mcp" --port 8123

# Or using a global install / pinned local build
npx -y supergateway --stdio "pulsegram mcp" --port 8123
```

### MCP Tools

| Tool | Purpose |
| --- | --- |
| `list_receivers` | List registered Telegram receivers (IDs, usernames, names, mute status) |
| `send_message` | Send a notification/alert to `to` (or broadcast with `all: true`); optional `buttons` creates a trackable prompt |
| `ask_user` | Ask a registered receiver (`to`) a question with optional `options` buttons; waits up to `timeoutSeconds` (default `30`, max `50`) while keeping the prompt open on Telegram for `promptTtlSeconds` (default `900`) |
| `wait_for_reply` | Continue waiting on an open `promptId` or a sent `telegramMessageId` (with optional `to`) |
| `list_pending_prompts` | List open pending prompts, optionally filtered by `to` |
| `cancel_prompt` | Cancel a prompt by `promptId`/`shortId`, or `"all"` (optionally scoped to `to`) |
| `get_recent_messages` | Read recent inbound/outbound messages, optionally filtered by `to` |
| `get_status` | Hub daemon health, polling status, registered receiver count, and pending prompt count (no secrets) |

> **Decoupled wait vs. prompt TTL:** MCP clients often enforce ~60s tool timeouts. `ask_user` caps `timeoutSeconds` at `50s` while keeping `promptTtlSeconds` at `900s` (15 minutes) by default. If the owner hasn't tapped a button yet, `ask_user` returns `status: "timed_out"` with a hint to call `wait_for_reply`—the buttons remain live on Telegram until the TTL expires.

---

## Receiver Telegram Menu & Slash Commands

After registering, receivers get a default Egyptian Arabic interface (fully customizable—labels, copy, visibility, and keyboard layout—via the Bot Extension SDK):

- **Persistent Reply Keyboard:**
  - **Subscribers:** Mute (`🔕 كتم`), Unmute (`🔔 إلغاء الكتم`), and Leave (`🚪 خروج`).
  - **Admin (configured via `init --admin`, `pulsegram admin set`, or `PULSEGRAM_ADMIN_USER_ID`):** additionally Status (`📊 الحالة`), Subscribers (`👥 المشتركين`), and Password (`🔑 الباسورد`).
  - Collapsible anytime via Telegram's `⊞` icon; tapping a menu button never accidentally answers a pending prompt.
- **Native `≡ Menu` button** (bottom-left of Telegram's input bar) containing `/start` (plus any custom commands with `showInMenu: true`).
- **Inline sub-menus** for mute durations (`15m`–`24h`), leave confirmation, and admin subscriber/password management.

You can also send these slash commands directly in Telegram:

- `/start [password]` — Register as a receiver (or reopen the button menu when already registered)
- `/menu` — Show the main button menu keyboard
- `/ping` / `/status` — Uptime, polling state, your pending prompt count, and mute status
- `/pending` — List your open prompts with inline cancel buttons
- `/cancel <shortId|all>` — Cancel one of your pending prompts or all of yours
- `/mute [duration]` — Open mute duration picker, or mute directly (e.g. `/mute 30m`, `/mute 2h`)
- `/unmute` — Clear your active mute window
- `/history [n]` — Show your recent messages with quick count buttons
- `/leave` — Unregister your account, cancel pending prompts, and hide the menu keyboard
- `/help` — Show help & button menu

---

## Configuration & Security

**Precedence (highest to lowest):**

1. Explicit SDK options / CLI flags
2. Environment variables
3. `.env` file (opt-in via `loadDotEnv: true` in SDK)
4. `<dataDir>/config.json` (written by `pulsegram init` with `0600` permissions on POSIX)
5. Defaults

| Variable | Description | Default |
| --- | --- | --- |
| `PULSEGRAM_BOT_TOKEN` | Telegram Bot API token from `@BotFather` | — |
| `PULSEGRAM_REGISTER_PASSWORD` | Plaintext override for bot self-registration password (`init` stores an scrypt hash in `config.json`) | — |
| `PULSEGRAM_ADMIN_USER_ID` | Telegram numeric user ID of the bot admin (unlocks admin menu buttons and commands) | — |
| `PULSEGRAM_BOT_EXTENSION` | Path to a custom bot extension module loaded by `pulsegram daemon start` / `restart` | — |
| `PULSEGRAM_DATA_DIR` | Directory for `config.json`, `pulsegram.sqlite`, `hub.secret`, PID/lock | OS user data dir |
| `PULSEGRAM_HUB_HOST` | Hub bind host | `127.0.0.1` |
| `PULSEGRAM_HUB_PORT` | Hub bind port | `47821` |
| `PULSEGRAM_HUB_URL` | Full hub URL (set this to point clients at a remote hub) | `http://127.0.0.1:47821` |
| `PULSEGRAM_HUB_SECRET` | Bearer token for hub API (auto-generated in `<dataDir>/hub.secret` for local hub) | Auto-generated |
| `PULSEGRAM_API_BASE_URL` | Telegram Bot API base URL override | `https://api.telegram.org` |

**Security model:**

- **Password-protected self-registration & deny-by-default unregistered chats:** Unregistered private chats remain deny-by-default—they can only send `/start` and supply the registration password (verified in constant time with salted `scrypt` hashes, rate-limited with lockout after 5 failed attempts, and password messages are deleted on Telegram best-effort)—unless explicitly opted in via `access: "unregistered" | "any"` or `registration.mode: "open"` / `beforeRegister`.
- **Registered-only outbound delivery:** Every CLI, SDK, Hub HTTP, MCP, and local direct-mode send/ask requires an explicit registered target (`--to` or `--all`); unregistered IDs are rejected with `AUTH_ERROR`.
- **Per-receiver isolation:** Prompts, callbacks, history, `/mute`, and dedupe cooldowns are strictly isolated by `chat_id`.
- **Authenticated local API:** Every hub endpoint except `GET /v1/health` requires `Authorization: Bearer <hubSecret>`.
- **Local-only path uploads:** Server-side `filePath` JSON uploads are permitted only on local loopback hubs; remote hubs require `multipart/form-data`.
- **Secret redaction:** Bot tokens, registration passwords, and hub secrets are stripped from logs, CLI errors, `doctor` output, and MCP error payloads.
