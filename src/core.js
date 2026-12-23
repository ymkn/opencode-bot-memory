// bot-memory core: pure, host-independent logic (no opencode imports, no fs).
// Everything here is unit-testable with plain node.

export const MEMORY_KEY = "bot.memory";
export const MEMORY_TARGET_LINES = 60;
export const MEMORY_MAX_LINES = 200;
export const TIDY_MAX_MOVED_PER_RUN = 20;

// Bot name becomes both the agent file name (<name>.md) and the storage
// directory name, so keep it to a conservative, path-safe alphabet.
const BOT_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export function validateBotName(name) {
  if (typeof name !== "string" || !BOT_NAME_RE.test(name)) {
    throw new Error(
      `invalid bot name ${JSON.stringify(name)}: use 1-64 chars of [a-z0-9_-], starting with [a-z0-9]`,
    );
  }
  return name;
}

// One memory item per line. Optional prefixes, in order:
//   "! "            pinned (protected from tidy)
//   "2026-12-22 "   registration date (dateless lines are protected, Orca rule)
//   "[proj:<name>] " origin-project tag (metadata only; storage stays one file)
const LINE_RE = /^(?<pinned>! )?(?:(?<date>\d{4}-\d{2}-\d{2}) )?(?:\[proj:(?<project>[^\]]+)\] )?(?<text>.+)$/;

export function parseMemoryLine(line) {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith("#")) return null;
  const m = LINE_RE.exec(trimmed);
  if (!m) return { raw: trimmed, pinned: false, date: null, project: null, text: trimmed };
  return {
    raw: trimmed,
    pinned: Boolean(m.groups.pinned),
    date: m.groups.date ?? null,
    project: m.groups.project ?? null,
    text: m.groups.text,
  };
}

export function parseMemory(text) {
  return text.split("\n").map(parseMemoryLine).filter(Boolean);
}

export function isProtected(item) {
  return item.pinned || item.date === null;
}

// Injection body: fixed framing, no timestamps or counters, so the cached
// prefix stays byte-stable across sessions (REQUIREMENTS: inject only at
// session creation and after compaction).
export function formatInjection(botName, memoryText) {
  const body = memoryText.trim();
  return [
    `# Memory of bot "${botName}"`,
    "Shared long-term memory for every session that runs this agent.",
    "It was fixed at session start; later updates appear from the next session or after compaction.",
    "",
    body === "" ? "(no memory recorded yet)" : body,
  ].join("\n");
}

// Mechanical guard for a tidy draft (Orca-style): refuse drafts that would
// drop protected lines, exceed the hard cap, or move too many lines at once.
// Returns { ok, problems[] } instead of throwing, so the caller can keep the
// current MEMORY.md untouched when a draft is rejected.
export function checkTidyDraft(currentText, draftText, { archivedCount = 0 } = {}) {
  const problems = [];
  const current = parseMemory(currentText);
  const draft = parseMemory(draftText);
  if (draft.length > MEMORY_MAX_LINES) {
    problems.push(`draft has ${draft.length} lines, over the ${MEMORY_MAX_LINES}-line cap`);
  }
  const draftTexts = new Set(draft.map((i) => i.text));
  for (const item of current) {
    if (isProtected(item) && !draftTexts.has(item.text)) {
      problems.push(`protected line would be dropped: ${item.raw}`);
    }
  }
  const removed = current.filter((i) => !draftTexts.has(i.text)).length;
  // Lines legitimately leave MEMORY.md only by being archived (or moved to a
  // topic file, which the caller counts as archived for this check).
  if (removed > archivedCount) {
    problems.push(`${removed} lines removed but only ${archivedCount} archived/moved`);
  }
  if (archivedCount > TIDY_MAX_MOVED_PER_RUN) {
    problems.push(`one tidy run may move at most ${TIDY_MAX_MOVED_PER_RUN} lines, got ${archivedCount}`);
  }
  return { ok: problems.length === 0, problems, removed };
}

