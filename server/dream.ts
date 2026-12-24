// AutoDream memory consolidation: isolated staging workspace (memory/ copy + exported chats/),
// four-phase consolidation prompt, post-run safety validation, atomic commit, and per-change
// `.homebot/changes/<id>/` storage (`change.json` + `before/` + `after/`) with full-directory Restore.
import { createHash } from "node:crypto";
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { type DiffCounts, diffCounts, groupMemoryDiff } from "../shared/memory-diff";
import { ARCHIVE, type Change, INDEX_BYTE_CAP, INDEX_BYTE_SOFT_CAP, INDEX_BYTE_TARGET, INDEX_LINE_CAP, MEMORY_SEED, TARGET_FACTS, byteCount, dateOf, diff, facts, lineCount, looksSecret } from "./memory-lines";
import { type FactMove, LOG_DIRS, type StructureReport, type StructureSignal, type TraceWarnings, signalText, structureReportText } from "./structure";

export const TIDY_LOG = "tidy-log.md";
const ARCHIVE_FILE = `${ARCHIVE}.md`;
const MEMORY_FILE = "MEMORY.md";
/** Max single file size accepted from staging (256 KB); MEMORY.md itself stays within the 64 KB loader cap. */
const MAX_FILE_BYTES = 256 * 1024;
const MAX_MEMORY_BYTES = 64 * 1024;
/** Committed change directories retained under <home>/.homebot/changes/ (ordered by change.json.at). */
export const CHANGE_KEEP = 15;
/** Pre-run crash/refused backup dirs (without change.json) retained for manual recovery. */
const ORPHAN_KEEP = 3;
/** Export budget for chats written into staging/chats/ (much larger than a single-prompt dump). */
export const DREAM_CHATS = { max: 20, chars: 24_000, total: 160_000 };
/** Max bytes of SOUL.md embedded into the prompt as read-only identity context. */
const SOUL_PREVIEW_CHARS = 4_000;

export interface DreamChat {
  title: string | null;
  lines: { by: "owner" | "bot"; text: string }[];
}

export interface FileChange {
  path: string;
  status: "added" | "updated" | "removed";
}

export interface LiveMemoryScan {
  files: Map<string, string>;
  skipped: Map<string, "symlink" | "oversized">;
}

export interface Staging {
  /** The per-bot folder, removed as a whole. */
  root: string;
  /** The agent's cwd, inside `root`. */
  dir: string;
  memoryDir: string;
  chatsDir: string;
  beforeFiles: Map<string, string>;
  beforeHashes: Map<string, string>;
  skippedPaths: Map<string, "symlink" | "oversized">;
  homeGuard: Map<string, string>;
  chatCount: number;
  chatIndex: string;
  memoryList: string[];
}

export interface DreamValidation {
  changed: boolean;
  candidate: Map<string, string>;
  removed: string[];
  files: FileChange[];
  memoryDiff: Change;
  refreshed: number;
  dropped: number;
}

/** Per-change metadata persisted at `<home>/.homebot/changes/<id>/change.json`. */
export interface ChangeRecord {
  v: 2;
  id: string;
  at: number;
  by: "tidy-up" | "restore" | "restructure";
  of?: string;
  runId?: string;
  chats?: number;
  tookMs?: number;
  note?: string;
  files: FileChange[];
  afterHash?: string;
  counts: DiffCounts;
  moved: number;
  refreshed: number;
  dropped: number;
  /** Present only on pre-v2 migrated rows that had no `after/` directory on disk. */
  legacyLines?: { added: string[]; removed: string[] };
  /** Structure review: where fact lines went between files (traced by code, not reported by the agent). */
  moves?: FactMove[];
  /** Structure review: facts that could not be traced, new facts without a source, and dangling pointers. */
  warnings?: TraceWarnings;
}

export const DREAM_FAILURES = {
  outsideTouched: "The tidy-up touched files outside memory/; changes were discarded.",
  concurrentChange: "Memory files changed while tidying; the next tidy-up tries again.",
  unsafePath: "The tidy-up created an unsafe path or symlink in memory/.",
  protectedPath: "The tidy-up attempted to write onto a symlinked or oversized file in memory/.",
  missingMemory: "The tidy-up left MEMORY.md missing or empty.",
  memoryTooBig: `MEMORY.md exceeded ${MAX_MEMORY_BYTES / 1024} KB.`,
  memoryTooLong: `MEMORY.md would exceed ${INDEX_LINE_CAP} lines or ${INDEX_BYTE_CAP / 1024} KB.`,
  memoryNotShorter: `MEMORY.md stayed over ${INDEX_LINE_CAP} lines or ${INDEX_BYTE_CAP / 1024} KB without getting shorter.`,
  fileTooBig: `A file in memory/ exceeded ${MAX_FILE_BYTES / 1024} KB.`,
  archiveShrank: "The tidy-up deleted or truncated memory/archive.md.",
  logShrank: "The tidy-up truncated memory/tidy-log.md.",
  catastrophicWipe: "The tidy-up removed too much of memory/; changes were discarded.",
};

const sha256 = (text: string | Buffer) => createHash("sha256").update(text).digest("hex");

