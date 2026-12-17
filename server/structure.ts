// Weekly structure review support. Pure helpers (no relative imports beyond shared/), so `node --test` loads them:
// - scanStructure: deterministic topic-file signals (catch-all, large, tiny, orphan, dangling pointer, duplicate)
//   that are handed to the agent as hints; the agent judges whether sections really belong together.
// - traceFacts: where each fact line went between a memory tree before and after a review (moves), which
//   facts can no longer be found (possibly lost), and which new bullets have no source (unsourced).
import { similarity, stripLineMeta, tokenize } from "../shared/memory-diff";

const MEMORY_FILE = "MEMORY.md";
const ARCHIVE_FILE = "archive.md";
const TIDY_LOG = "tidy-log.md";

export const STRUCTURE_LIMITS = {
  /** A file with this many `##` sections, or this many bytes, is "large": check it covers one domain. */
  largeSections: 6,
  largeBytes: 12 * 1024,
  /** A generic name ("notes", "misc", "workflows"…) with this many sections looks like a catch-all. */
  catchAllSections: 2,
  /** Below this size with at most `tinyBullets` bullets, a file is a merge candidate. */
  tinyBytes: 500,
  tinyBullets: 2,
};

/** Fact tracing thresholds: small discrepancies are warnings; large ones refuse the review. */
export const TRACE_LIMITS = {
  /** Token similarity at which two lines count as the same fact. */
  same: 0.5,
  refuseLost: 10,
  refuseLostShare: 0.15,
  /** The share rule applies only from this many lost facts, so a tiny memory isn't refused over 1–2 lines. */
  refuseLostShareMin: 3,
  refuseUnsourced: 10,
  /** Lines kept per warning list in change.json. */
  keep: 20,
};

export type SignalKind = "catch-all" | "large" | "tiny" | "orphan" | "dangling" | "duplicate";
export interface StructureSignal {
  kind: SignalKind;
  path: string;
  detail: string;
}
export interface TopicStat {
  path: string;
  bytes: number;
  bullets: number;
  sections: string[];
}
export interface StructureReport {
  topics: TopicStat[];
  signals: StructureSignal[];
}

export interface FactMove {
  from: string;
  to: string;
  lines: number;
}
export interface FactTrace {
  moves: FactMove[];
  lost: string[];
  unsourced: string[];
  /** MEMORY.md facts now found only in topic files (moved out of the always-loaded index). */
  demoted: string[];
  /** Fact lines traced from before. */
  total: number;
}
export interface TraceWarnings {
  lost: string[];
  unsourced: string[];
  dangling: string[];
  demoted?: string[];
}

const GENERIC = new Set([
  "notes", "note", "misc", "miscellaneous", "general", "other", "others", "stuff", "things", "workflows",
  "workflow", "random", "assorted", "various", "inbox", "scratch", "info", "items", "topics", "memo", "memos",
]);
const JOINERS = new Set(["and", "of", "the", "n", "plus"]);

/** Dated logs (`journal/…`) are kept as written, never treated as topic notes. */
export const LOG_DIRS = ["journal"];
/** Preserved reference imports (`imported-….md`) are kept as written too. */
export const isReferencePath = (rel: string) => /^imported-[^/]*\.md$/.test(rel);
export const isTopicPath = (rel: string) =>
  rel.endsWith(".md") && rel !== MEMORY_FILE && rel !== ARCHIVE_FILE && rel !== TIDY_LOG && !LOG_DIRS.includes(rel.split("/")[0]!) && !isReferencePath(rel);

/** Every hyphen/word part of the file name (joiners aside) is a generic word. */
export function isGenericName(rel: string): boolean {
  const base = (rel.split("/").pop() ?? rel).replace(/\.md$/i, "").toLowerCase();
  const parts = base.split(/[^a-z0-9]+/).filter((p) => p && !JOINERS.has(p));
  return parts.length > 0 && parts.every((p) => GENERIC.has(p));
}

interface TextLine {
  text: string;
  bullet: boolean;
}

