# bot-memory — per-agent long-term memory for OpenCode V2

An OpenCode V2 server plugin that gives individual agents ("bots") their own
long-term memory, stored as plain Markdown on your machine.

> Status: pre-release. Verified end-to-end on OpenCode Desktop 2.6.0
> (bot creation, injection, turn-end extraction, tidy, archive search,
> Orca import). Known residuals: whether post-compaction answers come
> from re-injection or from the summary is not yet distinguishable, and
> topic-file import is covered by unit tests only.

## What it does

- `/bot-create <name> [--description …] [--model provider/id]` — creates an
  agent definition plus an empty `MEMORY.md` for that bot.
- `/bot-delete <name>` — removes the agent definition and archives (never
  erases) its memory under a dated folder.
- `/bot-import-orca <folder> [--as <name>] [--model provider/id]` — imports
  an Orca bot's memory (`~/.orca/bots/<folder>/MEMORY.md` and any
  `memory/<topic>.md` files) into a bot here. Creates the bot if needed,
  otherwise merges with dedupe; never overwrites. Orca's `SOUL.md` is not
  imported (it carries Orca-specific operating rules).
- Memory injection: the bot's `MEMORY.md` is held in a single session
  instructions entry (key `bot.memory`) and reconciled against the
  session's currently selected agent — checked at creation, at every agent
  switch, after compaction, and at every turn start. Switching to another
  bot swaps the entry; switching to a non-bot agent removes it. When
  nothing changed, nothing is re-injected, so the prompt cache prefix
  stays stable.
- Project auto-switch (optional): `/bot-bind [<bot>]` records the current
  directory in `projects.json` next to the bots folder. New sessions in a
  bound directory (or below it, longest match wins) auto-select that bot,
  and sessions moved into one do too. A manual agent switch is respected
  for the rest of the session; background passes and subagent children are
  never switched.
- Turn-end auto-extraction: after a successful turn, an independent
  background session reviews the conversation and records only durable
  facts, decisions and corrections — through the `memory_record` tool only.
- Daily tidy: when `MEMORY.md` grows, a tidy session drafts a condensed
  version (target ~60 lines, hard cap 200). The draft is applied only if it
  passes a mechanical guard: pinned and dateless lines are protected, and at
  most 20 lines may be moved out per run. Rejected drafts leave the file
  untouched; moved lines go to a dated archive, never deleted.
- Tools: `memory_search` (search archived lines), `memory_reload`
  (explicitly re-read and re-inject memory; breaks the cache prefix).
  Every tool's `bot` argument is optional and defaults to the bot of the
  calling session.

Only sessions whose agent name has a bot store are affected; all other
sessions are left alone.

## Installation (pre-release)

Place this package in your OpenCode plugins directory
(`~/.config/opencode/plugins/bot-memory/`) and run `npm install` inside it,
then restart OpenCode. The plugin is server-side only; no GUI parts.

## Storage

```
~/.local/share/opencode/bots/<bot-name>/
  MEMORY.md            # the only file injected into sessions
  archive/
    YYYY-MM-DD.md      # lines moved out by tidy / overflow
  topics/              # topic files (from Orca import; reference only)
~/.config/opencode/agents/<bot-name>.md   # agent definition (standard location)
```

Memory lines are one fact per line, with an optional pin marker (`! `),
a registration date, and an optional project tag (`[proj:x]`).

Overrides for testing: `BOT_MEMORY_BASE`, `BOT_MEMORY_AGENTS_DIR`,
`BOT_MEMORY_ORCA_DIR`.

## Notes

- The injection uses OpenCode's experimental session instructions API;
  all use of it is isolated in one function (`putMemory`) so a future API
  change has exactly one place to fix.
- Tool results are returned in the V2 `{ content }` object form.
- If the built-in `opencode.home-memory` plugin is enabled, disable it in
  your config (`-opencode.home-memory`) to avoid two memory systems writing
  at once.

## Development

```
npm test   # node --test, 16 tests (core + store, temp dirs only)
```