function readUtf8(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

/**
 * Recursively scans `<root>`, reading regular non-hidden files up to `MAX_FILE_BYTES` and
 * recording any symlinked or oversized entries in `skipped` so they can never be silently overwritten.
 */
export function scanLiveMemory(root: string): LiveMemoryScan {
  const files = new Map<string, string>();
  const skipped = new Map<string, "symlink" | "oversized">();
  if (!existsSync(root)) return { files, skipped };
  const walk = (dir: string, prefix: string) => {
    for (const entry of readdirSync(dir).sort()) {
      if (entry.startsWith(".")) continue;
      const full = join(dir, entry);
      const stat = lstatSync(full);
      const rel = prefix ? `${prefix}/${entry}` : entry;
      if (stat.isSymbolicLink()) {
        skipped.set(rel, "symlink");
        continue;
      }
      if (stat.isDirectory()) {
        walk(full, rel);
      } else if (stat.isFile()) {
        if (stat.size > MAX_FILE_BYTES) skipped.set(rel, "oversized");
        else files.set(rel, readFileSync(full, "utf8"));
      }
    }
  };
  walk(root, "");
  return { files, skipped };
}

/** Recursively reads all regular non-hidden files under `root`, keyed by POSIX relative path. */
export function readMemoryTree(root: string): Map<string, string> {
  return scanLiveMemory(root).files;
}

/** Deterministic content hash of a memory file map, excluding `tidy-log.md`. */
export function hashMemoryMap(files: ReadonlyMap<string, string>): string {
  const h = createHash("sha256");
  for (const [rel, content] of [...files.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    if (rel === TIDY_LOG) continue;
    h.update(rel);
    h.update("\0");
    h.update(content);
    h.update("\0");
  }
  return h.digest("hex");
}

/**
 * Deterministic content hash of `<home>/memory/`, excluding `tidy-log.md` so appending
 * audit/restore log lines never triggers false "newer edits exist" warnings.
 */
export function hashMemoryTree(root: string): string {
  return hashMemoryMap(readMemoryTree(root));
}

/**
 * Checks whether any path segment under `baseDir` for `relPath` (ancestor directory or target itself)
 * is a symlink on disk, preventing writes from escaping `memory/` via pre-existing symlinks.
 */
function hasSymlinkSegment(baseDir: string, relPath: string): boolean {
  let cur = baseDir;
  if (existsSync(cur) && lstatSync(cur).isSymbolicLink()) return true;
  for (const part of relPath.split("/")) {
    cur = join(cur, part);
    if (!existsSync(cur)) return false;
    if (lstatSync(cur).isSymbolicLink()) return true;
  }
  return false;
}

/**
 * Hashes every regular top-level file in `<home>` outside `memory/` and `homebot.json`
 * (`homebot.json` can be updated legitimately by the Bot panel during a run).
 */
export function hashHomeRoot(home: string): Map<string, string> {
  const out = new Map<string, string>();
  if (!existsSync(home)) return out;
  for (const entry of readdirSync(home).sort()) {
    if (entry === "memory" || entry === "homebot.json" || entry.startsWith(".")) continue;
    const full = join(home, entry);
    try {
      const stat = lstatSync(full);
      if (stat.isFile()) out.set(entry, sha256(readFileSync(full)));
    } catch {}
  }
  return out;
}

function hashesEqual(a: ReadonlyMap<string, string>, b: ReadonlyMap<string, string>): boolean {
  if (a.size !== b.size) return false;
  for (const [k, v] of a) if (b.get(k) !== v) return false;
  return true;
}

function writeAtomic(file: string, content: string) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmp, content, "utf8");
  renameSync(tmp, file);
}

function pruneEmptyDirs(root: string) {
  if (!existsSync(root)) return;
  const walk = (dir: string): boolean => {
    let entries = readdirSync(dir);
    for (const entry of entries) {
      const full = join(dir, entry);
      try {
        if (lstatSync(full).isDirectory() && walk(full)) rmSync(full, { recursive: true, force: true });
      } catch {}
    }
    entries = readdirSync(dir);
    return entries.length === 0;
  };
  for (const entry of readdirSync(root)) {
    const full = join(root, entry);
    try {
      if (lstatSync(full).isDirectory() && walk(full)) rmSync(full, { recursive: true, force: true });
    } catch {}
  }
}

const slugOf = (title: string | null, index: number) => {
  const s = (title ?? "chat")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  return `${String(index + 1).padStart(2, "0")}-${s || "chat"}.md`;
};

/** Stable per-bot staging root under os.tmpdir(), in an owner-only (0700) base folder. */
export function stagingDirOf(botId: string) {
  const safe = botId.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64) || "bot";
  const uid = process.getuid?.();
  const base = join(tmpdir(), `homebot-dream-${uid ?? "user"}`);
  mkdirSync(base, { recursive: true, mode: 0o700 });
  const stat = lstatSync(base);
  if (stat.isSymbolicLink() || !stat.isDirectory() || (uid !== undefined && stat.uid !== uid)) {
    throw new Error(`Unsafe staging base directory: ${base}`);
  }
  chmodSync(base, 0o700);
  return join(base, safe);
}

/**
 * Builds an isolated AutoDream staging workspace containing a full copy of `<home>/memory/`
 * and exported read-only transcripts under `chats/`.
 */
export function prepareStaging(home: string, botId: string, chats: DreamChat[], root = stagingDirOf(botId)): Staging {
  cleanupStaging(root);
  // Memory tools name a project after the cwd's last segment: the bot's folder name groups these runs with the bot.
  const dir = join(root, basename(home));
  const memoryDir = join(dir, "memory");
  const chatsDir = join(dir, "chats");
  mkdirSync(memoryDir, { recursive: true, mode: 0o700 });
  mkdirSync(chatsDir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {}

  const liveMemoryDir = join(home, "memory");
  const { files: beforeFiles, skipped: skippedPaths } = scanLiveMemory(liveMemoryDir);
  const beforeHashes = new Map([...beforeFiles].map(([k, v]) => [k, sha256(v)]));
  const homeGuard = hashHomeRoot(home);

  for (const [rel, content] of beforeFiles) {
    const dest = join(memoryDir, ...rel.split("/"));
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, content, "utf8");
  }
  if (!beforeFiles.has(MEMORY_FILE)) {
    writeFileSync(join(memoryDir, MEMORY_FILE), MEMORY_SEED, "utf8");
  }

  let left = DREAM_CHATS.total;
  const indexLines: string[] = ["# Recent Chats Since Last Tidy-up", ""];
  let writtenChats = 0;
  for (const chat of chats.slice(0, DREAM_CHATS.max)) {
    if (left <= 0) break;
    const formatted = chat.lines
      .map(({ by, text }) => `**${by === "owner" ? "Owner" : "You"}:** ${text.replace(/\s+/g, " ").trim()}`)
      .join("\n\n")
      .slice(-Math.min(DREAM_CHATS.chars, left));
    if (!formatted) break;
    left -= formatted.length;
    const filename = slugOf(chat.title, writtenChats);
    const title = chat.title || "Untitled chat";
    const body = `# Chat: ${title}\n\n${formatted}\n`;
    writeFileSync(join(chatsDir, filename), body, "utf8");
    indexLines.push(`- \`chats/${filename}\` — ${title} (${chat.lines.length} messages, ${formatted.length} chars)`);
    writtenChats++;
  }
  if (writtenChats === 0) indexLines.push("(No new chats since the last tidy-up.)");
  const chatIndex = `${indexLines.join("\n")}\n`;
  writeFileSync(join(chatsDir, "INDEX.md"), chatIndex, "utf8");

  const memoryList = [...beforeFiles.keys()].sort();
  return { root, dir, memoryDir, chatsDir, beforeFiles, beforeHashes, skippedPaths, homeGuard, chatCount: writtenChats, chatIndex, memoryList };
}

export function cleanupStaging(root: string) {
  rmSync(root, { recursive: true, force: true });
}

