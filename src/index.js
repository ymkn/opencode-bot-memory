// bot-memory — OpenCode V2 server plugin.
//
// Commands: /bot-create, /bot-delete, /bot-import-orca (imports an Orca
// bot's MEMORY.md + topic files). Memory injection at session creation and
// after compaction, agent gating, memory_search / memory_reload tools, and
// step 2's turn-end extraction + line-count tidy sessions (below).
//
// All experimental-API use (session.instructions.entry) is isolated in
// putMemory() so a future API change has exactly one place to fix.
import { Plugin } from "@opencode/plugin";
import { MEMORY_KEY, formatInjection, validateBotName, parseModelRef, extractionPrompt, tidyPrompt, todayString } from "./core.js";
import {
  defaultBaseDir,
  defaultAgentsDir,
  defaultOrcaBotsDir,
  createBot,
  deleteBot,
  importOrcaMemory,
  readMemory,
  listBots,
  appendArchive,
  appendMemoryLines,
  applyTidy,
  readState,
  writeState,
  readAgentModel,
} from "./store.js";

const BASE = process.env.BOT_MEMORY_BASE ?? defaultBaseDir();
const AGENTS = process.env.BOT_MEMORY_AGENTS_DIR ?? defaultAgentsDir();
const ORCA_BOTS = process.env.BOT_MEMORY_ORCA_DIR ?? defaultOrcaBotsDir();

async function botForSession(ctx, sessionID) {
  const info = await ctx.session.get({ sessionID });
  const agent = info?.agent;
  if (!agent) return null;
  // A session belongs to a bot iff a bot store exists under that agent name.
  const bots = await listBots(BASE);
  return bots.includes(agent) ? agent : null;
}

async function putMemory(ctx, sessionID, bot) {
  const entry = ctx.session?.instructions?.entry;
  if (typeof entry?.put !== "function") return false; // experimental API absent
  const text = await readMemory(BASE, bot);
  await entry.put({ sessionID, key: MEMORY_KEY, value: formatInjection(bot, text) });
  return true;
}

function parseCreateArgs(text) {
  // /bot-create <name> [--description "..."] [--model provider/id]
  const tokens = text.trim().split(/\s+/).filter(Boolean);
  const name = tokens[0];
  const out = { name };
  for (let i = 1; i < tokens.length - 1; i++) {
    if (tokens[i] === "--description") out.description = tokens[++i];
    if (tokens[i] === "--model") out.model = tokens[++i];
    if (tokens[i] === "--as") out.as = tokens[++i];
  }
  return out;
}