/** Content lines outside code fences and a leading front-matter block: no headings, rules, tables or comments. */
function contentLines(text: string): TextLine[] {
  const lines = text.split(/\r?\n/);
  let i = 0;
  if (lines[0]?.trim() === "---") {
    const end = lines.findIndex((l, j) => j > 0 && l.trim() === "---");
    if (end > 0) i = end + 1;
  }
  const out: TextLine[] = [];
  let fence: string | null = null;
  for (; i < lines.length; i++) {
    const raw = lines[i]!;
    const t = raw.trim();
    const f = /^(`{3,}|~{3,})/.exec(t)?.[1];
    if (f) {
      if (fence === null) fence = f[0]!;
      else if (f[0] === fence) fence = null;
      continue;
    }
    if (fence !== null || !t) continue;
    if (/^#{1,6}(\s|$)/.test(t) || /^\|/.test(t) || /^<!--/.test(t) || /^[\s*_=:-]+$/.test(t)) continue;
    // A bold label with nothing after it (`- **Software watch**:`) is a heading in disguise, not a fact.
    if (/^[-*+]\s+\*\*[^*]+\*\*\s*:?\s*$/.test(t)) continue;
    out.push({ text: t, bullet: /^[-*+]\s+\S/.test(t) || /^\d+[.)]\s+\S/.test(t) });
  }
  return out;
}

function sectionsOf(text: string): string[] {
  const out: string[] = [];
  let fence = false;
  for (const raw of text.split(/\r?\n/)) {
    if (/^\s*(`{3,}|~{3,})/.test(raw)) fence = !fence;
    const m = !fence && /^##\s+(.+?)\s*#*\s*$/.exec(raw);
    if (m) out.push(m[1]!);
  }
  return out;
}

// Not inside a longer path (another bot's `~/Bots/x/memory/y.md` is not a pointer into this memory).
const POINTER = /(?:(?<=(?:^|[^\w/.~-])\.\/)|(?<![\w/.~-]))memory\/([A-Za-z0-9_][A-Za-z0-9_./-]*?\.md)\b/g;
const LINK = /\]\((?:\.\/)?(?:memory\/)?([A-Za-z0-9_][A-Za-z0-9_./-]*?\.md)\)/g;

/** Topic files MEMORY.md points to, as `memory/x.md` mentions or `[Title](x.md)` links. */
export function pointersIn(text: string): Set<string> {
  const out = new Set<string>();
  for (const m of text.matchAll(POINTER)) out.add(m[1]!);
  for (const m of text.matchAll(LINK)) out.add(m[1]!);
  return out;
}

const keyOfLine = (line: string) =>
  stripLineMeta(line)
    .replace(/\(?`?memory\/[A-Za-z0-9_./-]+\.md`?\)?/g, "")
    .replace(/[`*_~]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();

const kb = (bytes: number) => `${(bytes / 1024).toFixed(1)} KB`;

/** Deterministic structure signals for `memory/` (hints only: the agent decides, and says why it didn't act). */
export function scanStructure(files: ReadonlyMap<string, string>): StructureReport {
  const topics: TopicStat[] = [];
  const signals: StructureSignal[] = [];
  const memory = files.get(MEMORY_FILE) ?? "";
  const refs = pointersIn(memory);
  const byKey = new Map<string, Set<string>>();

  for (const rel of [...files.keys()].sort()) {
    if (!isTopicPath(rel)) continue;
    const text = files.get(rel)!;
    const lines = contentLines(text);
    const stat: TopicStat = { path: rel, bytes: Buffer.byteLength(text, "utf8"), bullets: lines.filter((l) => l.bullet).length, sections: sectionsOf(text) };
    topics.push(stat);
    const n = stat.sections.length;
    const list = stat.sections.slice(0, 8).join(", ") + (n > 8 ? ", …" : "");
    if (isGenericName(rel) && n >= STRUCTURE_LIMITS.catchAllSections) {
      signals.push({ kind: "catch-all", path: rel, detail: `generic name with ${n} sections (${list})` });
    } else if (n >= STRUCTURE_LIMITS.largeSections || stat.bytes >= STRUCTURE_LIMITS.largeBytes) {
      signals.push({ kind: "large", path: rel, detail: `${n} sections, ${kb(stat.bytes)}: check they all belong to one domain` });
    }
    if (stat.bytes < STRUCTURE_LIMITS.tinyBytes && stat.bullets <= STRUCTURE_LIMITS.tinyBullets) {
      signals.push({ kind: "tiny", path: rel, detail: `only ${kb(stat.bytes)}: merge into a related topic if one fits` });
    }
    if (!refs.has(rel)) signals.push({ kind: "orphan", path: rel, detail: "not referenced from MEMORY.md" });
    for (const l of lines) {
      if (!l.bullet) continue;
      const k = keyOfLine(l.text);
      if (k.length < 12) continue;
      const set = byKey.get(k) ?? new Set<string>();
      set.add(rel);
      byKey.set(k, set);
    }
  }
  for (const r of [...refs].sort()) {
    if (!files.has(r)) signals.push({ kind: "dangling", path: r, detail: "MEMORY.md points to a file that does not exist" });
  }
  const pairs = new Map<string, number>();
  for (const set of byKey.values()) {
    if (set.size < 2) continue;
    const k = [...set].sort().join(" + ");
    pairs.set(k, (pairs.get(k) ?? 0) + 1);
  }
  for (const [k, n] of [...pairs].sort(([a], [b]) => a.localeCompare(b))) {
    signals.push({ kind: "duplicate", path: k, detail: `${n} identical line${n === 1 ? "" : "s"} in more than one file` });
  }
  return { topics, signals };
}

export const signalText = (s: StructureSignal) => `${s.kind === "duplicate" ? s.path : `memory/${s.path}`} — ${s.kind}: ${s.detail}`;

/** Markdown table of topic files plus the signal list, for the structure review prompt. */
export function structureReportText(report: StructureReport): string {
  const rows = report.topics.map((t) => {
    const flags = report.signals.filter((s) => s.path === t.path).map((s) => s.kind);
    return `| memory/${t.path} | ${kb(t.bytes)} | ${t.sections.length} | ${t.bullets} | ${flags.join(", ") || "—"} |`;
  });
  return [
    "| File | Size | `##` sections | Bullet lines | Signals |",
    "| --- | --- | --- | --- | --- |",
    ...(rows.length ? rows : ["| (no topic files) | | | | |"]),
    "",
    "Signals:",
    ...(report.signals.length ? report.signals.map((s) => `- ${signalText(s)}`) : ["- (none)"]),
  ].join("\n");
}