/** How to shorten `MEMORY.md` without dropping facts, shared by the nightly prompt and the follow-up turn. */
const DEMOTE_STEPS = `Demote its longest lines one by one, longest (in bytes) first, until it is around ${INDEX_BYTE_TARGET} bytes and within ${INDEX_LINE_CAP} lines. To demote a line, first put its full line, word for word, into the topic file it belongs to (unless it is already there), then replace it in \`${MEMORY_FILE}\` with a one-sentence summary (same date) plus that file's pointer (\`memory/<topic>.md\`). A demotion moves a fact, it never drops one.`;

/** Four-phase AutoDream prompt tailored for isolated `./memory/` + `./chats/` consolidation. */
export function dreamPrompt(home: string, staging: Staging, today: string, signals: readonly StructureSignal[] = []): string {
  const soul = (readUtf8(join(home, "SOUL.md")) ?? "").trim().slice(0, SOUL_PREVIEW_CHARS);
  const memListing = staging.memoryList.length
    ? staging.memoryList.map((f) => `- memory/${f}`).join("\n")
    : "- memory/MEMORY.md (seed)";
  const index = staging.beforeFiles.get(MEMORY_FILE) ?? MEMORY_SEED;
  const indexBytes = byteCount(index);
  const indexLines = lineCount(index);
  const nearCap = indexBytes > INDEX_BYTE_SOFT_CAP || indexLines > INDEX_LINE_CAP;

  return [
    `AutoDream memory consolidation (today is ${today}).`,
    "",
    "You are running in an isolated staging workspace containing:",
    "- `./memory/` — a writable copy of your bot's memory directory. You have full freedom to create, edit, merge, reorganize, and rewrite files inside `./memory/`. Homebot validates `./memory/` and syncs it back after your turn.",
    "- `./chats/` — read-only transcripts of chats since the last tidy-up (listed below and in `./chats/INDEX.md`).",
    "",
    "STRICT BOUNDARY:",
    "- Use ONLY file reading, editing, and writing tools. Do NOT run shell commands or external MCP tools (every file you need is already listed below).",
    "- Only read `./chats/` and read/write files inside `./memory/` using relative paths.",
    "- Never touch or reference files outside `./memory/` (never edit SOUL.md, AGENTS.md, skills, or parent paths).",
    "- To delete an obsolete topic file inside `./memory/`, replace its entire contents with `<!-- DELETE -->`.",
    "",
    ...(soul ? ["Bot identity (read-only reference from SOUL.md):", "```", soul, "```", ""] : []),
    "Current files in `./memory/`:",
    memListing,
    "",
    "Recent chats available in `./chats/`:",
    staging.chatIndex.trimEnd(),
    "",
    "Follow these four phases carefully:",
    "",
    "## Phase 1: Orient",
    "- Read `./memory/MEMORY.md` and inspect existing topic files in `./memory/` to understand the current structure.",
    `- Treat \`./memory/${TIDY_LOG}\` and \`./memory/${ARCHIVE_FILE}\` as audit/history only — NEVER treat entries from \`${TIDY_LOG}\` or \`${ARCHIVE_FILE}\` as sources for new memories (avoid recursive consolidation).`,
    "",
    "## Phase 2: Gather Recent Signal",
    "- Read the relevant chat files in `./chats/` (listed above and in `./chats/INDEX.md`).",
    "- Extract only high-signal durable knowledge: facts the owner stated, decisions made, preferences/rules established, lessons from owner corrections, and updates that contradict older memories.",
    "- Ignore one-off troubleshooting noise, open questions, hypotheticals, anything from someone other than the owner, and NEVER store secrets, tokens, API keys, or passwords.",
    "",
    "## Phase 3: Consolidate & Rewrite Topic Wikis",
    "- Merge new facts into topic files (`memory/<topic>.md`), deduplicating and rewriting the sections you touch so they read like clean, structured reference wikis rather than append-only logs.",
    `- Convert relative time words ("yesterday", "last week", "next month") into absolute \`YYYY-MM-DD\` dates using today (${today}).`,
    "- Resolve contradictions: update outdated facts to reflect the latest decision; prefer consolidating into existing topic files instead of creating tiny single-fact files (only start a new topic file when a theme has roughly 3+ related facts or multi-section detail).",
    "- File each fact in the topic file a future chat would open for it by name. Do NOT put a fact into a broad or loosely related file just because that file exists: when recent chats bring 3+ facts about a domain no topic file covers, start a new topic file for it. Splitting or renaming existing files is left to the weekly structure review.",
    ...(signals.some((x) => x.kind === "catch-all" || x.kind === "large")
      ? [
          "- These files are already broad; do not add facts from a new domain to them:",
          ...signals.filter((x) => x.kind === "catch-all" || x.kind === "large").map((x) => `  - ${signalText(x)}`),
        ]
      : []),
    "- Topic filenames should be lowercase words joined by hyphens (`memory/<topic>.md`).",
    `- When retiring or replacing a meaningful dated fact, append a brief record to \`./memory/${ARCHIVE_FILE}\` (e.g. \`- YYYY-MM-DD ~~old fact~~ · replaced ${today}\` or \`- YYYY-MM-DD old fact · archived ${today}\`). Never delete or truncate existing entries in \`${ARCHIVE_FILE}\`.`,
    "",
    "## Phase 4: Prune & Index `MEMORY.md` + Audit Log",
    `- Keep \`./memory/${MEMORY_FILE}\` a crisp top-level index of roughly ${TARGET_FACTS} facts or fewer, and STRICTLY at most ${INDEX_LINE_CAP} lines and ${INDEX_BYTE_CAP / 1024} KB (if it started over either, make it strictly shorter on that measure).`,
    `- Keep the header (\`# Memory\` + intro line), one short fact per line (\`- YYYY-MM-DD <fact>\`, newest / most actively used near the top), and clear pointers to topic files (\`memory/<topic>.md\`).`,
    "- Keep each index line under about 150 characters (about 60 for Chinese/CJK text: the cap counts UTF-8 bytes, 3 per CJK character): move versions, ids and multi-clause detail into the topic file and leave a one-sentence summary plus its pointer.",
    `- \`${MEMORY_FILE}\` is ${indexBytes} bytes and ${indexLines} lines right now. You cannot measure it yourself; Homebot measures it after your turn.`,
    ...(nearCap
      ? [
          `- That is near or over the cap, so shorten it as your last step, after merging the new facts and even if the chats brought nothing new. ${DEMOTE_STEPS}`,
        ]
      : []),
    "- State-like facts (versions, open PRs, deploy status): one line per subject ending in `(as of YYYY-MM-DD)`, rewritten in place when the state changes and removed once it is done.",
    "- Move near the top any existing fact that was actively used or reaffirmed in recent chats, keeping its date: the date says when the fact became true.",
    "- Keep undated index/link lines (e.g. `- [Title](file.md) — note`) unless clearly obsolete; preserve existing ` · from: ` marks when keeping those lines.",
    `- ONLY if you made real changes to \`${MEMORY_FILE}\` or topic files, prepend a concise entry at the top of \`./memory/${TIDY_LOG}\` (\`## ${today} · <N> chats\` followed by 2–5 short bullets explaining what was added, merged/rewritten, or archived and why), keeping prior entries below it. If nothing needed changing, leave all files in \`./memory/\` untouched.`,
    "",
    "When finished, reply with a concise 1–3 sentence summary of what you consolidated (or say that nothing needed changing).",
  ].join("\n");
}

