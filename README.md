# dsh-sidekick

[![release](https://img.shields.io/github/v/release/fubaobei73-tech/dsh-sidekick?label=release)](https://github.com/fubaobei73-tech/dsh-sidekick/releases)
[![license](https://img.shields.io/github/license/fubaobei73-tech/dsh-sidekick?label=license)](LICENSE)
[![topic: dsh-plugin](https://img.shields.io/badge/topic-dsh--plugin-4A8CA0)](https://github.com/topics/dsh-plugin)

**A read-only observer for your DSH session.** It runs a separate subagent that watches the main session and answers, in seconds and with evidence: where the work stands, whether something looks wrong, and what to do next — without joining the work, interrupting it, or spending the main conversation's tokens.

English · [中文](README.zh.md)

![The Sidekick panel sits above the message composer; expanding it shows four quick actions and a free-form input](docs/panel.png)

*The panel is docked above the composer: four quick actions, a free-form input, and the sidekick's state right in the header.*

---

## Why

Midway through a long task, the three questions that matter most are: **where are we, is this direction sound, and what should happen next.** Asking the main agent pollutes its context and interrupts its flow; reading the tool calls yourself is slow.

dsh-sidekick splits that off: a separate subagent reads one **machine-built digest** of the session, answers briefly, and goes back to sleep. The main conversation is untouched.

## Features

- **Zero interference.** The subagent is started with `delivery: 'caller'`, so its completion notice never reaches the main session. It never injects context, never touches the prompt, and costs the main conversation **0 model tokens**.
- **Read-only by construction.** Every tool is removed from the child; the single remaining tool, `sidekick_brief`, returns the digest. A tool guard backstops it, so it cannot read or write files, run commands, message the main agent, or delegate further.
- **Fast and cheap.** The digest is bounded (goal, recent turns, tool calls, failures, todos, touched files, usage), and the answer contract is "one verdict line + at most three bullets". Typical round trip: a few seconds.
- **Two ways in.** A Sidekick panel above the composer (quick actions + free-form questions), and the session header's built-in subagent catalog, where the same observer opens as its own conversation.
- **Cost is visible.** Every answer ends with `— Sidekick · 2.4s · 812 tok`.
- **Configurable.** Model, reasoning effort, digest budget, timeout, and extra allowed tools.

## Requirements

- A DeepSeek Harness with the Web GUI (Desktop build or `dsh web`).
- The bundled in-process subagent backend (`@deepseek-ai/dsh-subagent-spawn-in-process`, provider name `spawn`) — shipped with DSH and active by default.

## Install

**Through the Discover tab (custom plugin index)**

1. Open **Settings → Plugins → Discover**, choose **Add index source**, and enter:
   `https://cdn.jsdelivr.net/gh/fubaobei73-tech/dsh-sidekick@main/plugin-market/index.json`
2. Pick **Sidekick** and install.

**Through Plugin Manager (manual)**

1. Open **Settings → Plugins** and choose **Add plugin**, pointing at this repository directory.
2. Confirm the **Sidekick / 副驾** row appears and is enabled.
3. Return to a session; the Sidekick bar appears above the message input. If not, reload the page once.

**Programmatically**

From a session that has the `plugin_manager` tool, pass this repository's absolute path to `install_bundle`. Installation adds the package to the profile and selects it as a bundle, so it survives restarts.

## Usage

### The panel

- Click the Sidekick bar to expand. Four quick actions: **What's happening**, **What's next**, **Any problems**, **Big picture**.
- Free-form questions are allowed: `Enter` sends, `Shift+Enter` inserts a newline.
- Panel state is kept per session in page memory, so switching sessions or remounting does not lose the conversation.

### Slash commands

| Command | Effect |
|---|---|
| `/sidekick <question>` | Ask the sidekick (empty = status + next step) |
| `/sidekick ask <question>` | Same, explicitly marked as a question so it can never be parsed as a subcommand |
| `/sidekick status` | Report whether the observer is running |
| `/sidekick reset` | Drop the current observer; the next question starts a fresh one |
| `/sidekick stop` | Close it and release the subagent slot |

### The subagent catalog

The same observer appears in the session header's subagent count. Open it there to continue the conversation in DSH's own subagent session view.

## Configuration

Override the `sidekick` row's `config` in your profile's `cordis.patch.yml` (user-layer config survives upgrades):

```yaml
- id: sidekick
  name: dsh-sidekick
  config:
    model: deepseek-chat        # optional: use a cheaper model
    reasoningEffort: low
    briefChars: 4500            # total digest budget, characters
    briefEvents: 400            # trailing session events scanned for the digest
    answerTimeoutMs: 120000     # how long to wait for an answer
    recentActions: 14           # recent tool calls listed in the digest
    maxAnswerChars: 3000        # cap on the returned answer text
    extraTools: []              # additional tool names the observer may keep
    provider: spawn             # subagent backend
    label: 'Sidekick 副驾'      # name shown in the subagent catalog
```

## How it works

```
┌─ main session (yours) ─────────────────────────────────────┐
│  /sidekick ask …            ← Client panel or command        │
│         │                                                   │
│         ▼  commands.execute (Remote; no model message)      │
│  Host half: ensure observer → send question → await turn/end│
│         │                                                   │
│         ├──► observer child session (read-only)             │
│         │      · tools: sidekick_brief only                  │
│         │      · prompt: role + answer contract             │
│         │      · reads: bounded digest of the main session  │
│         │      ◄── one verdict + ≤3 bullets                 │
│         ▼                                                   │
│  command result text (with elapsed/token footer) → panel    │
└─────────────────────────────────────────────────────────────┘
```

- **Host half** (`index.js`): on first use it creates the child with `subagents.startActivation` and `delivery: 'caller'` (no completion notice back); in its `agent/created` listener it installs — on that agent only — the role prompt section, the single tool, the tool restriction, and the guard. Later questions continue the same durable child session via `followup`, or a cold `sendMessage` resume. Answers are captured from the child's `session/event` stream at `turn/end`.
- **Client half** (`client.js`): a hand-written browser bundle with no build step. It registers into `conversation.input.dock`, calls the Host through `ctx.remote.commands.execute()`, and splits the returned text into body and metadata footer. All copy comes from a registered locale namespace, with a navigator-language fallback.
- **The digest** (`sidekick_brief`): deterministic code that folds the main session log into a bounded text: goal, latest user/assistant messages, recent tool calls and failures, the todo list, touched files, repeated identical calls (possible loop), the last turn's end reason, and token usage.

The main session log gains only **log-only** records that never enter model context: `command/run`/`command/done` for the command, and `subagent/catalog` for the observer.

## Limitations

- Each question costs roughly 5–15k tokens on the observer's own usage (the first one is highest, because the child inherits the main session's system prompt).
- It sees only the bounded digest, not the full transcript, so detail outside that window can be missed. It is an sidekick, not a debugger.
- It is advisory only: it cannot act for you.
- It starts on first use, not automatically for every session.
- It needs the in-process subagent backend and the Web GUI; a headless CLI-only deployment has no panel.

## Development

- No build step and no runtime dependencies. `index.js` is an ESM Host plugin; `client.js` is a `window.__ModuleLoader__.load({ id, factory })` bundle that may only `require('react')`.
- **The `id` in `client.js` must equal the `name` in `package.json`**, or the page will not mount it.
- After editing: toggle the plugin row (disable, then enable) so the Host reloads; the Client half remounts as the module graph updates.
- Syntax check: `node --check index.js` and `node --check client.js`.

```
index.js          Host half: observer lifecycle, digest, /sidekick command
client.js         Client half: the panel above the composer
cordis.patch.yml  Loader row
locale/*.json     Plugin Manager title/description
docs/DETAIL.md    Plugin detail page
icon.svg          Icon
```

## Uninstall

Remove **Sidekick** in Plugin Manager, or `remove_bundle` target `dsh-sidekick`. The package stores no persistent state; leftover observer sessions can be archived with their session.

## License

[MIT](LICENSE). The icon is original artwork for this project.
