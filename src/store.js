// bot-memory store: all fs access, confined to the bots base directory.
// Layout (DESIGN.md §2):
//   <base>/<bot>/MEMORY.md
//   <base>/<bot>/archive/YYYY-MM-DD.md
//   <base>/_deleted/YYYY-MM-DD/<bot>/   (bot-delete moves memory here, never erases)
// Agent definitions live in opencode's own agents dir, handled by the caller.
import { mkdir, readFile, writeFile, rename, stat } from "node:fs/promises";
import { join, dirname } from "node:path";
import { homedir } from "node:os";
import {
  validateBotName,
  agentFileContent,
  emptyMemoryContent,
  archiveFileName,
  dedupeAppend,
  dedupeDraft,
  checkTidyDraft,
  todayString,
  parseOrcaMemory,
  parseMemory,
  parseMemoryLine,
  normalizeDirPath,
} from "./core.js";

export function defaultBaseDir() {
  return join(homedir(), ".local", "share", "opencode", "bots");
}
export function defaultAgentsDir() {
  return join(homedir(), ".config", "opencode", "agents");
}
export function defaultOrcaBotsDir() {
  return join(homedir(), ".orca", "bots");
}

function botDir(base, name) {
  return join(base, validateBotName(name));
}

async function exists(p) {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}

export async function createBot(base, agentsDir, name, opts = {}) {
  validateBotName(name);
  const dir = botDir(base, name);
  const agentPath = join(agentsDir, `${name}.md`);
  if (await exists(dir)) throw new Error(`bot already exists: ${name}`);
  if (await exists(agentPath)) throw new Error(`agent already exists: ${name}`);
  await mkdir(join(dir, "archive"), { recursive: true });
  await mkdir(agentsDir, { recursive: true });
  await writeFile(join(dir, "MEMORY.md"), emptyMemoryContent(name), "utf8");
  await writeFile(agentPath, agentFileContent(name, opts), "utf8");
  return { dir, agentPath };
}

export async function readMemory(base, name) {
  try {
    return await readFile(join(botDir(base, name), "MEMORY.md"), "utf8");
  } catch {
    return "";
  }
}

export async function listBots(base) {
  const { readdir } = await import("node:fs/promises");
  try {
    const entries = await readdir(base, { withFileTypes: true });
    return entries
      .filter((e) => e.isDirectory() && !e.name.startsWith("_"))
      .map((e) => e.name)
      .sort();
  } catch {
    return [];
  }
}

export async function appendArchive(base, name, lines, date = new Date()) {
  const dir = join(botDir(base, name), "archive");
  await mkdir(dir, { recursive: true });
  const path = join(dir, archiveFileName(date));
  const prev = (await exists(path)) ? await readFile(path, "utf8") : "";
  const sep = prev && !prev.endsWith("\n") ? "\n" : "";
  await writeFile(path, prev + sep + lines.join("\n") + "\n", "utf8");
  return path;
}

// --- Step 2: extraction writes and tidy application ---

// Per-bot promise-chain locks: extraction sessions from several sessions of
// the same bot can finish at once; writes to one MEMORY.md must serialize.
const locks = new Map();
export function withBotLock(name, fn) {
  const prev = locks.get(name) ?? Promise.resolve();
  const run = prev.then(fn, fn);
  locks.set(name, run.catch(() => {}));
  return run;
}

export async function appendMemoryLines(base, name, lines, opts = {}) {
  validateBotName(name);
  return withBotLock(name, async () => {
    const current = await readMemory(base, name);
    const { text, added, skipped, overflow } = dedupeAppend(current, lines, opts);
    if (overflow.length) await appendArchive(base, name, overflow, opts.date ?? new Date());
    if (added.length) await writeFile(join(botDir(base, name), "MEMORY.md"), text, "utf8");
    return { added, skipped, overflow };
  });
}

// Apply a tidy draft only when the mechanical guard passes; archived lines
// are appended to today's dated archive file first, then MEMORY.md is
// replaced. A rejected draft leaves the file untouched.
// Only lines that are actually in the current file and absent from the
// draft count as archived: a second, duplicate tidy pass over an already
// tidied file (same draft, same archived list) archives nothing again.
// Found in the 2026-12-23 slate E2E, where two tidy passes archived the
// same 20 lines twice.
export async function applyTidy(base, name, draftText, archivedLines = [], date = new Date()) {
  validateBotName(name);
  return withBotLock(name, async () => {
    const current = await readMemory(base, name);
    // A draft that itself lists the same fact twice (the tidy model kept
    // two wordings of one fact) is cleaned mechanically before the guard:
    // the guard checks what leaves the file, not duplication inside it.
    draftText = dedupeDraft(draftText).text;
    const currentByText = new Map(parseMemory(current).map((i) => [i.text, i.raw]));
    const draftTexts = new Set(parseMemory(draftText).map((i) => i.text));
    const effectiveArchived = [];
    for (const raw of archivedLines) {
      const item = parseMemoryLine(String(raw));
      if (item && currentByText.has(item.text) && !draftTexts.has(item.text)) {
        effectiveArchived.push(currentByText.get(item.text));
      }
    }
    const check = checkTidyDraft(current, draftText, { archivedCount: effectiveArchived.length });
    if (!check.ok) return { ok: false, problems: check.problems };
    if (effectiveArchived.length) await appendArchive(base, name, effectiveArchived, date);
    const body = draftText.endsWith("\n") ? draftText : draftText + "\n";
    await writeFile(join(botDir(base, name), "MEMORY.md"), body, "utf8");
    await writeState(base, name, { lastTidy: todayString(date) });
    return { ok: true, removed: check.removed, archived: effectiveArchived.length };
  });
}