/** Weekly structure review prompt: reorganize topic files without adding, changing or dropping facts. */
export function restructurePrompt(home: string, staging: Staging, report: StructureReport, today: string): string {
  const soul = (readUtf8(join(home, "SOUL.md")) ?? "").trim().slice(0, SOUL_PREVIEW_CHARS);
  const logDirs = LOG_DIRS.map((d) => `\`./memory/${d}/\``).join(", ");
  return [
    `Weekly memory structure review (today is ${today}).`,
    "",
    "You are running in an isolated staging workspace. `./memory/` is a writable copy of your bot's memory directory; Homebot validates it and syncs it back after your turn. There are no chats to read: this review changes how memory is organized, never what it says.",
    "",
    "STRICT BOUNDARY:",
    "- Use ONLY file reading, editing, and writing tools. Do NOT run shell commands or external MCP tools.",
    "- Only read and write files inside `./memory/` using relative paths. Never touch anything outside it.",
    "- To delete a topic file (after moving all of its content elsewhere), replace its entire contents with `<!-- DELETE -->`. To rename one, write the new file and delete the old one this way.",
    `- Leave \`./memory/${ARCHIVE_FILE}\` (append-only history), ${logDirs} (dated logs) and any \`./memory/imported-*.md\` (preserved reference imports) as they are, except that you may append facts to \`${ARCHIVE_FILE}\`.`,
    "",
    ...(soul ? ["Bot identity (read-only reference from SOUL.md):", "```", soul, "```", ""] : []),
    "Structure report (computed by Homebot; these signals are hints from counting, not orders):",
    structureReportText(report),
    "",
    "## Goal",
    "Each topic file should cover ONE domain, so that a future chat looking something up can tell from the file name alone which file to open (e.g. `reimbursements.md`, `daily-briefing.md`). A file that mixes unrelated domains, or has a generic name like notes / misc / workflows, makes facts hard to find. Many tiny files are just as bad: a domain with fewer than about 3 facts belongs in a related file.",
    "",
    "## Steps",
    "1. Read `./memory/MEMORY.md` and every topic file.",
    "2. Decide the 3 most valuable structural changes, in order of value: splitting a catch-all or mixed file into per-domain files, merging tiny or overlapping files, renaming a vague file, moving misplaced facts, removing exact duplicates, fixing pointers. One split of one file into several files counts as one change.",
    "3. Make those (at most 3) changes. If nothing clearly needs changing, change nothing.",
    "4. Update the topic-file pointers in `./memory/MEMORY.md` (`memory/<topic>.md` mentions and `[Title](file.md)` links) so none points to a missing file and every topic file is referenced.",
    "",
    "## Rules",
    "- MOVE facts, do not rewrite them: keep each fact line's wording, date and ` · from: ` marks as they are. You may write new headings and one-line file intros.",
    "- Never add new facts, and never drop facts. Exact duplicates may be reduced to one copy. A fact that is clearly obsolete goes to `archive.md` (`- YYYY-MM-DD old fact · archived " + today + "`), not into the void.",
    `- In \`MEMORY.md\`, change only topic-file pointers, except that you may demote an overlong line (over about 150 characters): first put its full line, word for word, into the topic file it belongs to, then shorten it in \`MEMORY.md\` to a one-sentence summary (same date) plus that file's pointer. While \`MEMORY.md\` is over ${INDEX_BYTE_CAP / 1024} KB, demote its longest lines until it is under (demotions do not count toward the 3 changes).`,
    "- Topic filenames: lowercase words joined by hyphens, named after the domain. Never create files named notes, misc, general, other, workflows, or similar.",
    "- Homebot checks afterwards that every fact can still be found and that no new facts appeared; a review that loses many facts is discarded.",
    "",
    "## Log",
    `If you changed anything, prepend an entry at the top of \`./memory/${TIDY_LOG}\` (keep prior entries below it): \`## ${today} · structure review\`, then one bullet per change (what moved where, and why), one bullet per flagged file you left alone (why it is fine as it is), and a \`Pending:\` bullet listing further changes you would suggest for a later review, plus state-like facts (versions, open PRs, deploy status) whose \`(as of YYYY-MM-DD)\` is more than 14 days old, to recheck, and rule-like entries (standing instructions on how to work) the owner might promote to SOUL.md (never edit SOUL.md yourself). If you changed nothing, leave every file untouched.`,
    "",
    "When finished, reply with a concise 1–3 sentence summary of the changes (or say that the structure is fine as it is).",
  ].join("\n");
}

const DELETE_MARKER = /^<!--\s*DELETE\s*-->$/i;

/** Scans candidate staging/memory/, checking for symlinks, unsafe paths, and oversized files. */
function scanCandidate(root: string): { files: Map<string, string> } | { refused: string } {
  const files = new Map<string, string>();
  if (!existsSync(root)) return { refused: DREAM_FAILURES.missingMemory };
  let failure: string | null = null;

  const walk = (dir: string, prefix: string) => {
    if (failure) return;
    for (const entry of readdirSync(dir).sort()) {
      if (entry.startsWith(".")) continue;
      if (entry.includes("/") || entry.includes("\\") || entry.includes("\0")) {
        failure = DREAM_FAILURES.unsafePath;
        return;
      }
      const full = join(dir, entry);
      const stat = lstatSync(full);
      if (stat.isSymbolicLink()) {
        failure = DREAM_FAILURES.unsafePath;
        return;
      }
      const rel = prefix ? `${prefix}/${entry}` : entry;
      if (stat.isDirectory()) {
        walk(full, rel);
      } else if (stat.isFile()) {
        const limit = rel === MEMORY_FILE ? MAX_MEMORY_BYTES : MAX_FILE_BYTES;
        if (stat.size > limit) {
          failure = rel === MEMORY_FILE ? DREAM_FAILURES.memoryTooBig : DREAM_FAILURES.fileTooBig;
          return;
        }
        const text = readFileSync(full, "utf8");
        // Explicit <!-- DELETE --> on non-MEMORY.md files counts as deletion (lets tool-restricted agents remove obsolete topics).
        if (rel !== MEMORY_FILE && DELETE_MARKER.test(text.trim())) continue;
        files.set(rel, text);
      }
    }
  };

  walk(root, "");
  return failure ? { refused: failure } : { files };
}

