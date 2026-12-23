// bot-memory — OpenCode V2 server plugin.
//
// Commands: /bot-create, /bot-delete, /bot-import-orca (imports an Orca
// bot's MEMORY.md + topic files). Memory injection reconciled against the
// session's currently selected agent (creation, agent switch, compaction,
// turn start), memory_search / memory_reload tools with an optional bot
// argument (defaults to the calling session's bot), and step 2's turn-end
// extraction + line-count tidy sessions (below).
//
// All experimental-API use (session.instructions.entry) is isolated in
// putMemory() so a future API change has exactly one place to fix.
import { Plugin } from "@opencode/plugin";
import { MEMORY_KEY, formatInjection, validateBotName, parseModelRef, extractionPrompt, tidyPrompt, todayString, matchProjectBot } from "./core.js";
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
  readBindings,
  bindProject,
  unbindProject,
} from "./store.js";

const BASE = process.env.BOT_MEMORY_BASE ?? defaultBaseDir();
const CASE_INSENSITIVE = process.platform === "win32";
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

// Tools take an optional `bot` argument: omitted, it defaults to the bot
// of the session making the call (the normal case — an agent works on its
// own memory). Models kept omitting the required argument and hitting
// schema errors, so it is no longer required anywhere.
async function resolveBot(ctx, context, explicit) {
  if (explicit) return validateBotName(explicit);
  const bot = context?.sessionID ? await botForSession(ctx, context.sessionID) : null;
  if (!bot) {
    throw new Error(
      "no bot given and this session does not belong to a bot: pass the bot name explicitly, or run this tool from a bot's session",
    );
  }
  return bot;
}

async function putMemory(ctx, sessionID, bot) {
  const entry = ctx.session?.instructions?.entry;
  if (typeof entry?.put !== "function") return false; // experimental API absent
  const text = await readMemory(BASE, bot);
  await entry.put({ sessionID, key: MEMORY_KEY, value: formatInjection(bot, text) });
  return true;
}

