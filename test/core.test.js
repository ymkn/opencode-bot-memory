import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  validateBotName,
  parseMemoryLine,
  formatInjection,
  checkTidyDraft,
  agentFileContent,
  archiveFileName,
  dedupeAppend,
  dedupeDraft,
  normalizeFactText,
  parseModelRef,
  parseOrcaMemory,
  extractionPrompt,
  matchProjectBot,
  normalizeDirPath,
} from "../src/core.js";
import { createBot, readMemory, appendArchive, deleteBot, listBots, appendMemoryLines, applyTidy, readState, importOrcaMemory, readBindings, bindProject, unbindProject } from "../src/store.js";

test("validateBotName accepts simple names, rejects paths", () => {
  assert.equal(validateBotName("keeb-1"), "keeb-1");
  assert.throws(() => validateBotName("../evil"));
  assert.throws(() => validateBotName("Has Upper"));
  assert.throws(() => validateBotName(""));
});

test("parseMemoryLine reads pin/date/project prefixes", () => {
  const a = parseMemoryLine("! 2026-01-02 [proj:neige] prefers choc switches");
  assert.deepEqual(
    { pinned: a.pinned, date: a.date, project: a.project, text: a.text },
    { pinned: true, date: "2026-01-02", project: "neige", text: "prefers choc switches" },
  );
  const b = parseMemoryLine("dateless fact");
  assert.equal(b.date, null);
  assert.equal(parseMemoryLine("# heading"), null);
  assert.equal(parseMemoryLine("   "), null);
});

test("formatInjection is stable and timestamp-free", () => {
  const x = formatInjection("keeb", "2026-01-02 fact one\n");
  assert.equal(x, formatInjection("keeb", "2026-01-02 fact one\n"));
  assert.ok(!/\d{2}:\d{2}/.test(x));
  assert.ok(formatInjection("keeb", "").includes("(no memory recorded yet)"));
});

test("checkTidyDraft protects pinned and dateless lines, caps moves", () => {
  const current = [
    "! pinned fact",
    "dateless fact",
    "2026-01-01 old fact",
    "2026-01-02 kept fact",
  ].join("\n");
  const good = ["! pinned fact", "dateless fact", "2026-01-02 kept fact"].join("\n");
  assert.equal(checkTidyDraft(current, good, { archivedCount: 1 }).ok, true);
  const dropPinned = ["dateless fact", "2026-01-02 kept fact"].join("\n");
  assert.equal(checkTidyDraft(current, dropPinned, { archivedCount: 2 }).ok, false);
  const unarchived = checkTidyDraft(current, good, { archivedCount: 0 });
  assert.equal(unarchived.ok, false);
});

test("agentFileContent includes optional model only when given", () => {
  assert.ok(!agentFileContent("keeb", {}).includes("model:"));
  assert.ok(agentFileContent("keeb", { model: "openai/x" }).includes("model: openai/x"));
});

test("archiveFileName is YYYY-MM-DD.md", () => {
  assert.equal(archiveFileName(new Date(2026, 11, 22)), "2026-12-22.md");
});

test("parseModelRef splits provider/id and variant", () => {
  assert.deepEqual(parseModelRef("openai/gpt-x#high"), { providerID: "openai", id: "gpt-x", variant: "high" });
  assert.deepEqual(parseModelRef("openai/gpt-x"), { providerID: "openai", id: "gpt-x" });
  assert.equal(parseModelRef("no-slash"), undefined);
  assert.equal(parseModelRef(undefined), undefined);
});

test("dedupeAppend stamps dates, skips duplicate facts", () => {
  const cur = "# MEMORY — keeb\n2026-01-01 fact one\n";
  const r = dedupeAppend(cur, ["fact one", "fact two"], { date: new Date(2026, 11, 22), project: "neige" });
  assert.deepEqual(r.added, ["2026-12-22 [proj:neige] fact two"]);
  assert.deepEqual(r.skipped, ["fact one"]);
  assert.ok(r.text.includes("2026-12-22 [proj:neige] fact two"));
});

test("dedupeAppend skips surface variants of a recorded fact", () => {
  const cur = "# MEMORY — keeb\n2026-01-01 好きな色は青です。\n2026-01-02 Price is 1000 yen\n";
  const r = dedupeAppend(cur, ["好きな色は青です", "price is 1,000 yen", "price  is  1000 yen", "brand new fact"], { date: new Date(2026, 11, 22) });
  // punctuation/whitespace/case variants of recorded facts are skipped;
  // a genuinely different fact (comma in the number is a different string
  // after normalisation) is still added.
  assert.deepEqual(r.skipped, ["好きな色は青です", "price  is  1000 yen"]);
  assert.equal(r.added.length, 2);
  assert.equal(normalizeFactText("ＡＢＣ　123。"), "abc123");
});