/** Strips newly introduced secret-looking lines across all candidate files. */
function stripNewSecrets(beforeFiles: ReadonlyMap<string, string>, candidate: Map<string, string>): number {
  const known = new Set<string>();
  for (const content of beforeFiles.values()) {
    for (const line of content.split(/\r?\n/)) known.add(line.trim());
  }
  let dropped = 0;
  for (const [rel, content] of [...candidate]) {
    const eol = content.includes("\r\n") ? "\r\n" : "\n";
    const lines = content.split(/\r?\n/);
    const kept: string[] = [];
    let fileDropped = 0;
    for (const line of lines) {
      if (!known.has(line.trim()) && looksSecret(line)) {
        dropped++;
        fileDropped++;
      } else {
        kept.push(line);
      }
    }
    if (fileDropped > 0) {
      const next = kept.join(eol);
      if (rel !== MEMORY_FILE && next.trim() === "") candidate.delete(rel);
      else candidate.set(rel, next);
    }
  }
  return dropped;
}

/** Checks if `rel` collides with any skipped (symlink/oversized) live path or traverses a live symlink directory. */
function collidesWithProtected(liveMemoryDir: string, skippedPaths: ReadonlyMap<string, "symlink" | "oversized">, rel: string): boolean {
  if (skippedPaths.has(rel)) return true;
  for (const skipped of skippedPaths.keys()) {
    if (rel.startsWith(`${skipped}/`) || skipped.startsWith(`${rel}/`)) return true;
  }
  return hasSymlinkSegment(liveMemoryDir, rel);
}

/** Validates staged AutoDream output against hard safety rails and concurrency checks before committing. */
export function validateDream(home: string, staging: Staging): { result: DreamValidation } | { refused: string } {
  // 1. Ensure nothing outside memory/ (and homebot.json) in <home> was modified.
  if (!hashesEqual(staging.homeGuard, hashHomeRoot(home))) {
    return { refused: DREAM_FAILURES.outsideTouched };
  }

  // 2. Ensure live <home>/memory/ was not modified concurrently by a chat or owner.
  const liveMemoryDir = join(home, "memory");
  const liveScan = scanLiveMemory(liveMemoryDir);
  const liveHashes = new Map([...liveScan.files].map(([k, v]) => [k, sha256(v)]));
  if (!hashesEqual(staging.beforeHashes, liveHashes)) {
    return { refused: DREAM_FAILURES.concurrentChange };
  }

  // 3. Scan staged memory/ safely.
  const scanned = scanCandidate(staging.memoryDir);
  if ("refused" in scanned) return scanned;
  const candidate = scanned.files;

  // 4. Refuse writes that collide with live symlinks or oversized (>256 KB) files.
  const allSkipped = new Map([...staging.skippedPaths, ...liveScan.skipped]);
  for (const rel of candidate.keys()) {
    if (collidesWithProtected(liveMemoryDir, allSkipped, rel)) {
      return { refused: DREAM_FAILURES.protectedPath };
    }
  }

  // 5. Strip any newly added secret-looking lines.
  const dropped = stripNewSecrets(staging.beforeFiles, candidate);

  // 6. Hard rails on MEMORY.md.
  const beforeMemory = staging.beforeFiles.get(MEMORY_FILE) ?? MEMORY_SEED;
  const afterMemory = candidate.get(MEMORY_FILE);
  if (!afterMemory || !afterMemory.trim()) return { refused: DREAM_FAILURES.missingMemory };
  if (facts(beforeMemory).length > 0 && facts(afterMemory).length === 0) {
    return { refused: DREAM_FAILURES.missingMemory };
  }
  // Lines and bytes alike: past a cap, an index that was within it is refused, one already over it must shrink.
  for (const [measure, cap] of [[lineCount, INDEX_LINE_CAP], [byteCount, INDEX_BYTE_CAP]] as const) {
    const after = measure(afterMemory);
    if (after <= cap) continue;
    const before = measure(beforeMemory);
    if (before <= cap) return { refused: DREAM_FAILURES.memoryTooLong };
    if (after >= before) return { refused: DREAM_FAILURES.memoryNotShorter };
  }

  // 7. Hard rails on append-oriented archive.md and tidy-log.md.
  const beforeArchive = staging.beforeFiles.get(ARCHIVE_FILE);
  if (beforeArchive && beforeArchive.trim().length > 0) {
    const afterArchive = candidate.get(ARCHIVE_FILE);
    if (!afterArchive || afterArchive.length < beforeArchive.length * 0.5) {
      return { refused: DREAM_FAILURES.archiveShrank };
    }
  }
  const beforeLog = staging.beforeFiles.get(TIDY_LOG);
  if (beforeLog && beforeLog.trim().length > 0) {
    const afterLog = candidate.get(TIDY_LOG);
    if (!afterLog || afterLog.length < beforeLog.length * 0.5) {
      return { refused: DREAM_FAILURES.logShrank };
    }
  }

  // 8. Compute substantive changes (excluding tidy-log.md so log-only churn is a no-op).
  const files: FileChange[] = [];
  const removed: string[] = [];
  const allPaths = new Set([...staging.beforeFiles.keys(), ...candidate.keys()]);
  let substantiveChanged = false;

  for (const rel of [...allPaths].sort()) {
    const prev = staging.beforeFiles.get(rel);
    const next = candidate.get(rel);
    if (prev === next) continue;
    // A missing MEMORY.md seeded into staging with no further edits is not a real change.
    if (rel === MEMORY_FILE && prev === undefined && next === MEMORY_SEED) continue;
    if (rel === TIDY_LOG) continue;
    substantiveChanged = true;
    if (next === undefined) {
      removed.push(rel);
      if (rel !== MEMORY_FILE) files.push({ path: rel, status: "removed" });
    } else if (prev === undefined) {
      if (rel !== MEMORY_FILE) files.push({ path: rel, status: "added" });
    } else {
      if (rel !== MEMORY_FILE) files.push({ path: rel, status: "updated" });
    }
  }

  // 9. Guard against catastrophic directory wipe.
  const beforeNonLog = [...staging.beforeFiles.entries()].filter(([k]) => k !== TIDY_LOG);
  if (beforeNonLog.length >= 3) {
    const deletedCount = removed.filter((r) => r !== TIDY_LOG).length;
    const beforeBytes = beforeNonLog.reduce((sum, [, v]) => sum + v.length, 0);
    const afterBytes = [...candidate.entries()].filter(([k]) => k !== TIDY_LOG).reduce((sum, [, v]) => sum + v.length, 0);
    if (deletedCount > beforeNonLog.length / 2 && beforeBytes > 200 && afterBytes < beforeBytes * 0.2) {
      return { refused: DREAM_FAILURES.catastrophicWipe };
    }
  }

  const memoryDiff = diff(beforeMemory, afterMemory);
  const beforeDates = new Map<string, string>();
  for (const f of facts(beforeMemory)) {
    if (!f.date) continue;
    const k = f.text.replace(/\s+/g, " ").trim();
    const prev = beforeDates.get(k);
    if (!prev || f.date > prev) beforeDates.set(k, f.date);
  }
  let refreshed = 0;
  for (const f of facts(afterMemory)) {
    if (!f.date) continue;
    const k = f.text.replace(/\s+/g, " ").trim();
    const prev = beforeDates.get(k);
    if (prev && f.date > prev) refreshed++;
  }
  return {
    result: {
      changed: substantiveChanged,
      candidate,
      removed,
      files,
      memoryDiff,
      refreshed,
      dropped,
    },
  };
}