export default Plugin.define({
  id: "bot-memory",
  async setup(ctx) {
    const injected = new Set(); // sessionIDs already given their memory entry

    ctx.command.transform((editor) => {
      editor.add({
        name: "bot-create",
        description: "Create a bot (agent with its own long-term memory): /bot-create <name> [--model provider/id]",
        async execute({ sessionID, prompt }) {
          const args = parseCreateArgs(prompt?.text ?? "");
          validateBotName(args.name);
          await createBot(BASE, AGENTS, args.name, args);
          await ctx.session.prompt({
            sessionID,
            text: `Bot "${args.name}" created: agent definition and empty MEMORY.md are in place. Select the "${args.name}" agent in a new session to use it.`,
          });
        },
      });
      editor.add({
        name: "bot-import-orca",
        description: "Import an Orca bot's memory (~/.orca/bots/<folder>) into a bot here, creating it if needed: /bot-import-orca <folder> [--as <name>] [--model provider/id]",
        async execute({ sessionID, prompt }) {
          const args = parseCreateArgs(prompt?.text ?? "");
          const r = await importOrcaMemory(BASE, AGENTS, ORCA_BOTS, args.name, {
            as: args.as,
            description: args.description,
            model: args.model,
          });
          await ctx.session.prompt({
            sessionID,
            text: `Imported Orca memory into bot "${r.target}"${r.created ? " (bot created)" : ""}: ${r.added.length} lines added, ${r.skipped.length} duplicates skipped, ${r.overflow.length} overflowed to archive, ${r.topics.length} topic files copied.`,
          });
        },
      });
      editor.add({
        name: "bot-delete",
        description: "Delete a bot: removes the agent definition and archives (not erases) its memory: /bot-delete <name>",
        async execute({ sessionID, prompt }) {
          const name = validateBotName((prompt?.text ?? "").trim().split(/\s+/)[0]);
          const { archivedTo } = await deleteBot(BASE, AGENTS, name);
          await ctx.session.prompt({
            sessionID,
            text: `Bot "${name}" deleted. Its memory was archived to ${archivedTo}.`,
          });
        },
      });
    });

    ctx.tool.transform((editor) => {
      editor.add({
        name: "memory_search",
        description: "Search this bot's archived (evicted) memory lines. Archived memory is not in context; only matching lines are returned.",
        input: {
          type: "object",
          properties: { bot: { type: "string" }, query: { type: "string" } },
          required: ["bot", "query"],
        },
        async execute({ bot, query }) {
          validateBotName(bot);
          const { readdir, readFile } = await import("node:fs/promises");
          const { join } = await import("node:path");
          const dir = join(BASE, bot, "archive");
          let files = [];
          try {
            files = (await readdir(dir)).filter((f) => f.endsWith(".md")).sort();
          } catch { /* no archive yet */ }
          const hits = [];
          for (const f of files) {
            const text = await readFile(join(dir, f), "utf8");
            for (const line of text.split("\n")) {
              if (line.includes(query)) hits.push(`${f}: ${line}`);
            }
          }
          return { content: hits.length ? hits.join("\n") : "(no archived lines match)" };
        },
      });
      editor.add({
        name: "memory_record",
        description: "Record durable memory lines for a bot (used by the background extraction pass). Lines are deduped and date-stamped; overflow past the hard cap is archived, never dropped.",
        input: {
          type: "object",
          properties: { bot: { type: "string" }, lines: { type: "array", items: { type: "string" } } },
          required: ["bot", "lines"],
        },
        async execute({ bot, lines }) {
          validateBotName(bot);
          const r = await appendMemoryLines(BASE, bot, Array.isArray(lines) ? lines : []);
          return { content: `recorded ${r.added.length}, duplicates skipped ${r.skipped.length}, archived overflow ${r.overflow.length}` };
        },
      });
      editor.add({
        name: "memory_apply_tidy",
        description: "Apply a full-draft tidy of a bot's MEMORY.md. The draft is mechanically checked (protected lines, move cap); a rejected draft leaves the file untouched.",
        input: {
          type: "object",
          properties: { bot: { type: "string" }, draft: { type: "string" }, archived: { type: "array", items: { type: "string" } } },
          required: ["bot", "draft"],
        },
        async execute({ bot, draft, archived }) {
          validateBotName(bot);
          const r = await applyTidy(BASE, bot, String(draft ?? ""), Array.isArray(archived) ? archived : []);
          return { content: r.ok ? `tidy applied, ${r.archived} lines archived` : `tidy rejected: ${r.problems.join("; ")}` };
        },
      });
      editor.add({
        name: "memory_reload",
        description: "Explicitly re-read this bot's MEMORY.md and re-inject it into the current session. This breaks the prompt cache prefix; use only when asked.",
        input: {
          type: "object",
          properties: { bot: { type: "string" } },
          required: ["bot"],
        },
        async execute({ bot }, context) {
          validateBotName(bot);
          const ok = await putMemory(ctx, context.sessionID, bot);
          if (ok) injected.add(context.sessionID);
          return { content: ok ? "memory re-injected" : "instructions entry API unavailable" };
        },
      });
    });

    // Step 2: background extraction (and, once a day, tidy) after a turn
    // succeeds. The pass runs as its own session (no parentID, so no result
    // is pushed back into the user's session) and writes only through the
    // memory_record / memory_apply_tidy tools, which serialize per bot and
    // run the mechanical guards. Pass sessions carry metadata.purpose and
    // are never themselves extracted.
    const inFlight = new Set();
    const tidyClaimed = new Set(); // bots whose tidy for today is claimed/spawned
    async function runBackgroundPass(ctx, sessionID, bot) {
      if (inFlight.has(sessionID)) return;
      inFlight.add(sessionID);
      try {
        const info = await ctx.session.get({ sessionID });
        const purpose = info?.metadata?.purpose ?? info?.metadata?.botMemoryPurpose;
        if (purpose === "extraction" || purpose === "tidy") return;
        const model = parseModelRef(await readAgentModel(AGENTS, bot));
        const directory = info?.location?.directory;
        const spawn = async (purposeName, text) => {
          const created = await ctx.session.create({
            agent: bot,
            ...(model ? { model } : {}),
            ...(directory ? { location: { directory } } : {}),
            metadata: { purpose: purposeName, botMemoryPurpose: purposeName, sourceSessionID: sessionID },
            title: `${purposeName} for ${bot}`,
          });
          const id = created?.id ?? created?.sessionID;
          if (id) await ctx.session.prompt({ sessionID: id, text });
        };
        let conversation = "";
        try {
          const c = await ctx.session.context({ sessionID });
          conversation = typeof c === "string" ? c : JSON.stringify(c ?? "");
        } catch { /* context unavailable: extract from nothing rather than failing the loop */ }
        if (conversation) await spawn("extraction", extractionPrompt(bot, conversation.slice(0, 120000)));
        const state = await readState(BASE, bot);
        if (state.lastTidy !== todayString() && !tidyClaimed.has(bot)) {
          const memory = await readMemory(BASE, bot);
          if (memory.trim()) {
            // Claim the day BEFORE spawning: until the tidy applies, its
            // lastTidy write has not landed, and every further turn-end
            // would spawn another tidy over the same content (the slate
            // E2E archived the same 20 lines twice this way). If the spawn
            // itself fails, today is simply skipped and tomorrow retries.
            tidyClaimed.add(bot);
            await writeState(BASE, bot, { lastTidy: todayString() });
            await spawn("tidy", tidyPrompt(bot, memory));
          }
        }
      } catch { /* a failed pass is skipped; the next turn retries extraction */ }
      finally { inFlight.delete(sessionID); }
    }

    // Event loop: injection at creation, re-injection after compaction,
    // extraction/tidy after a successful turn.
    (async () => {
      for await (const event of ctx.event.subscribe({
        types: ["session.created", "session.compaction.ended", "session.execution.succeeded"],
      })) {
        try {
          const sessionID = event?.data?.sessionID;
          if (!sessionID) continue;
          if (event.type === "session.execution.succeeded") {
            const bot = await botForSession(ctx, sessionID);
            if (bot) void runBackgroundPass(ctx, sessionID, bot);
            continue;
          }
          if (event.type === "session.created" && injected.has(sessionID)) continue;
          const bot = await botForSession(ctx, sessionID);
          if (!bot) continue;
          if (await putMemory(ctx, sessionID, bot)) injected.add(sessionID);
        } catch { /* one bad session must not kill the plugin loop */ }
      }
    })();

    return () => { injected.clear(); };
  },
});