test("dedupeDraft drops later duplicates, keeps headers and first occurrence", () => {
  const draft = "# MEMORY — keeb\n2026-01-01 fact one\n2026-01-02 fact two\n2026-01-03 fact one\n2026-01-04 FACT TWO\n";
  const r = dedupeDraft(draft);
  assert.deepEqual(r.dropped, ["2026-01-03 fact one", "2026-01-04 FACT TWO"]);
  assert.ok(r.text.startsWith("# MEMORY — keeb\n"));
  assert.equal(r.text.match(/fact one/g).length, 1);
});

test("store: applyTidy cleans a draft that duplicates a fact internally", async () => {
  const root = await mkdtemp(join(tmpdir(), "botmem-dup-"));
  const base = join(root, "bots");
  const agents = join(root, "agents");
  await createBot(base, agents, "keeb", {});
  await appendMemoryLines(base, "keeb", ["fact one", "fact two"], { date: new Date(2026, 11, 22) });
  const mem = await readMemory(base, "keeb");
  const draft = mem + "2026-12-23 fact one\n";
  const ok = await applyTidy(base, "keeb", draft, [], new Date(2026, 11, 22));
  assert.equal(ok.ok, true);
  const after = await readMemory(base, "keeb");
  assert.equal(after.match(/fact one/g).length, 1);
});

test("core: extraction prompt lists already-recorded facts when memory is given", () => {
  const p = extractionPrompt("keeb", "user: hi", { memoryText: "# MEMORY — keeb\n2026-01-01 fact one\n" });
  assert.ok(p.includes("ALREADY recorded"));
  assert.ok(p.includes("2026-01-01 fact one"));
  const bare = extractionPrompt("keeb", "user: hi", {});
  assert.ok(!bare.includes("ALREADY recorded"));
});

test("store step2: appendMemoryLines dedupes, applyTidy guards and records state", async () => {
  const root = await mkdtemp(join(tmpdir(), "botmem2-"));
  const base = join(root, "bots");
  const agents = join(root, "agents");
  await createBot(base, agents, "keeb", {});
  const a = await appendMemoryLines(base, "keeb", ["fact one", "fact one", "! pinned two"], { date: new Date(2026, 11, 22) });
  assert.equal(a.added.length, 2);
  const rejected = await applyTidy(base, "keeb", "# MEMORY — keeb\n", [], new Date(2026, 11, 22));
  assert.equal(rejected.ok, false); // would drop the pinned line unarchived
  const mem = await readMemory(base, "keeb");
  assert.ok(mem.includes("fact one"));
  const draft = mem.split("\n").filter((l) => !l.includes("fact one")).join("\n");
  const ok = await applyTidy(base, "keeb", draft, ["2026-12-22 fact one"], new Date(2026, 11, 22));
  assert.equal(ok.ok, true);
  assert.equal((await readState(base, "keeb")).lastTidy, "2026-12-22");
});

test("store: create -> read -> archive -> delete preserves memory", async () => {
  const root = await mkdtemp(join(tmpdir(), "botmem-"));
  const base = join(root, "bots");
  const agents = join(root, "agents");
  const { agentPath } = await createBot(base, agents, "keeb", { model: "openai/x" });
  assert.ok((await readFile(agentPath, "utf8")).includes("model: openai/x"));
  assert.deepEqual(await listBots(base), ["keeb"]);
  assert.ok((await readMemory(base, "keeb")).includes("# MEMORY — keeb"));
  await assert.rejects(() => createBot(base, agents, "keeb", {}), /already exists/);
  const p = await appendArchive(base, "keeb", ["2026-01-01 evicted fact"], new Date(2026, 11, 22));
  assert.ok(p.endsWith("2026-12-22.md"));
  const { archivedTo } = await deleteBot(base, agents, "keeb", new Date(2026, 11, 22));
  assert.deepEqual(await listBots(base), []);
  const kept = await readdir(join(archivedTo, "archive"));
  assert.deepEqual(kept, ["2026-12-22.md"]);
});

test("parseOrcaMemory takes bullet facts only, keeps dates", () => {
  const text = [
    "# Memory",
    "",
    "One line per fact, newest first. Longer notes go in memory/<topic>.md.",
    "- 2026-12-04 fact one",
    "- 2026-11-22 fact two",
    "",
    "not a fact line",
  ].join("\n");
  assert.deepEqual(parseOrcaMemory(text), ["2026-12-04 fact one", "2026-11-22 fact two"]);
});