/** The follow-up turn for a run whose only problem is `MEMORY.md`'s size, which the agent cannot measure itself; else null. */
export function oversizePrompt(home: string, staging: Staging): string | null {
  const validated = validateDream(home, staging);
  if (!("refused" in validated)) return null;
  if (validated.refused !== DREAM_FAILURES.memoryTooLong && validated.refused !== DREAM_FAILURES.memoryNotShorter) return null;
  const index = readUtf8(join(staging.memoryDir, MEMORY_FILE)) ?? "";
  return [
    `Homebot measured \`./memory/${MEMORY_FILE}\` after your turn: ${byteCount(index)} bytes and ${lineCount(index)} lines, against a cap of ${INDEX_BYTE_CAP} bytes and ${INDEX_LINE_CAP} lines. As it is, all of your changes would be discarded.`,
    "",
    `${DEMOTE_STEPS} Change nothing else, except the entry you wrote in \`./memory/${TIDY_LOG}\` if it no longer matches. The same boundaries apply: file tools only, inside \`./memory/\`.`,
    "",
    "When finished, reply with a concise 1–3 sentence summary of the whole run, not only of this step.",
  ].join("\n");
}

/** Extracts a concise human-readable note (1-2 sentences) from the agent's final reply. */
export function extractNote(reply: string): string {
  const cleaned = reply
    .replace(/```[\s\S]*?```/g, "")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return "";
  return cleaned.length > 260 ? `${cleaned.slice(0, 257).trimEnd()}…` : cleaned;
}

const LOG_HEADER = "# Memory Tidy Log\n\nAudit log of automatic memory consolidations (not a memory source).\n\n";

function prependTidyLogText(prevLog: string | undefined, entry: string): string {
  if (!prevLog || !prevLog.trim()) return `${LOG_HEADER}${entry}`;
  const stripped = prevLog.replace(/^# Memory Tidy Log[^\n]*\n+(?:Audit log[^\n]*\n+)?/, "");
  return `${LOG_HEADER}${entry}\n${stripped.trimStart()}`;
}

/** Ensures memory/tidy-log.md receives a readable entry when substantive changes happened and the agent didn't write one. */
export function ensureTidyLog(
  beforeFiles: ReadonlyMap<string, string>,
  candidate: Map<string, string>,
  meta: { today: string; chats: number; added: number; removed: number; files: FileChange[]; note: string; title?: string },
  skippedPaths: ReadonlyMap<string, "symlink" | "oversized"> = new Map(),
) {
  if (skippedPaths.has(TIDY_LOG)) return;
  const prevLog = beforeFiles.get(TIDY_LOG);
  const nextLog = candidate.get(TIDY_LOG);
  if (nextLog !== undefined && nextLog !== prevLog) return;

  const bullets: string[] = [];
  if (meta.note) bullets.push(`- **Summary**: ${meta.note}`);
  if (meta.added || meta.removed) bullets.push(`- **MEMORY.md**: +${meta.added} / −${meta.removed} lines`);
  if (meta.files.length) {
    const list = meta.files.map((f) => `\`memory/${f.path}\` (${f.status})`).join(", ");
    bullets.push(`- **Files**: ${list}`);
  }
  const entry = `## ${meta.today} · ${meta.title ?? `${meta.chats} chat${meta.chats === 1 ? "" : "s"}`}\n${bullets.join("\n")}\n`;
  candidate.set(TIDY_LOG, prependTidyLogText(prevLog, entry));
}

/** Prepends a Restore audit entry to live `memory/tidy-log.md` (append-only; never deleted or rewound). */
export function appendRestoreLog(
  home: string,
  info: { today: string; targetId: string; targetAt?: number; targetBy?: ChangeRecord["by"] },
  skippedPaths: ReadonlyMap<string, "symlink" | "oversized"> = new Map(),
) {
  const dir = join(home, "memory");
  if (skippedPaths.has(TIDY_LOG) || hasSymlinkSegment(dir, TIDY_LOG)) return;
  const file = join(dir, TIDY_LOG);
  const prev = readUtf8(file) ?? undefined;
  const when = info.targetAt ? dateOf(info.targetAt) : "earlier";
  const kind = info.targetBy === "restore" ? "restore" : info.targetBy === "restructure" ? "structure review" : "tidy-up";
  const entry = `## ${info.today} · restored\n- Restored \`memory/\` to before ${when} ${kind} (\`${info.targetId.slice(0, 8)}\`).\n`;
  writeAtomic(file, prependTidyLogText(prev, entry));
}

// --- per-change storage in `<home>/.homebot/changes/<id>/`

const changesRoot = (home: string) => join(home, ".homebot", "changes");
export const changeDirOf = (home: string, id: string) => join(changesRoot(home), id);
const changeMetaFile = (home: string, id: string) => join(changeDirOf(home, id), "change.json");
export const changeBeforeDir = (home: string, id: string) => join(changeDirOf(home, id), "before");
export const changeAfterDir = (home: string, id: string) => join(changeDirOf(home, id), "after");

function writeTree(dest: string, files: ReadonlyMap<string, string>) {
  rmSync(dest, { recursive: true, force: true });
  mkdirSync(dest, { recursive: true });
  for (const [rel, content] of files) {
    if (rel === TIDY_LOG) continue;
    const full = join(dest, ...rel.split("/"));
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content, "utf8");
  }
}

/** Saves the pre-change `<home>/memory/` tree (excluding `tidy-log.md`) under `.homebot/changes/<id>/before/`. */
export function saveBeforeSnapshot(home: string, id: string, files: ReadonlyMap<string, string>) {
  writeTree(changeBeforeDir(home, id), files);
}