// Agent definition file content (I10): name required; description and model
// optional. Persona starts as a template the user edits as a plain file.
export function agentFileContent(name, { description, model } = {}) {
  validateBotName(name);
  const fm = [];
  if (description) fm.push(`description: ${description}`);
  fm.push("mode: primary");
  if (model) fm.push(`model: ${model}`);
  return [
    "---",
    ...fm,
    "---",
    "",
    `You are "${name}", an agent with its own long-term memory.`,
    "Your MEMORY.md is injected at session start and after compaction.",
    "Edit this file to shape the persona.",
    "",
  ].join("\n");
}

// --- Step 2: extraction / tidy helpers (pure logic) ---

// Parse an agent-file model value "provider/id" (variant after "#" allowed).
export function parseModelRef(value) {
  if (!value || typeof value !== "string") return undefined;
  const [main, variant] = value.trim().split("#");
  const slash = main.indexOf("/");
  if (slash <= 0 || slash === main.length - 1) return undefined;
  const out = { providerID: main.slice(0, slash), id: main.slice(slash + 1) };
  if (variant) out.variant = variant;
  return out;
}

export function todayString(date = new Date()) {
  return archiveFileName(date).replace(/\.md$/, "");
}

// Dedupe-append candidate lines to MEMORY.md text. A candidate counts as a
// duplicate when an existing line has the same fact text (prefixes ignored).
// Conservative normalisation for duplicate detection: Unicode NFKC,
// case-folded, all whitespace removed, trailing sentence punctuation
// stripped. Two facts that differ only in those surface features are the
// same fact; anything more aggressive (synonyms, rewording) is left to
// the tidy pass, which is the layer that rewrites text anyway.
export function normalizeFactText(text) {
  return String(text)
    .normalize("NFKC")
    .toLowerCase()
    .replace(/\s+/g, "")
    .replace(/[。、．,.!！?？]+$/u, "");
}

// Drop later occurrences of the same fact (by normalised text) from a
// whole-file draft, keeping the first occurrence and every non-fact line
// (headers, blanks). Returns the cleaned text and what was dropped.
export function dedupeDraft(text) {
  const seen = new Set();
  const kept = [];
  const dropped = [];
  for (const line of String(text).split("\n")) {
    const item = parseMemoryLine(line);
    if (!item) { kept.push(line); continue; }
    const key = normalizeFactText(item.text);
    if (seen.has(key)) { dropped.push(item.raw); continue; }
    seen.add(key);
    kept.push(line);
  }
  return { text: kept.join("\n"), dropped };
}

// New lines without a date get today's date; lines are capped at the hard
// limit (overflow is reported, not silently dropped, so the caller can
// archive it instead).
export function dedupeAppend(currentText, candidates, { date = new Date(), project = null } = {}) {
  const existing = parseMemory(currentText);
  const seen = new Set(existing.map((i) => normalizeFactText(i.text)));
  const added = [];
  const skipped = [];
  const stamp = todayString(date);
  for (const raw of candidates ?? []) {
    const item = parseMemoryLine(String(raw));
    if (!item) continue;
    const key = normalizeFactText(item.text);
    if (seen.has(key)) { skipped.push(item.raw); continue; }
    seen.add(key);
    const line = item.date ? item.raw : `${item.pinned ? "! " : ""}${stamp} ${project && !item.project ? `[proj:${project}] ` : ""}${item.text}`;
    added.push(line);
  }
  const room = Math.max(0, MEMORY_MAX_LINES - existing.length);
  const overflow = added.splice(room);
  const base = currentText.replace(/\s*$/, "");
  const text = (base ? base + "\n" : "") + added.map((l) => l + "\n").join("");
  return { text, added, skipped, overflow };
}