test("store: importOrcaMemory creates bot, merges with dedupe, copies topics", async () => {
  const root = await mkdtemp(join(tmpdir(), "botmem-"));
  const base = join(root, "bots");
  const agents = join(root, "agents");
  const orca = join(root, "orca-bots");
  const src = join(orca, "keeb-man");
  await mkdir(join(src, "memory"), { recursive: true });
  await writeFile(join(src, "MEMORY.md"), "# Memory\n\n- 2026-12-04 fact one\n- 2026-11-22 fact two\n", "utf8");
  await writeFile(join(src, "memory", "keyboards.md"), "# keyboards\n", "utf8");

  const r1 = await importOrcaMemory(base, agents, orca, "keeb-man", {});
  assert.equal(r1.created, true);
  assert.equal(r1.added.length, 2);
  assert.deepEqual(r1.topics, ["keyboards.md"]);
  const mem = await readMemory(base, "keeb-man");
  assert.ok(mem.includes("2026-12-04 fact one"));
  assert.ok((await readFile(join(base, "keeb-man", "topics", "keyboards.md"), "utf8")).includes("# keyboards"));

  const r2 = await importOrcaMemory(base, agents, orca, "keeb-man", {});
  assert.equal(r2.created, false);
  assert.equal(r2.added.length, 0);
  assert.equal(r2.skipped.length, 2);

  await assert.rejects(() => importOrcaMemory(base, agents, orca, "missing", {}), /not found/);
});

test("store: applying the same tidy twice archives each line once", async () => {
  const root = await mkdtemp(join(tmpdir(), "botmem-"));
  const base = join(root, "bots");
  const agents = join(root, "agents");
  await createBot(base, agents, "keeb", {});
  const facts = Array.from({ length: 25 }, (_, i) => `2026-01-${String(i + 1).padStart(2, "0")} fact ${i + 1}`);
  await appendMemoryLines(base, "keeb", facts, { date: new Date(2026, 0, 1) });
  const before = await readMemory(base, "keeb");
  const kept = facts.slice(0, 20);
  const moved = facts.slice(20);
  const draft = "# MEMORY — keeb\n" + kept.join("\n") + "\n";
  const day = new Date(2026, 11, 23);
  const r1 = await applyTidy(base, "keeb", draft, moved, day);
  assert.equal(r1.ok, true);
  assert.equal(r1.archived, 5);
  // Second, duplicate pass with the identical draft and archived list:
  // nothing is removed any more, so nothing may be archived again.
  const r2 = await applyTidy(base, "keeb", draft, moved, day);
  assert.equal(r2.ok, true);
  assert.equal(r2.archived, 0);
  const archive = await readFile(join(base, "keeb", "archive", "2026-12-23.md"), "utf8");
  assert.deepEqual(archive.trim().split("\n").sort(), [...moved].sort());
  assert.equal(await readMemory(base, "keeb"), draft);
  assert.ok(before.includes("fact 25"));
});

test("core: extraction prompt fences switched sessions to the current bot's segment", () => {
  const plain = extractionPrompt("keeb", "hello");
  assert.ok(!plain.includes("CAUTION"));
  assert.ok(plain.includes("latest exchange"));
  const sw = extractionPrompt("keeb", "hello", { switched: true });
  assert.ok(sw.includes("CAUTION: the agent was switched mid-session"));
  assert.ok(sw.includes('bot "keeb" was active'));
});

test("core: project binding match is longest-prefix on normalized paths", () => {
  const bindings = { "/home/u/proj": "alpha", "/home/u/proj/sub": "beta", "C:\\Work\\Keeb": "keeb" };
  assert.equal(matchProjectBot(bindings, "/home/u/proj"), "alpha");
  assert.equal(matchProjectBot(bindings, "/home/u/proj/other"), "alpha");
  assert.equal(matchProjectBot(bindings, "/home/u/proj/sub/x"), "beta");
  assert.equal(matchProjectBot(bindings, "/home/u/project"), null);
  assert.equal(matchProjectBot(bindings, "/elsewhere"), null);
  assert.equal(matchProjectBot(bindings, "c:/work/keeb/sub", { caseInsensitive: true }), "keeb");
  assert.equal(matchProjectBot(bindings, "c:/work/keeb/sub"), null);
  assert.equal(normalizeDirPath("C:\\Work\\Keeb\\"), "C:/Work/Keeb");
});

test("store: project bindings round-trip, tolerate invalid JSON", async () => {
  const root = await mkdtemp(join(tmpdir(), "botmem-"));
  const base = join(root, "share", "bots");
  assert.deepEqual(await readBindings(base), {});
  await bindProject(base, "/home/u/proj/", "keeb");
  assert.deepEqual(await readBindings(base), { "/home/u/proj": "keeb" });
  await unbindProject(base, "/home/u/proj");
  assert.deepEqual(await readBindings(base), {});
  const bp = join(root, "share", "projects.json");
  await writeFile(bp, "{not json", "utf8");
  assert.deepEqual(await readBindings(base), {});
});
