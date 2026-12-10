// AutoDream memory consolidation: isolated staging workspace (memory/ copy + exported chats/),
// four-phase consolidation prompt, post-run safety validation, atomic commit, and full-directory
// snapshot Undo. Pure filesystem/text helpers using only sibling `./memory-lines`.
import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ARCHIVE, type Change, INDEX_LINE_CAP, MEMORY_SEED, TARGET_FACTS, diff, facts, lineCount, looksSecret } from "./memory-lines";

export const TIDY_LOG = "tidy-log.md";
const ARCHIVE_FILE = `${ARCHIVE}.md`;
const MEMORY_FILE = "MEMORY.md";
/** Max single file size accepted from staging (256 KB); MEMORY.md itself stays within the 64 KB loader cap. */
const MAX_FILE_BYTES = 256 * 1024;
const MAX_MEMORY_BYTES = 64 * 1024;
/** Snapshots retained under <home>/.homebot/snapshots/. */
export const SNAPSHOT_KEEP = 15;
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

export const DREAM_FAILURES = {
  outsideTouched: "The tidy-up touched files outside memory/; changes were discarded.",
  concurrentChange: "Memory files changed while tidying; the next tidy-up tries again.",
  unsafePath: "The tidy-up created an unsafe path or symlink in memory/.",
  protectedPath: "The tidy-up attempted to write onto a symlinked or oversized file in memory/.",
  missingMemory: "The tidy-up left MEMORY.md missing or empty.",
  memoryTooBig: `MEMORY.md exceeded ${MAX_MEMORY_BYTES / 1024} KB.`,
  memoryTooLong: `MEMORY.md would exceed ${INDEX_LINE_CAP} lines.`,
  memoryNotShorter: `MEMORY.md stayed over ${INDEX_LINE_CAP} lines without getting shorter.`,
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

/** Deterministic content hash of the entire `<home>/memory/` tree. */
export function hashMemoryTree(root: string): string {
  const files = readMemoryTree(root);
  const h = createHash("sha256");
  for (const [rel, content] of [...files.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    h.update(rel);
    h.update("\0");
    h.update(content);
    h.update("\0");
  }
  return h.digest("hex");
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

/** Stable per-bot staging directory under os.tmpdir() (owner-only 0700) so Paseo reuses one background folder. */
export function stagingDirOf(botId: string) {
  const safe = botId.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64) || "bot";
  const base = join(tmpdir(), `homebot-dream-${process.getuid?.() ?? "user"}`);
  mkdirSync(base, { recursive: true, mode: 0o700 });
  try {
    chmodSync(base, 0o700);
  } catch {}
  return join(base, safe);
}

/**
 * Builds an isolated AutoDream staging workspace containing a full copy of `<home>/memory/`
 * and exported read-only transcripts under `chats/`.
 */
export function prepareStaging(home: string, botId: string, chats: DreamChat[], dir = stagingDirOf(botId)): Staging {
  rmSync(dir, { recursive: true, force: true });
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
  return { dir, memoryDir, chatsDir, beforeFiles, beforeHashes, skippedPaths, homeGuard, chatCount: writtenChats, chatIndex, memoryList };
}

export function cleanupStaging(dir: string) {
  rmSync(dir, { recursive: true, force: true });
}

/** Four-phase AutoDream prompt tailored for isolated `./memory/` + `./chats/` consolidation. */
export function dreamPrompt(home: string, staging: Staging, today: string): string {
  const soul = (readUtf8(join(home, "SOUL.md")) ?? "").trim().slice(0, SOUL_PREVIEW_CHARS);
  const memListing = staging.memoryList.length
    ? staging.memoryList.map((f) => `- memory/${f}`).join("\n")
    : "- memory/MEMORY.md (seed)";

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
    "- Ignore one-off troubleshooting noise, open questions, hypotheticals, work-in-progress tasks, anything from someone other than the owner, and NEVER store secrets, tokens, API keys, or passwords.",
    "",
    "## Phase 3: Consolidate & Rewrite Topic Wikis",
    "- Reorganize, merge, deduplicate, and rewrite topic files (`memory/<topic>.md`) so they read like clean, structured, human-maintainable reference wikis rather than append-only logs.",
    `- Convert relative time words ("yesterday", "last week", "next month") into absolute \`YYYY-MM-DD\` dates using today (${today}).`,
    "- Resolve contradictions: update outdated facts to reflect the latest decision; prefer consolidating into existing topic files instead of creating tiny single-fact files (only start a new topic file when a theme has roughly 3+ related facts or multi-section detail).",
    "- Topic filenames should be lowercase words joined by hyphens (`memory/<topic>.md`).",
    `- When retiring or replacing a meaningful dated fact, append a brief record to \`./memory/${ARCHIVE_FILE}\` (e.g. \`- YYYY-MM-DD ~~old fact~~ · replaced ${today}\` or \`- YYYY-MM-DD old fact · archived ${today}\`). Never delete or truncate existing entries in \`${ARCHIVE_FILE}\`.`,
    "",
    "## Phase 4: Prune & Index `MEMORY.md` + Audit Log",
    `- Keep \`./memory/${MEMORY_FILE}\` a crisp top-level index of roughly ${TARGET_FACTS} facts or fewer, and STRICTLY at most ${INDEX_LINE_CAP} lines (if it started over ${INDEX_LINE_CAP} lines, make it strictly shorter).`,
    `- Keep the header (\`# Memory\` + intro line), one concise fact per line (\`- YYYY-MM-DD <fact>\`, newest / most actively used near the top), and clear pointers to topic files (\`memory/<topic>.md\`).`,
    `- Refresh the date to \`${today}\` and move near the top any existing fact that was actively used or reaffirmed in recent chats.`,
    "- Keep undated index/link lines (e.g. `- [Title](file.md) — note`) unless clearly obsolete; preserve existing ` · from: ` marks when keeping those lines.",
    `- ONLY if you made real changes to \`${MEMORY_FILE}\` or topic files, prepend a concise entry at the top of \`./memory/${TIDY_LOG}\` (\`## ${today} · <N> chats\` followed by 2–5 short bullets explaining what was added, merged/rewritten, or archived and why), keeping prior entries below it. If nothing needed changing, leave all files in \`./memory/\` untouched.`,
    "",
    "When finished, reply with a concise 1–3 sentence summary of what you consolidated (or say that nothing needed changing).",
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
  const beforeLineCount = lineCount(beforeMemory);
  const afterLineCount = lineCount(afterMemory);
  if (afterLineCount > INDEX_LINE_CAP) {
    if (beforeLineCount <= INDEX_LINE_CAP) return { refused: DREAM_FAILURES.memoryTooLong };
    if (afterLineCount >= beforeLineCount) return { refused: DREAM_FAILURES.memoryNotShorter };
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

/** Ensures memory/tidy-log.md receives a readable entry when substantive changes happened and the agent didn't write one. */
export function ensureTidyLog(
  beforeFiles: ReadonlyMap<string, string>,
  candidate: Map<string, string>,
  meta: { today: string; chats: number; added: number; removed: number; files: FileChange[]; note: string },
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
  const entry = `## ${meta.today} · ${meta.chats} chat${meta.chats === 1 ? "" : "s"}\n${bullets.join("\n")}\n`;
  const header = "# Memory Tidy Log\n\nAudit log of automatic memory consolidations (not a memory source).\n\n";
  if (!prevLog || !prevLog.trim()) {
    candidate.set(TIDY_LOG, `${header}${entry}`);
    return;
  }
  const stripped = prevLog.replace(/^# Memory Tidy Log[^\n]*\n+(?:Audit log[^\n]*\n+)?/, "");
  candidate.set(TIDY_LOG, `${header}${entry}\n${stripped.trimStart()}`);
}

// --- snapshots & atomic directory sync

const snapshotsRoot = (home: string) => join(home, ".homebot", "snapshots");
export const snapshotPath = (home: string, id: string) => join(snapshotsRoot(home), id);
export const snapshotExists = (home: string, id: string) => {
  const dir = snapshotPath(home, id);
  try {
    return lstatSync(dir).isDirectory();
  } catch {
    return false;
  }
};

/** Writes a full copy of `files` into `<home>/.homebot/snapshots/<id>/`. */
export function saveSnapshot(home: string, id: string, files: ReadonlyMap<string, string>) {
  const dest = snapshotPath(home, id);
  rmSync(dest, { recursive: true, force: true });
  mkdirSync(dest, { recursive: true });
  for (const [rel, content] of files) {
    const full = join(dest, ...rel.split("/"));
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content, "utf8");
  }
}

/** Keeps the newest `maxKeep` snapshots plus any explicitly pinned IDs. */
export function pruneSnapshots(home: string, keepIds: ReadonlySet<string> = new Set(), maxKeep = SNAPSHOT_KEEP) {
  const root = snapshotsRoot(home);
  if (!existsSync(root)) return;
  const dirs = readdirSync(root)
    .map((name) => {
      const full = join(root, name);
      try {
        const stat = lstatSync(full);
        return stat.isDirectory() ? { name, full, mtime: stat.mtimeMs } : null;
      } catch {
        return null;
      }
    })
    .filter((d): d is { name: string; full: string; mtime: number } => d !== null)
    .sort((a, b) => b.mtime - a.mtime);

  let kept = 0;
  for (const d of dirs) {
    if (kept < maxKeep || keepIds.has(d.name)) {
      kept++;
    } else {
      rmSync(d.full, { recursive: true, force: true });
    }
  }
}

/**
 * Atomically syncs `<home>/memory/` to match `targetFiles`: deletes removed files FIRST (so case-only
 * renames on case-insensitive macOS APFS never delete the newly written file), then writes changed files,
 * refusing any symlink traversal along the way.
 */
export function syncMemoryTree(home: string, targetFiles: ReadonlyMap<string, string>, currentFiles: ReadonlyMap<string, string> = readMemoryTree(join(home, "memory"))) {
  const dir = join(home, "memory");
  mkdirSync(dir, { recursive: true });
  // Verify no target or delete path traverses a live symlink before mutating disk.
  for (const rel of targetFiles.keys()) {
    if (hasSymlinkSegment(dir, rel)) throw new Error(DREAM_FAILURES.protectedPath);
  }
  for (const rel of currentFiles.keys()) {
    if (!targetFiles.has(rel) && hasSymlinkSegment(dir, rel)) throw new Error(DREAM_FAILURES.protectedPath);
  }
  // Delete removed paths before writing new ones so case-only renames (Hosts.md -> hosts.md) work on APFS.
  for (const rel of currentFiles.keys()) {
    if (targetFiles.has(rel)) continue;
    rmSync(join(dir, ...rel.split("/")), { force: true });
  }
  for (const [rel, content] of targetFiles) {
    if (currentFiles.get(rel) === content) continue;
    writeAtomic(join(dir, ...rel.split("/")), content);
  }
  pruneEmptyDirs(dir);
}

/** Restores `<home>/memory/` from snapshot `snapshotId`, first saving current state under `backupId` so Undo is reversible. */
export function restoreSnapshot(home: string, snapshotId: string, backupId: string): { beforeMemory: string; afterMemory: string; files: FileChange[] } {
  const src = snapshotPath(home, snapshotId);
  if (!snapshotExists(home, snapshotId)) throw new Error("The snapshot for this change is no longer on disk.");
  const targetFiles = readMemoryTree(src);
  const currentFiles = readMemoryTree(join(home, "memory"));
  saveSnapshot(home, backupId, currentFiles);
  syncMemoryTree(home, targetFiles, currentFiles);

  const files: FileChange[] = [];
  const all = new Set([...currentFiles.keys(), ...targetFiles.keys()]);
  for (const rel of [...all].sort()) {
    if (rel === MEMORY_FILE || rel === TIDY_LOG) continue;
    const prev = currentFiles.get(rel);
    const next = targetFiles.get(rel);
    if (prev === next) continue;
    files.push({ path: rel, status: next === undefined ? "removed" : prev === undefined ? "added" : "updated" });
  }
  return {
    beforeMemory: currentFiles.get(MEMORY_FILE) ?? "",
    afterMemory: targetFiles.get(MEMORY_FILE) ?? "",
    files,
  };
}