interface Item {
  rel: string;
  text: string;
  key: string;
  tokens: Set<string>;
  bullet: boolean;
}

function itemsOf(files: ReadonlyMap<string, string>, keep: (rel: string) => boolean): Item[] {
  const out: Item[] = [];
  for (const [rel, text] of files) {
    if (!keep(rel)) continue;
    for (const l of contentLines(text)) {
      const key = keyOfLine(l.text);
      if (key.length < 4) continue;
      out.push({ rel, text: l.text, key, tokens: tokenize(l.text), bullet: l.bullet });
    }
  }
  return out;
}

function findMatch(item: Item, pool: readonly Item[], exact: ReadonlyMap<string, Item[]>, preferRel?: string): Item | null {
  const same = exact.get(item.key);
  if (same?.length) return same.find((x) => x.rel === preferRel) ?? same[0]!;
  let best: Item | null = null;
  let bestScore = 0;
  for (const p of pool) {
    const sc = similarity(item.tokens, p.tokens);
    if (sc > bestScore || (sc === bestScore && best && p.rel === preferRel && best.rel !== preferRel)) {
      bestScore = sc;
      best = p;
    }
  }
  return bestScore >= TRACE_LIMITS.same ? best : null;
}

/** Content words a MEMORY.md line may have besides its pointer and still count as just a pointer. */
const POINTER_ONLY_WORDS = 5;
const withoutPointers = (text: string) =>
  text
    .replace(/\[[^\]]*\]\([^)]*\.md\)/g, " ")
    .replace(/\(?`?(?:\.\/)?(?:(?<=(?:^|[^\w/.~-])\.\/)|(?<![\w/.~-]))memory\/[A-Za-z0-9_./-]+\.md`?\)?/g, " ");

const indexOf = (items: readonly Item[]) => {
  const m = new Map<string, Item[]>();
  for (const it of items) m.set(it.key, [...(m.get(it.key) ?? []), it]);
  return m;
};

/**
 * Traces fact lines between two memory trees: each line of MEMORY.md and the topic files before must still be
 * found (verbatim or as a near match) in some file after, archive.md included; each new bullet after (outside
 * archive.md) must have a near source before. tidy-log.md is never traced.
 */