async function removeMemory(ctx, sessionID) {
  const entry = ctx.session?.instructions?.entry;
  if (typeof entry?.remove !== "function") return false; // experimental API absent
  await entry.remove({ sessionID, key: MEMORY_KEY });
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
    // sessionID -> bot whose memory the session's instructions entry
    // currently holds (absent = entry holds no bot memory). Injection is
    // reconciliation against this map, not a one-shot at creation: the
    // selected agent is re-checked at creation, at every agent switch,
    // after compaction, and at every turn start, because at creation the
    // agent may not be selected yet and it can change mid-session.
    const entryBot = new Map();
    const switched = new Set(); // sessionIDs whose agent changed at least once
    const manualSessions = new Set(); // sessionIDs where the user picked the agent by hand
    const selfSwitches = new Map(); // sessionID -> agent.selected events still expected from our own switchAgent calls

    // Project-based auto-switch: if the session's directory is bound to a
    // bot (projects.json, see /bot-bind), select that bot. Runs only at
    // creation and on project moves — never per turn — and never after the
    // user picked an agent by hand in this session, so manual choice wins.
    // Background passes and subagent children keep the agent they were
    // spawned with.
    async function tryAutoSwitch(sessionID) {
      if (manualSessions.has(sessionID)) return;
      let info;
      try { info = await ctx.session.get({ sessionID }); } catch { return; }
      const purpose = info?.metadata?.purpose ?? info?.metadata?.botMemoryPurpose;
      if (purpose === "extraction" || purpose === "tidy") return;
      if (info?.parentID) return;
      const dir = info?.location?.directory;
      if (!dir) return;
      const bot = matchProjectBot(await readBindings(BASE), dir, { caseInsensitive: CASE_INSENSITIVE });
      if (!bot || info?.agent === bot) return;
      if (!(await listBots(BASE)).includes(bot)) return;
      selfSwitches.set(sessionID, (selfSwitches.get(sessionID) ?? 0) + 1);
      try {
        await ctx.session.switchAgent({ sessionID, agent: bot });
      } catch {
        selfSwitches.set(sessionID, Math.max(0, (selfSwitches.get(sessionID) ?? 1) - 1));
        return;
      }
      // If an API switch does not raise session.agent.selected, reconcile
      // here; if it does, ensureInjection is idempotent either way.
      await ensureInjection(sessionID);
    }

    async function ensureInjection(sessionID, { force = false } = {}) {
      const bot = await botForSession(ctx, sessionID);
      const current = entryBot.get(sessionID) ?? null;
      if (bot) {
        if (!force && bot === current) return;
        if (await putMemory(ctx, sessionID, bot)) entryBot.set(sessionID, bot);
      } else if (current) {
        // The session no longer runs a bot: clear the entry so the previous
        // bot's memory cannot leak into another agent's context.
        if (await removeMemory(ctx, sessionID)) entryBot.delete(sessionID);
      }
    }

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
        name: "bot-bind",
        description: "Bind this session's project directory to a bot, so new sessions there auto-select that bot: /bot-bind [<bot>] (defaults to this session's bot), /bot-bind --clear removes the binding",
        async execute({ sessionID, prompt }) {
          const info = await ctx.session.get({ sessionID });
          const dir = info?.location?.directory;
          const say = (text) => ctx.session.prompt({ sessionID, text });
          if (!dir) return say("bot-bind: this session has no directory.");
          const arg = (prompt?.text ?? "").trim();
          if (arg === "--clear") {
            await unbindProject(BASE, dir, { caseInsensitive: CASE_INSENSITIVE });
            return say(`Binding for ${dir} removed.`);
          }
          const bot = arg ? validateBotName(arg.split(/\s+/)[0]) : await botForSession(ctx, sessionID);
          if (!bot) return say("bot-bind: no bot given and this session does not belong to a bot.");
          await bindProject(BASE, dir, bot, { caseInsensitive: CASE_INSENSITIVE });
          return say(`Bound ${dir} to bot "${bot}". New sessions in this directory will auto-select it.`);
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
        description: "Search your own archived memory — the lines that were moved out of MEMORY.md by past tidies. Your active MEMORY.md is already in your context, so use this only when you need something that may have been evicted. `query` is a plain substring matched against archived lines; only matching lines are returned. The `bot` argument is optional: omit it to search your own archive (the normal case); pass it only to search another bot's archive.",
        input: {
          type: "object",
          properties: {
            bot: { type: "string", description: "Bot whose archive to search. Optional; defaults to the bot of this session." },
            query: { type: "string", description: "Substring to look for in archived memory lines." },
          },
          required: ["query"],
        },
        async execute({ bot, query }, context) {
          bot = await resolveBot(ctx, context, bot);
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
        description: "Record durable facts into a bot's MEMORY.md, one line per fact, as plain statements. Lines are deduplicated, date-stamped when they carry no date, and overflow past the hard cap is moved to the archive, never dropped. Normally called by the automatic extraction pass; when you call it yourself, the `bot` argument is optional — omit it to record into your own memory (the normal case) and pass it only to write to another bot.",
        input: {
          type: "object",
          properties: {
            bot: { type: "string", description: "Bot to record into. Optional; defaults to the bot of this session." },
            lines: { type: "array", items: { type: "string" }, description: "One durable fact per line." },
          },
          required: ["lines"],
        },
        async execute({ bot, lines }, context) {
          bot = await resolveBot(ctx, context, bot);
          const r = await appendMemoryLines(BASE, bot, Array.isArray(lines) ? lines : []);
          return { content: `recorded ${r.added.length}, duplicates skipped ${r.skipped.length}, archived overflow ${r.overflow.length}` };
        },
      });
      editor.add({
        name: "memory_apply_tidy",
        description: "Apply a full-draft tidy of a bot's MEMORY.md: `draft` is the complete new file text and `archived` lists the lines the draft leaves out. The draft is mechanically checked before anything is written — it must keep every protected line (lines starting with \"! \" and lines without a date) and may archive at most 20 lines; a rejected draft leaves the file untouched and reports why. Normally called by the automatic tidy pass; the `bot` argument is optional and defaults to your own bot.",
        input: {
          type: "object",
          properties: {
            bot: { type: "string", description: "Bot whose memory to tidy. Optional; defaults to the bot of this session." },
            draft: { type: "string", description: "The complete new MEMORY.md text." },
            archived: { type: "array", items: { type: "string" }, description: "Lines removed by the draft, to be appended to the dated archive." },
          },
          required: ["draft"],
        },
        async execute({ bot, draft, archived }, context) {
          bot = await resolveBot(ctx, context, bot);
          const r = await applyTidy(BASE, bot, String(draft ?? ""), Array.isArray(archived) ? archived : []);
          return { content: r.ok ? `tidy applied, ${r.archived} lines archived` : `tidy rejected: ${r.problems.join("; ")}` };
        },
      });
      editor.add({
        name: "memory_reload",
        description: "Re-read your MEMORY.md from disk and re-inject it into this session, so changes made outside this session (edits, other sessions, imports) take effect now. Memory is otherwise injected only at session start and after compaction, so this is the way to pick up external changes mid-session. It breaks the prompt-cache prefix, so use it only when the user asks for a reload or you know the file changed. The `bot` argument is optional and defaults to your own bot.",
        input: {
          type: "object",
          properties: {
            bot: { type: "string", description: "Bot whose memory to reload. Optional; defaults to the bot of this session." },
          },
          required: [],
        },
        async execute({ bot }, context) {
          bot = await resolveBot(ctx, context, bot);
          const ok = await putMemory(ctx, context.sessionID, bot);
          if (ok) entryBot.set(context.sessionID, bot);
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
    const passSessions = new Set(); // extraction/tidy session IDs spawned by this plugin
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
          if (id) {
            passSessions.add(id);
            await ctx.session.prompt({ sessionID: id, text });
          }
        };
        let conversation = "";
        try {
          const c = await ctx.session.context({ sessionID });
          conversation = typeof c === "string" ? c : JSON.stringify(c ?? "");
        } catch { /* context unavailable: extract from nothing rather than failing the loop */ }
        if (conversation) {
          const currentMemory = await readMemory(BASE, bot);
          await spawn("extraction", extractionPrompt(bot, conversation.slice(0, 120000), { switched: switched.has(sessionID), memoryText: currentMemory }));
        }
        const state = await readState(BASE, bot);
        if (state.lastTidy !== todayString() && !tidyClaimed.has(bot)) {
          // Claim synchronously, before any further await: two sessions of
          // the same bot ending turns together interleave in the awaits
          // below, and a check-then-claim gap let both spawn a tidy (seen
          // in the 2026-12-23 verify2 run: 2 tidy sessions per bot). The
          // claim also lands in state before spawning, so a restart cannot
          // re-spawn either. If the spawn itself fails, today is simply
          // skipped and tomorrow retries.
          tidyClaimed.add(bot);
          const memory = await readMemory(BASE, bot);
          if (memory.trim()) {
            await writeState(BASE, bot, { lastTidy: todayString() });
            await spawn("tidy", tidyPrompt(bot, memory));
          }
        }
      } catch { /* a failed pass is skipped; the next turn retries extraction */ }
      finally { inFlight.delete(sessionID); }
    }

    // Startup sweep: recover pass sessions orphaned by a restart. A pass
    // belonging to this server instance cannot be running yet (passes
    // spawn only in reaction to events), so any pass session found now
    // either finished without being removed or was left behind when the
    // previous instance died. One guard: a session with no outcome that
    // was updated in the last 15 minutes could be running under another
    // instance sharing the same store, so it is left alone.
    async function sweepOrphanPasses() {
      try {
        const now = Date.now();
        let cursor;
        // session.list is paginated ({ data, cursor }); walk the pages.
        for (let page = 0; page < 20; page++) {
          const res = await ctx.session.list({ limit: 200, order: "desc", ...(cursor ? { cursor } : {}) });
          const items = Array.isArray(res) ? res : res?.data ?? [];
          for (const s of items) {
            const purpose = s?.metadata?.purpose ?? s?.metadata?.botMemoryPurpose;
            if (purpose !== "extraction" && purpose !== "tidy") continue;
            if (!s?.outcome && now - (s?.time?.updated ?? 0) < 15 * 60 * 1000) continue;
            try { await ctx.session.remove({ sessionID: s.id }); } catch { /* already gone */ }
          }
          cursor = res?.cursor?.next;
          if (!cursor) break;
        }
      } catch { /* best effort: the sweep must never break plugin startup */ }
    }
    void sweepOrphanPasses();

    // Event loop: injection is reconciled whenever the selected agent may
    // have changed — at creation (the agent may only be picked afterwards,
    // so creation alone cannot be trusted), at every agent switch, after
    // compaction (forced: the entry may have been dropped), and at every
    // turn start as a safety net. Extraction/tidy run after a successful
    // turn, for the bot selected at that moment.
    (async () => {
      for await (const event of ctx.event.subscribe({
        types: [
          "session.created",
          "session.agent.selected",
          "session.moved",
          "session.compaction.ended",
          "session.execution.started",
          "session.execution.succeeded",
          "session.execution.failed",
          "session.execution.interrupted",
          "session.deleted",
        ],
      })) {
        try {
          const sessionID = event?.data?.sessionID;
          if (!sessionID) continue;
          if (event.type === "session.deleted") {
            entryBot.delete(sessionID);
            switched.delete(sessionID);
            manualSessions.delete(sessionID);
            selfSwitches.delete(sessionID);
            passSessions.delete(sessionID);
            continue;
          }
          // Background passes are throwaway: once a pass session's turn
          // ends, its writes are done and the session itself is clutter in
          // the session list, so remove it. Failed passes are kept (and
          // only untracked) so the failure stays inspectable. A pass is
          // recognised by the in-process tracking set OR by its session
          // metadata, so passes orphaned by a restart (tracking lost) are
          // still recognised when their terminal event arrives.
          if (event.type === "session.execution.succeeded" || event.type === "session.execution.failed" || event.type === "session.execution.interrupted") {
            let info = null;
            try { info = await ctx.session.get({ sessionID }); } catch { /* judged by tracking only */ }
            const purpose = info?.metadata?.purpose ?? info?.metadata?.botMemoryPurpose;
            const isPass = passSessions.has(sessionID) || purpose === "extraction" || purpose === "tidy";
            if (isPass) {
              passSessions.delete(sessionID);
              if (event.type !== "session.execution.failed") {
                try { await ctx.session.remove({ sessionID }); } catch { /* already gone */ }
              }
              continue;
            }
            if (event.type === "session.execution.succeeded") {
              const bot = await botForSession(ctx, sessionID);
              if (bot) void runBackgroundPass(ctx, sessionID, bot);
            }
            continue;
          }
          if (event.type === "session.agent.selected") {
            switched.add(sessionID);
            // A selection we caused ourselves (auto-switch) is not a
            // manual choice; any other selection is, and disables
            // auto-switch for the rest of this session.
            const pending = selfSwitches.get(sessionID) ?? 0;
            if (pending > 0) selfSwitches.set(sessionID, pending - 1);
            else manualSessions.add(sessionID);
          }
          if (event.type === "session.created" || event.type === "session.moved") {
            await tryAutoSwitch(sessionID);
          }
          await ensureInjection(sessionID, { force: event.type === "session.compaction.ended" });
        } catch { /* one bad session must not kill the plugin loop */ }
      }
    })();

    return () => { entryBot.clear(); switched.clear(); manualSessions.clear(); selfSwitches.clear(); };
  },
});