export function extractionPrompt(bot, conversationText, { switched = false, memoryText = "" } = {}) {
  const lines = [
    `You are the memory-extraction pass for bot "${bot}".`,
    "Read the conversation below. Extract only durable facts the user stated explicitly:",
    "continuing facts, decisions, and corrections. Skip small talk, transient progress, and secrets.",
    "Focus on facts newly appearing in the latest exchange; earlier facts were already processed by past passes.",
    "Merge synonyms; when a new fact replaces an old one, still record only the new fact.",
  ];
  const recorded = parseMemory(memoryText ?? "").map((i) => i.raw);
  if (recorded.length) {
    lines.push(
      "The facts below are ALREADY recorded in MEMORY.md. Do not record them again in any wording;",
      "when a conversation fact only restates one of them, skip it. A fact that updates or corrects",
      "a recorded one is new: record only the updated version.",
      ...recorded.map((r) => `- ${r}`),
    );
  }
  if (switched) {
    // Mid-session agent switch: the context mixes eras handled by other
    // agents. Recording another era's facts into this bot's memory would
    // contaminate it permanently, so fence the pass to this bot's segment.
    lines.push(
      "CAUTION: the agent was switched mid-session, so the earlier part of this conversation was handled by a different agent.",
      `Record only facts stated while bot "${bot}" was active (the most recent part); never record another agent's segment into this bot's memory.`,
    );
  }
  lines.push(
    `Call the memory_record tool exactly once with bot="${bot}" and the candidate lines`,
    "(one fact per line, no date prefix needed). If there is nothing durable, call it with an empty lines array.",
    "Do not answer the user; this is a background pass.",
    "",
    "--- conversation ---",
    conversationText,
  );
  return lines.join("\n");
}

export function tidyPrompt(bot, memoryText) {
  return [
    `You are the memory-tidy pass for bot "${bot}".`,
    `Rewrite MEMORY.md as a full draft of about ${MEMORY_TARGET_LINES} lines (hard cap ${MEMORY_MAX_LINES}).`,
    "Merge synonyms keeping the clearest wording and the oldest date. Keep pinned (!) and dateless lines.",
    `Move at most ${TIDY_MAX_MOVED_PER_RUN} lines out; list every moved line verbatim in the archived array.`,
    `Then call memory_apply_tidy exactly once with bot="${bot}", the full draft text, and the archived lines.`,
    "If the draft is rejected, do nothing further; the current file stays.",
    "",
    "--- current MEMORY.md ---",
    memoryText,
  ].join("\n");
}

// Orca MEMORY.md import: facts are "- " bullet lines ("- 2026-12-04 fact"),
// newest first. Headers ("# Memory"), the guidance line ("One line per fact,
// ...") and blank lines are not facts and are skipped. Returned lines are in
// this plugin's own format (bullet stripped, date kept as written).
export function parseOrcaMemory(text) {
  const out = [];
  for (const rawLine of String(text ?? "").split("\n")) {
    const line = rawLine.trim();
    if (!line.startsWith("- ")) continue;
    const item = parseMemoryLine(line.slice(2));
    if (item) out.push(item.raw);
  }
  return out;
}

export function emptyMemoryContent(name) {
  return [`# MEMORY — ${name}`, ""].join("\n");
}

// Archive file name for a given local date: one file per day.
export function archiveFileName(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}.md`;
}

// Project -> bot bindings (auto-switch). Bindings are a plain JSON object
// { "<absolute dir>": "<bot name>" }; matching is done on normalized paths:
// separators unified to "/", no trailing slash, lowercased when the caller
// says the filesystem is case-insensitive (Windows).
export function normalizeDirPath(p, { caseInsensitive = false } = {}) {
  let s = String(p ?? "").replace(/\\/g, "/").replace(/\/+$/, "");
  if (s === "") s = "/";
  return caseInsensitive ? s.toLowerCase() : s;
}

export function matchProjectBot(bindings, dir, { caseInsensitive = false } = {}) {
  const target = normalizeDirPath(dir, { caseInsensitive });
  let best = null;
  for (const [rawDir, bot] of Object.entries(bindings ?? {})) {
    const key = normalizeDirPath(rawDir, { caseInsensitive });
    if (target === key || target.startsWith(key + "/")) {
      if (!best || key.length > best.key.length) best = { key, bot };
    }
  }
  return best ? best.bot : null;
}