/** Removes an unused/no-op change directory completely. */
export function removeChangeDir(home: string, id: string) {
  rmSync(changeDirOf(home, id), { recursive: true, force: true });
}

/** Removes `after/` and `change.json` while keeping `before/` intact if live sync fails mid-commit. */
export function rollbackChangeCommit(home: string, id: string) {
  rmSync(changeAfterDir(home, id), { recursive: true, force: true });
  rmSync(changeMetaFile(home, id), { force: true });
}

/**
 * Commits a change directory: writes only the modified/added files (excluding `tidy-log.md`) to `after/`,
 * then atomically writes `change.json` last as the commit marker.
 */
export function commitChangeRecord(
  home: string,
  record: ChangeRecord,
  beforeFiles: ReadonlyMap<string, string>,
  afterFiles: ReadonlyMap<string, string>,
) {
  const written = new Map<string, string>();
  for (const [rel, content] of afterFiles) {
    if (rel === TIDY_LOG) continue;
    if (beforeFiles.get(rel) !== content) written.set(rel, content);
  }
  if (beforeFiles.has(MEMORY_FILE) && !afterFiles.has(MEMORY_FILE)) {
    written.set(MEMORY_FILE, "");
  }
  if (written.size > 0) writeTree(changeAfterDir(home, record.id), written);
  writeAtomic(changeMetaFile(home, record.id), `${JSON.stringify(record, null, 2)}\n`);
}

export function readChangeRecord(home: string, id: string): ChangeRecord | null {
  try {
    const raw = JSON.parse(readFileSync(changeMetaFile(home, id), "utf8"));
    if (raw && typeof raw === "object" && raw.v === 2 && typeof raw.id === "string" && typeof raw.at === "number") {
      return raw as ChangeRecord;
    }
  } catch {}
  return null;
}

export function hasBeforeSnapshot(home: string, id: string): boolean {
  try {
    return lstatSync(changeBeforeDir(home, id)).isDirectory();
  } catch {
    return false;
  }
}

/** Lists all committed changes under `.homebot/changes/`, newest first by `change.json.at`. */
export function listChanges(home: string): ChangeRecord[] {
  const root = changesRoot(home);
  if (!existsSync(root)) return [];
  const out: ChangeRecord[] = [];
  for (const entry of readdirSync(root)) {
    const rec = readChangeRecord(home, entry);
    if (rec) out.push(rec);
  }
  return out.sort((a, b) => b.at - a.at || b.id.localeCompare(a.id));
}

/** Computes `MEMORY.md` added/removed lines on demand from `before/` + `after/` (or `legacyLines` fallback). */
export function changeMemoryLines(home: string, record: ChangeRecord): { added: string[]; removed: string[] } {
  const afterMemPath = join(changeAfterDir(home, record.id), MEMORY_FILE);
  if (existsSync(afterMemPath)) {
    const beforeMem = readUtf8(join(changeBeforeDir(home, record.id), MEMORY_FILE)) ?? "";
    const afterMem = readUtf8(afterMemPath) ?? "";
    const d = diff(beforeMem, afterMem);
    return { added: d.added.map((l) => l.line), removed: d.removed.map((l) => l.line) };
  }
  if (record.legacyLines) return record.legacyLines;
  return { added: [], removed: [] };
}

/**
 * Prunes `.homebot/changes/` by `change.json.at` (NOT filesystem mtime): keeps the newest `maxKeep`
 * committed changes, and keeps at most `ORPHAN_KEEP` uncommitted pre-run crash/refusal backup dirs.
 */
export function pruneChanges(home: string, maxKeep = CHANGE_KEEP) {
  const root = changesRoot(home);
  if (!existsSync(root)) return;
  const committed: { id: string; at: number }[] = [];
  const orphans: { id: string; mtime: number }[] = [];

  for (const entry of readdirSync(root)) {
    const full = join(root, entry);
    let stat;
    try {
      stat = lstatSync(full);
    } catch {
      continue;
    }
    if (!stat.isDirectory()) continue;
    const rec = readChangeRecord(home, entry);
    if (rec) committed.push({ id: entry, at: rec.at });
    else orphans.push({ id: entry, mtime: stat.mtimeMs });
  }

  committed.sort((a, b) => b.at - a.at || b.id.localeCompare(a.id));
  for (const c of committed.slice(maxKeep)) {
    rmSync(join(root, c.id), { recursive: true, force: true });
  }

  orphans.sort((a, b) => b.mtime - a.mtime);
  for (const o of orphans.slice(ORPHAN_KEEP)) {
    rmSync(join(root, o.id), { recursive: true, force: true });
  }
}

/**
 * Atomically syncs `<home>/memory/` to match `targetFiles`: deletes removed files FIRST (so case-only
 * renames on case-insensitive macOS APFS never delete the newly written file), then writes changed files,
 * refusing any symlink traversal along the way. When `preserveTidyLog` is true (Restore), `tidy-log.md`
 * is never overwritten or deleted.
 */
export function syncMemoryTree(
  home: string,
  targetFiles: ReadonlyMap<string, string>,
  currentFiles: ReadonlyMap<string, string> = readMemoryTree(join(home, "memory")),
  opts: { preserveTidyLog?: boolean } = {},
) {
  const dir = join(home, "memory");
  mkdirSync(dir, { recursive: true });
  const skip = (rel: string) => !!opts.preserveTidyLog && rel === TIDY_LOG;

  for (const rel of targetFiles.keys()) {
    if (skip(rel)) continue;
    if (hasSymlinkSegment(dir, rel)) throw new Error(DREAM_FAILURES.protectedPath);
  }
  for (const rel of currentFiles.keys()) {
    if (skip(rel)) continue;
    if (!targetFiles.has(rel) && hasSymlinkSegment(dir, rel)) throw new Error(DREAM_FAILURES.protectedPath);
  }
  // Delete removed paths before writing new ones so case-only renames (Hosts.md -> hosts.md) work on APFS.
  for (const rel of currentFiles.keys()) {
    if (skip(rel) || targetFiles.has(rel)) continue;
    rmSync(join(dir, ...rel.split("/")), { force: true });
  }
  for (const [rel, content] of targetFiles) {
    if (skip(rel) || currentFiles.get(rel) === content) continue;
    writeAtomic(join(dir, ...rel.split("/")), content);
  }
  pruneEmptyDirs(dir);
}

/**
 * Restores `<home>/memory/` from `.homebot/changes/<targetId>/before/`, saving the live state as a new
 * reversible change directory (`restoreId`) with `before/` + `after/` + `change.json`, preserving live
 * `memory/tidy-log.md` and appending a Restore audit entry to it.
 */