export function traceFacts(before: ReadonlyMap<string, string>, after: ReadonlyMap<string, string>): FactTrace {
  // MEMORY.md lines pointing at a file this review created or removed (or one already missing) are pointer
  // edits, not facts: the facts behind them are traced in the topic files themselves.
  const reshaped = new Set<string>();
  for (const rel of new Set([...before.keys(), ...after.keys()])) if (before.has(rel) !== after.has(rel)) reshaped.add(rel);
  for (const r of pointersIn(before.get(MEMORY_FILE) ?? "")) if (!before.has(r)) reshaped.add(r);
  // Only a line that is little more than its pointer counts; a fact line with a pointer is traced like any other.
  const isPointerEdit = (it: Item) =>
    it.rel === MEMORY_FILE && [...pointersIn(it.text)].some((r) => reshaped.has(r)) && tokenize(withoutPointers(it.text)).size <= POINTER_ONLY_WORDS;
  // A new short pointer line passes if it is an undated link/hook line, or if at least half of its few words
  // describe its target (file name or contents). A dated short line is a fact claim and must have a source.
  const isNewPointerLine = (it: Item) => {
    if (!isPointerEdit(it)) return false;
    if (!/^[-*+]\s+\d{4}-\d{2}-\d{2}/.test(it.text)) return true;
    const words = [...tokenize(withoutPointers(it.text))];
    const known = new Set<string>();
    for (const r of pointersIn(it.text)) {
      for (const t of tokenize(r.replace(/\.md$/, "").replace(/[-_/]+/g, " "))) known.add(t);
      for (const line of (after.get(r) ?? "").split(/\r?\n/)) for (const t of tokenize(line)) known.add(t);
    }
    return words.filter((w) => known.has(w)).length * 2 >= words.length;
  };
  const src = itemsOf(before, (rel) => rel !== TIDY_LOG && rel !== ARCHIVE_FILE).filter((it) => !isPointerEdit(it));
  const srcAll = itemsOf(before, (rel) => rel !== TIDY_LOG);
  const dst = itemsOf(after, (rel) => rel !== TIDY_LOG);
  // A topic fact must still be in a topic file or archive.md: a MEMORY.md summary line is not a home for its details.
  const dstTopics = dst.filter((it) => it.rel !== MEMORY_FILE);
  const dstExact = indexOf(dst);
  const dstTopicsExact = indexOf(dstTopics);
  const srcExact = indexOf(srcAll);
  const moveCounts = new Map<string, number>();
  const lost: string[] = [];
  const demotedItems: { it: Item; to: string }[] = [];
  for (const it of src) {
    const m = it.rel === MEMORY_FILE ? findMatch(it, dst, dstExact, it.rel) : findMatch(it, dstTopics, dstTopicsExact, it.rel);
    if (!m) {
      lost.push(`memory/${it.rel}: ${it.text}`);
      continue;
    }
    if (it.rel === MEMORY_FILE && m.rel !== MEMORY_FILE) demotedItems.push({ it, to: m.rel });
    if (m.rel !== it.rel) {
      const k = `${it.rel}\0${m.rel}`;
      moveCounts.set(k, (moveCounts.get(k) ?? 0) + 1);
    }
  }
  // A demoted line left behind as a summary (a MEMORY.md line pointing at the topic file that now holds it,
  // at least half of whose words come from it) is still in the index: neither the summary nor the line is flagged.
  const summarized = new Set<Item>();
  const isSummary = (it: Item) => {
    if (it.rel !== MEMORY_FILE) return false;
    const words = [...tokenize(withoutPointers(it.text))];
    const targets = pointersIn(it.text);
    const of = demotedItems.filter((d) => targets.has(d.to) && words.filter((w) => d.it.tokens.has(w)).length * 2 >= words.length);
    for (const d of of) summarized.add(d.it);
    return words.length > 0 && of.length > 0;
  };
  const unsourced: string[] = [];
  for (const it of dst) {
    if (!it.bullet || it.rel === ARCHIVE_FILE) continue;
    if (isSummary(it) || isNewPointerLine(it)) continue;
    if (!findMatch(it, srcAll, srcExact, it.rel)) unsourced.push(`memory/${it.rel}: ${it.text}`);
  }
  const moves = [...moveCounts]
    .map(([k, lines]) => {
      const [from, to] = k.split("\0") as [string, string];
      return { from, to, lines };
    })
    .sort((a, b) => b.lines - a.lines || a.from.localeCompare(b.from) || a.to.localeCompare(b.to));
  const demoted = demotedItems.filter((d) => !summarized.has(d.it)).map((d) => `${d.it.text} → memory/${d.to}`);
  return { moves, lost, unsourced, demoted, total: src.length };
}

/** Whether a traced review is refused outright (most likely a broken run) rather than kept with warnings. */
export function traceRefusal(t: FactTrace): string | null {
  const lostShare = t.total ? t.lost.length / t.total : 0;
  if (t.lost.length > TRACE_LIMITS.refuseLost || (t.lost.length >= TRACE_LIMITS.refuseLostShareMin && lostShare > TRACE_LIMITS.refuseLostShare)) {
    return `The structure review lost track of ${t.lost.length} of ${t.total} fact lines; changes were discarded.`;
  }
  if (t.unsourced.length > TRACE_LIMITS.refuseUnsourced) {
    return `The structure review added ${t.unsourced.length} facts with no source in memory/; changes were discarded.`;
  }
  return null;
}

/** Warning lists kept on a committed review (capped), or undefined when there is nothing to flag. */
export function traceWarnings(t: FactTrace, after: ReadonlyMap<string, string>): TraceWarnings | undefined {
  const dangling = scanStructure(after)
    .signals.filter((s) => s.kind === "dangling")
    .map((s) => s.path);
  if (!t.lost.length && !t.unsourced.length && !dangling.length && !t.demoted.length) return undefined;
  const cap = (xs: string[]) => xs.slice(0, TRACE_LIMITS.keep);
  return { lost: cap(t.lost), unsourced: cap(t.unsourced), dangling: cap(dangling), ...(t.demoted.length ? { demoted: cap(t.demoted) } : {}) };
}