async function statePath(base, name) { return join(botDir(base, name), "state.json"); }
export async function readState(base, name) {
  try { return JSON.parse(await readFile(await statePath(base, name), "utf8")); } catch { return {}; }
}
export async function writeState(base, name, patch) {
  const next = { ...(await readState(base, name)), ...patch };
  await writeFile(await statePath(base, name), JSON.stringify(next, null, 2) + "\n", "utf8");
  return next;
}

// Model for extraction/tidy sessions: the bot agent file's frontmatter
// `model:` if present, else undefined (= inherit the global default, and
// say so explicitly in the create call site rather than choosing silently).
export async function readAgentModel(agentsDir, name) {
  try {
    const text = await readFile(join(agentsDir, `${validateBotName(name)}.md`), "utf8");
    const m = /^model:\s*(.+)$/m.exec(text);
    return m ? m[1].trim() : undefined;
  } catch { return undefined; }
}

// Import an Orca bot's memory (~/.orca/bots/<folder>/MEMORY.md, plus any
// memory/<topic>.md files) into a bot here. The target bot is created first
// when it does not exist yet; when it does, lines merge with dedupe and the
// existing file is never overwritten. Topic files land in <bot>/topics/.
// SOUL.md is deliberately not imported: it carries Orca-specific operating
// rules that do not translate to an OpenCode agent definition.
export async function importOrcaMemory(base, agentsDir, orcaBotsDir, folder, opts = {}) {
  validateBotName(folder);
  const target = validateBotName(opts.as ?? folder);
  const srcDir = join(orcaBotsDir, folder);
  const srcMemory = join(srcDir, "MEMORY.md");
  if (!(await exists(srcMemory))) throw new Error(`orca bot memory not found: ${srcMemory}`);
  const lines = parseOrcaMemory(await readFile(srcMemory, "utf8"));

  let created = false;
  if (!(await exists(botDir(base, target)))) {
    await createBot(base, agentsDir, target, opts);
    created = true;
  }
  const { added, skipped, overflow } = await appendMemoryLines(base, target, lines, {});

  const topics = [];
  const srcTopics = join(srcDir, "memory");
  if (await exists(srcTopics)) {
    const { readdir, copyFile } = await import("node:fs/promises");
    const destTopics = join(botDir(base, target), "topics");
    await mkdir(destTopics, { recursive: true });
    for (const f of (await readdir(srcTopics)).filter((f) => f.endsWith(".md")).sort()) {
      await copyFile(join(srcTopics, f), join(destTopics, f));
      topics.push(f);
    }
  }
  return { target, created, added, skipped, overflow, topics };
}

// I12: editing is plain-file editing (no command). Deletion is the only
// command, and memory is preserved under _deleted/<date>/<bot>/.
export async function deleteBot(base, agentsDir, name, date = new Date()) {
  validateBotName(name);
  const dir = botDir(base, name);
  const dest = join(base, "_deleted", archiveFileName(date).replace(/\.md$/, ""), name);
  await mkdir(join(dest, ".."), { recursive: true });
  if (await exists(dir)) await rename(dir, dest);
  const { rm } = await import("node:fs/promises");
  await rm(join(agentsDir, `${name}.md`), { force: true });
  return { archivedTo: dest };
}

// Project -> bot bindings for auto-switch: one JSON file next to the bots
// base dir (<parent of base>/projects.json), plain { "<dir>": "<bot>" } so
// it can also be edited by hand. Keys are stored normalized. A missing or
// invalid file reads as no bindings (auto-switch simply does nothing).
export function bindingsPath(base) {
  return join(dirname(base), "projects.json");
}

export async function readBindings(base) {
  try {
    const parsed = JSON.parse(await readFile(bindingsPath(base), "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out = {};
    for (const [dir, bot] of Object.entries(parsed)) {
      if (typeof bot === "string" && bot) out[dir] = bot;
    }
    return out;
  } catch {
    return {};
  }
}

async function writeBindings(base, bindings) {
  await mkdir(dirname(base), { recursive: true });
  await writeFile(bindingsPath(base), JSON.stringify(bindings, null, 2) + "\n", "utf8");
}

export async function bindProject(base, dir, bot, { caseInsensitive = false } = {}) {
  validateBotName(bot);
  const bindings = await readBindings(base);
  bindings[normalizeDirPath(dir, { caseInsensitive })] = bot;
  await writeBindings(base, bindings);
  return bindings;
}

export async function unbindProject(base, dir, { caseInsensitive = false } = {}) {
  const bindings = await readBindings(base);
  const key = normalizeDirPath(dir, { caseInsensitive });
  // Hand-edited files may hold unnormalized keys; drop any key that
  // normalizes to the same path.
  for (const k of Object.keys(bindings)) {
    if (normalizeDirPath(k, { caseInsensitive }) === key) delete bindings[k];
  }
  await writeBindings(base, bindings);
  return bindings;
}