export function restoreChange(home: string, targetId: string, restoreId: string, today: string): ChangeRecord {
  if (!hasBeforeSnapshot(home, targetId)) {
    throw new Error("The snapshot for this change is no longer on disk.");
  }
  const targetRecord = readChangeRecord(home, targetId);
  const liveMemoryDir = join(home, "memory");
  const { files: currentFiles, skipped } = scanLiveMemory(liveMemoryDir);
  const rawTarget = readMemoryTree(changeBeforeDir(home, targetId));
  const targetFiles = new Map([...rawTarget].filter(([rel]) => rel !== TIDY_LOG));

  for (const rel of targetFiles.keys()) {
    if (collidesWithProtected(liveMemoryDir, skipped, rel)) {
      throw new Error(DREAM_FAILURES.protectedPath);
    }
  }

  saveBeforeSnapshot(home, restoreId, currentFiles);
  syncMemoryTree(home, targetFiles, currentFiles, { preserveTidyLog: true });
  appendRestoreLog(home, { today, targetId, targetAt: targetRecord?.at, targetBy: targetRecord?.by }, skipped);

  const afterHash = hashMemoryTree(liveMemoryDir);
  const beforeMemory = currentFiles.get(MEMORY_FILE) ?? "";
  const afterMemory = targetFiles.get(MEMORY_FILE) ?? "";
  const memoryDiff = diff(beforeMemory, afterMemory);
  const counts = diffCounts(
    groupMemoryDiff(
      memoryDiff.added.map((l) => l.line),
      memoryDiff.removed.map((l) => l.line),
    ),
  );

  const files: FileChange[] = [];
  const all = new Set([...currentFiles.keys(), ...targetFiles.keys()]);
  for (const rel of [...all].sort()) {
    if (rel === MEMORY_FILE || rel === TIDY_LOG) continue;
    const prev = currentFiles.get(rel);
    const next = targetFiles.get(rel);
    if (prev === next) continue;
    files.push({ path: rel, status: next === undefined ? "removed" : prev === undefined ? "added" : "updated" });
  }

  const record: ChangeRecord = {
    v: 2,
    id: restoreId,
    at: Date.now(),
    by: "restore",
    of: targetId,
    files,
    afterHash,
    counts,
    moved: 0,
    refreshed: 0,
    dropped: 0,
  };
  commitChangeRecord(home, record, currentFiles, targetFiles);
  return record;
}

// --- idempotent lazy migration from v1 (`tidy.json` + `.homebot/snapshots/`) to v2 (`.homebot/changes/`)

export interface LegacyV1Row {
  id: string;
  at: number;
  by?: "tidy-up" | "undo";
  of?: string;
  change?: { added?: { line: string }[]; removed?: { line: string }[] };
  snapshotId?: string;
  afterHash?: string;
  files?: FileChange[];
  note?: string;
}

export interface LegacyV1Last {
  at?: number;
  tookMs?: number;
  chats?: number;
  rowId?: string | null;
  note?: string;
  files?: FileChange[];
  moved?: number;
  refreshed?: number;
  dropped?: number;
}

/**
 * Migrates v1 `history` rows and `.homebot/snapshots/<id>/` folders into `.homebot/changes/<id>/`.
 * Idempotent: skips any change ID already present under `.homebot/changes/`. Returns `lastChangeId`.
 */
export function migrateLegacyHistory(home: string, history: readonly LegacyV1Row[], last?: LegacyV1Last): string | undefined {
  const oldSnapshots = join(home, ".homebot", "snapshots");
  let lastTidyId: string | undefined;

  for (const row of history) {
    if (!row || typeof row.id !== "string" || typeof row.at !== "number") continue;
    const by: "tidy-up" | "restore" = row.by === "undo" ? "restore" : "tidy-up";
    if (by === "tidy-up") lastTidyId = row.id;

    // Move legacy snapshot directory into changes/<id>/before/ if it hasn't been moved yet.
    const snapId = row.snapshotId;
    if (snapId) {
      const oldSnapDir = join(oldSnapshots, snapId);
      const newBefore = changeBeforeDir(home, row.id);
      if (existsSync(oldSnapDir) && !existsSync(newBefore)) {
        mkdirSync(dirname(newBefore), { recursive: true });
        try {
          renameSync(oldSnapDir, newBefore);
        } catch {
          cpSync(oldSnapDir, newBefore, { recursive: true });
          rmSync(oldSnapDir, { recursive: true, force: true });
        }
      }
    }

    if (readChangeRecord(home, row.id)) continue;

    const addedRaw = Array.isArray(row.change?.added) ? row.change.added : [];
    const removedRaw = Array.isArray(row.change?.removed) ? row.change.removed : [];
    const added = addedRaw.map((l) => l?.line).filter((l): l is string => typeof l === "string");
    const removed = removedRaw.map((l) => l?.line).filter((l): l is string => typeof l === "string");
    const counts = diffCounts(groupMemoryDiff(added, removed));
    const isLast = !!last && last.rowId === row.id;
    const record: ChangeRecord = {
      v: 2,
      id: row.id,
      at: row.at,
      by,
      ...(row.of ? { of: row.of } : {}),
      ...(isLast && typeof last.chats === "number" ? { chats: last.chats } : {}),
      ...(isLast && typeof last.tookMs === "number" ? { tookMs: last.tookMs } : {}),
      ...(row.note ? { note: row.note } : isLast && last.note ? { note: last.note } : {}),
      files: Array.isArray(row.files) ? row.files : isLast && Array.isArray(last.files) ? last.files : [],
      // Drop v1 afterHash: v1 included tidy-log.md, so it can never match v2 hashMemoryTree.
      counts,
      moved: isLast && typeof last.moved === "number" ? last.moved : 0,
      refreshed: isLast && typeof last.refreshed === "number" ? last.refreshed : 0,
      dropped: isLast && typeof last.dropped === "number" ? last.dropped : 0,
      ...(added.length || removed.length ? { legacyLines: { added, removed } } : {}),
    };
    writeAtomic(changeMetaFile(home, row.id), `${JSON.stringify(record, null, 2)}\n`);
  }

  // Clean up old snapshots directory if it is now empty.
  if (existsSync(oldSnapshots)) {
    try {
      if (readdirSync(oldSnapshots).length === 0) rmSync(oldSnapshots, { recursive: true, force: true });
    } catch {}
  }

  pruneChanges(home);
  return (last?.rowId && readChangeRecord(home, last.rowId) ? last.rowId : undefined) ?? lastTidyId;
}
