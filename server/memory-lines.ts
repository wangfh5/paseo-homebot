// MEMORY.md as facts, ported from Orca (stablyai/orca d23f9e2: shared/bot-memory-lines.ts, -fences.ts,
// -anchors.ts, main/bots/bot-memory-tidy-up-draft.ts, bot-memory-record.ts undo, crash-report-redaction.ts).
// One fact per line, optionally dated ("- 2026-12-06 text"), maybe marked " · from: X"; everything else is
// kept byte for byte. Pure text helpers: no relative imports, so `node --test` loads it.

/** Lines of MEMORY.md a session loads at start. */
export const INDEX_LINE_CAP = 200;
/** Bytes of MEMORY.md a tidy-up keeps it under, so the index stays short lines rather than long ones. */
export const INDEX_BYTE_CAP = 8 * 1024;
/** From this size on, the nightly tidy-up is asked to shorten the index, before a small edit can push it past the cap. */
export const INDEX_BYTE_SOFT_CAP = 7 * 1024;
/** What it is asked to shorten the index to, leaving room for the next days' facts. */
export const INDEX_BYTE_TARGET = 6.5 * 1024;
/** The index a tidy-up aims for; past it, it may move out more than a fifth. */
export const TARGET_FACTS = 60;
/** New facts a tidy-up may add beyond the ones it merged away. */
export const MAX_NEW_FACTS = 6;
/** Lines a tidy-up may file into topic files in one run. */
export const MAX_FILED = 20;
export const ARCHIVE = "archive";
/** The how-to line a new bot's MEMORY.md starts with, not a fact. */
export const INTRO = "One short line per fact, newest first. Details go in memory/<topic>.md.";
const INTROS = new Set([INTRO, "One line per fact, newest first. Longer notes go in memory/<topic>.md."]);
export const MEMORY_SEED = `# Memory\n\n${INTRO}\n`;
const TOPIC = /^[a-z0-9][a-z0-9-]{0,39}$/;
const SOURCE = " · from: ";
const FACT_LINE = /^(\s*[-*]\s+)(.*)$/;
// Headings ("# x", never "#123"), table rows, HTML comments and rules (---, ***, ===, * * *).
const NOT_A_FACT = /^(?:#{1,6}(?:\s|$)|\||<!--|[\s*_=:-]+$)/;
const DATED = /^(\d{4}-\d{2}-\d{2})(?:\s*[:–—-]\s*|\s+)(.*)$/;
// A backtick fence's info string has no backtick (CommonMark), so ```x``` is an inline span.
const FENCE = /^\s*(`{3,}(?![^`]*`)|~{3,})/;

export interface Fact {
  date: string | null;
  text: string;
}
/** A fact line, and the non-blank line it followed (null: the top of the file). */
export interface Line {
  line: string;
  after: string | null;
}
export interface Change {
  added: Line[];
  removed: Line[];
}

const split = (text: string) => ({ lines: text.split(/\r?\n/), eol: text.includes("\r\n") ? "\r\n" : "\n" });
const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();

/** For each place between lines (0: above the first), the line opening the fence that place is in, or -1. */
function fenceOpeners(lines: readonly string[]): number[] {
  let open: { fence: string; line: number } | null = null;
  const openers = [-1];
  lines.forEach((raw, line) => {
    const fence = FENCE.exec(raw)?.[1];
    if (fence && open === null) open = { fence, line };
    else if (fence && open !== null && fence[0] === open.fence[0] && fence.length >= open.fence.length && raw.trim() === fence) open = null;
    openers.push(open?.line ?? -1);
  });
  return openers;
}

function insertNonFenceLine(openers: number[], at: number) {
  openers.splice(at + 1, 0, -1);
  for (let i = at + 2; i < openers.length; i++) openers[i] += openers[i] === -1 ? 0 : 1;
}

function factOf(raw: string): Fact | null {
  const plain = raw.trim();
  if (INTROS.has(plain) || NOT_A_FACT.test(plain) || FENCE.test(plain)) return null;
  const body = (FACT_LINE.exec(raw)?.[2] ?? plain).trim();
  if (!body) return null;
  const dated = DATED.exec(body);
  const text = dated ? dated[2]!.trim() : body;
  const at = text.lastIndexOf(SOURCE);
  return { date: dated?.[1] ?? null, text: at > 0 ? text.slice(0, at).trim() : text };
}

/** Each line's fact, or null: a line in a code fence is never one. */
function lineFacts(lines: readonly string[]): (Fact | null)[] {
  const openers = fenceOpeners(lines);
  return lines.map((raw, i) => (openers[i] === -1 && openers[i + 1] === -1 ? factOf(raw) : null));
}

/** A fact's identity: its text without date, mark or spacing. */
export function keyOf(line: string): string | null {
  const fact = factOf(line);
  return fact ? oneLine(fact.text) : null;
}

const lineKeys = (lines: readonly string[]) => lineFacts(lines).map((f) => (f ? oneLine(f.text) : null));
const factKeys = (text: string) => new Set(lineKeys(split(text).lines).flatMap((k) => k ?? []));
const keySet = (lines: readonly string[]) => new Set(lines.flatMap((l) => keyOf(l) ?? []));

export function facts(text: string): Fact[] {
  return lineFacts(split(text).lines).filter((f): f is Fact => f !== null);
}

/** Counted as the session loader counts them. */
export function lineCount(text: string) {
  const t = text.trimEnd();
  return t ? t.split(/\r?\n/).length : 0;
}

/** UTF-8 bytes, as the byte cap counts them. */
export const byteCount = (text: string) => Buffer.byteLength(text, "utf8");

/** The first lines of MEMORY.md within both caps, and whether any were left out. */
export function indexHead(text: string): { lines: string[]; cut: boolean } {
  const all = text.trimEnd().split(/\r?\n/);
  const lines: string[] = [];
  let bytes = 0;
  for (const line of all) {
    bytes += byteCount(line) + 1;
    if (lines.length >= INDEX_LINE_CAP || bytes > INDEX_BYTE_CAP) break;
    lines.push(line);
  }
  return { lines, cut: lines.length < all.length };
}

/** The facts `after` has that `before` hasn't, and the reverse, by their words; a `redated` fact counts as both. */
export function diff(before: string, after: string, redated: ReadonlySet<string> = new Set()): Change {
  const only = (from: string, other: string) => {
    const keys = new Set(lineKeys(split(other).lines).filter((k) => k === null || !redated.has(k)));
    const rows = split(from).lines;
    const rowKeys = lineKeys(rows);
    const out: Line[] = [];
    let previous: string | null = null;
    rows.forEach((raw, i) => {
      const key = rowKeys[i];
      if (key !== null && key !== undefined && !keys.has(key)) out.push({ line: raw, after: previous });
      if (raw.trim() !== "") previous = raw;
    });
    return out;
  };
  return { added: only(after, before), removed: only(before, after) };
}

/** Puts facts in, one by one: after the last copy of the line each followed (null: the top) outside a fence, else at the end. */
function putBack(lines: string[]) {
  const found = fenceOpeners(lines);
  const openers = found.some((o) => o !== -1) ? found : null;
  const place = (after: string | null) => {
    if (after === null) return 0;
    for (let i = lines.length - 1; i >= 0; i--) if (lines[i] === after && (openers === null || openers[i + 1] === -1)) return i + 1;
    return lines.findLastIndex((raw) => raw.trim() !== "") + 1;
  };
  return (line: string, after: string | null) => {
    const wanted = place(after);
    const at = openers === null || openers[wanted] === -1 ? wanted : openers[wanted]!;
    lines.splice(at, 0, line);
    if (openers !== null) insertNonFenceLine(openers, at);
  };
}

/** `text` with `change` made: its removed facts gone, and each added one not already there put back. */
export function apply(text: string, change: Change): string {
  if (!change.added.length && !change.removed.length) return text;
  const gone = new Set(change.removed.map((l) => keyOf(l.line)));
  const { lines, eol } = split(text);
  const keys = lineKeys(lines);
  const kept = lines.filter((_raw, i) => keys[i] === null || !gone.has(keys[i]!));
  let changed = kept.length !== lines.length;
  const present = new Set(change.added.length ? lineKeys(kept) : []);
  const put = change.added.length ? putBack(kept) : () => {};
  for (const { line, after } of change.added) {
    const key = keyOf(line);
    if (key === null || present.has(key)) continue;
    present.add(key);
    put(line, after);
    changed = true;
  }
  return changed ? kept.join(eol) : text;
}

/** Both changes as one, each fact once. */
function merge(a: Change, b: Change): Change {
  const unique = (lines: Line[]) => {
    const seen = new Set<string | null>();
    return lines.filter((l) => {
      const key = keyOf(l.line);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  };
  return { added: unique([...a.added, ...b.added]), removed: unique([...a.removed, ...b.removed]) };
}

// --- secrets (Orca's crash-report redaction patterns)

const SECRET_PATTERNS = [
  /\bgh[pousr]_[A-Za-z0-9_]{20,}\b/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/,
  /\bglpat-[A-Za-z0-9_-]{20,}\b/,
  /\bsk-[A-Za-z0-9_-]{20,}\b/,
  /\bxox[baprse]-[A-Za-z0-9-]{10,}/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bBearer\s+[A-Za-z0-9._~+/-]{20,}/i,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\b[A-Za-z0-9._%+-]+:[A-Za-z0-9._%+-]+@(?=[^/\s]+)/,
];
const SECRET_KEY = String.raw`(?:[A-Za-z0-9_]+_)?(?:token|access[_-]?token|refresh[_-]?token|api[_-]?key|client[_-]?secret|secret|password|account[_-]?key|access[_-]?key|private[_-]?key)`;
const SECRET_ASSIGNMENT = new RegExp(String.raw`\b(${SECRET_KEY})(?:\\?["'])?\s*[:=]\s*(?:"[^"\r\n]*"|'[^'\r\n]*'|[^&\s,;]+)`, "i");
/** A token, key, credentialed URL or `password=`-style assignment. */
export const looksSecret = (line: string) => SECRET_ASSIGNMENT.test(line) || SECRET_PATTERNS.some((p) => p.test(line));

// --- the tidy-up's draft

export interface Draft {
  index: string;
  /** Lines to add to memory/<topic>.md, by topic. */
  topics: Map<string, string[]>;
  /** Old MEMORY.md lines a newer one replaced. */
  replaced: string[];
}

/** The blocks of a reply; null without a MEMORY.md block. A later block of a name wins. */
export function parseDraft(reply: string): Draft | null {
  const blocks = new Map<string, string[]>();
  let open: { name: string; lines: string[] } | null = null;
  for (const line of reply.split(/\r?\n/)) {
    const t = line.trim();
    if (open && t === `END ${open.name}`) {
      blocks.set(open.name, open.lines);
      open = null;
    } else if (open) open.lines.push(line);
    else if (t.startsWith("BEGIN ")) open = { name: t.slice(6).trim(), lines: [] };
  }
  const index = blocks.get("MEMORY.md");
  if (!index) return null;
  const nonBlank = (lines: string[]) => lines.map((l) => l.trimEnd()).filter((l) => l.trim() !== "");
  const topics = new Map<string, string[]>();
  for (const [name, lines] of blocks) {
    const topic = /^memory\/(.+)\.md$/.exec(name)?.[1];
    if (topic !== undefined) topics.set(topic, nonBlank(lines));
  }
  return { index: `${index.join("\n").trimEnd()}\n`, topics, replaced: nonBlank(blocks.get("REPLACED") ?? []) };
}

export interface Plan {
  change: Change;
  /** The draft's line for each fact it keeps, by key, which a repeated fact is merged into. */
  kept: Map<string, string>;
  topics: Map<string, string[]>;
  /** Keys of the lines filed into a topic, and of the lines a newer one replaced. */
  filed: Set<string>;
  replaced: Set<string>;
  /** Keys of the lines given a newer date: in use again. */
  redated: Set<string>;
  /** Secret-looking new lines left out. */
  dropped: number;
}

export const FAILURES = {
  noDraft: "The tidy-up's reply had no MEMORY.md block.",
  badTopic: "The tidy-up named a topic file it may not write.",
  notCopied: "The tidy-up filed a line MEMORY.md doesn't have.",
  tooManyFiled: `The tidy-up filed more than ${MAX_FILED} lines.`,
  tooManyRemoved: "The tidy-up took out too many lines.",
  tooManyAdded: "The tidy-up added too many lines.",
  tooLong: `MEMORY.md would stay over ${INDEX_LINE_CAP} lines.`,
  changed: "MEMORY.md changed while tidying; the next tidy-up tries again.",
};

/**
 * Keys of the dated facts the draft gives a newer date: lines in use again, which move to where the draft
 * puts them. A fact with an undated copy is never one (undated lines stay as they are).
 */
function redatedKeys(before: string, index: string): Set<string> {
  const newest = new Map<string, string | null>();
  for (const f of facts(before)) {
    const key = oneLine(f.text);
    const had = newest.get(key);
    newest.set(key, had === null || f.date === null ? null : had === undefined || f.date > had ? f.date : had);
  }
  const keys = new Set<string>();
  for (const f of facts(index)) {
    const had = newest.get(oneLine(f.text));
    if (f.date !== null && had && f.date > had) keys.add(oneLine(f.text));
  }
  return keys;
}

/** The checks on a draft against the MEMORY.md the run read: what it will do, or why nothing will. */
export function checkDraft(before: string, draft: Draft): { plan: Plan } | { refused: string } {
  if ([...draft.topics.keys()].some((name) => name === ARCHIVE || !TOPIC.test(name))) return { refused: FAILURES.badTopic };
  // Dropped before the diff, so no other line is placed after one.
  const secret = new Set(diff(before, draft.index).added.map((l) => l.line).filter(looksSecret));
  const index = draft.index
    .split("\n")
    .filter((l) => !secret.has(l))
    .join("\n");
  // Filing only copies lines out of MEMORY.md, word for word: anything new goes through MEMORY.md itself.
  const lineOf = new Map(before.split(/\r?\n/).flatMap((l) => (keyOf(l) === null ? [] : [[keyOf(l)!, l.trimEnd()] as const])));
  const topics = new Map<string, string[]>();
  for (const [name, lines] of draft.topics) {
    const copied = lines.map((l, i) => (i === 0 && l.startsWith("# ") ? l : lineOf.get(keyOf(l) ?? "")));
    if (copied.some((l) => l === undefined)) return { refused: FAILURES.notCopied };
    topics.set(name, copied as string[]);
  }
  const filedLines = [...topics.values()].flat();
  if (filedLines.length > MAX_FILED) return { refused: FAILURES.tooManyFiled };
  const redated = redatedKeys(before, index);
  const raw = diff(before, index, redated);
  const undated = keySet(facts(before).filter((f) => f.date === null).map((f) => `- ${f.text}`));
  const change = { added: raw.added, removed: raw.removed.filter((l) => !undated.has(keyOf(l.line) ?? "")) };
  const filed = keySet(filedLines);
  const archived = change.removed.filter((l) => !filed.has(keyOf(l.line) ?? "") && !redated.has(keyOf(l.line) ?? ""));
  const n = facts(before).length;
  if (archived.length > Math.max(Math.ceil(n / 5), n - TARGET_FACTS)) return { refused: FAILURES.tooManyRemoved };
  if (change.added.length > change.removed.length + MAX_NEW_FACTS) return { refused: FAILURES.tooManyAdded };
  const kept = new Map(index.split("\n").flatMap((l) => (keyOf(l) === null ? [] : [[keyOf(l)!, l] as const])));
  const plan: Plan = { change, kept, topics, filed, replaced: keySet(draft.replaced), redated, dropped: secret.size };
  // Past the cap, any shrink helps: the next night carries on from there.
  const lines = lineCount(apply(before, writerChange(plan, before)));
  if (lines > INDEX_LINE_CAP && lines >= lineCount(before)) return { refused: FAILURES.tooLong };
  return { plan };
}

/**
 * The plan's change for MEMORY.md as it is now: refused when a line it takes out has changed or gone since
 * the run read it (a chat's newer correction wins), or when the result is over the cap.
 */
export function changeFor(plan: Plan, live: string): Change | { refused: string } {
  const keys = factKeys(live);
  if (plan.change.removed.some((l) => !keys.has(keyOf(l.line) ?? ""))) return { refused: FAILURES.changed };
  const change = writerChange(plan, live);
  const lines = lineCount(apply(live, change));
  if (lines > INDEX_LINE_CAP && lines > lineCount(live)) return { refused: FAILURES.tooLong };
  return change;
}

/** The plan's change on `file`: a fact the file states more than once is merged into the draft's line. */
function writerChange(plan: Plan, file: string): Change {
  const removing = keySet(plan.change.removed.map((l) => l.line));
  const seen = new Map<string, number>();
  const anchors = new Map<string, string | null>();
  let previous: string | null = null;
  for (const line of file.split(/\r?\n/)) {
    const key = keyOf(line);
    if (key !== null) {
      seen.set(key, (seen.get(key) ?? 0) + 1);
      if (!anchors.has(key)) anchors.set(key, previous);
    }
    previous = line.trim() === "" ? previous : line;
  }
  // Taken out and put back once: the change works by fact, so it can't drop one copy.
  const repeated = [...seen].flatMap(([key, count]) => {
    const line = plan.kept.get(key);
    return count > 1 && line !== undefined && !removing.has(key) ? [{ line, after: anchors.get(key) ?? null }] : [];
  });
  return merge(plan.change, { added: repeated, removed: repeated });
}

/** The lines each memory/ file gets: a line MEMORY.md loses goes to its topic or, marked moved or replaced, to the archive. */
export function fileLines(plan: Plan, removed: Line[], today: string): Map<string, string[]> {
  const files = new Map(plan.topics);
  // A filed line's other copies (another date, another mark) aren't in its topic: archive them.
  const inTopics = new Set([...plan.topics.values()].flat().map((l) => l.trimEnd()));
  const archived = removed.flatMap(({ line }) => {
    const key = keyOf(line);
    if (key === null || (plan.filed.has(key) && inTopics.has(line.trimEnd()))) return [];
    if (!plan.replaced.has(key)) return [`${line.trimEnd()} · moved ${today}`];
    const fact = factOf(line);
    return [`- ${fact?.date ? `${fact.date} ` : ""}~~${fact?.text ?? line}~~ · replaced ${today}`];
  });
  if (archived.length) files.set(ARCHIVE, archived);
  return files;
}

/** A memory/ file with `lines` added, each once; null when it has them all already. */
export function withLines(name: string, text: string | null, lines: string[]): string | null {
  const have = new Set((text ?? "").split(/\r?\n/).map((l) => l.trim()));
  const adding = lines.filter((l, i) => !have.has(l.trim()) && !(i === 0 && text !== null && l.startsWith("# ")));
  if (!adding.length) return null;
  const heading = adding[0]!.startsWith("# ") ? "" : `# ${name === ARCHIVE ? "Archive" : name}\n`;
  return `${text === null ? heading : `${text.trimEnd()}\n`}${adding.join("\n")}\n`;
}

const POINTER = /memory\/[a-z0-9-]+\.md/;
export const factText = (line: string) => factOf(line)?.text ?? line.trim();

/** What a tidy-up changed, for its summary: `asked` is what it asked for, `made` what MEMORY.md took, `written` the lines each memory/ file took. */
export function summaryOf(plan: Plan, asked: Change, made: Change, written: ReadonlyMap<string, number>) {
  const removed = made.removed.flatMap(({ line }) => (keyOf(line) === null ? [] : [{ key: keyOf(line)!, line }]));
  const askedRemoved = keySet(asked.removed.map((l) => l.line));
  return {
    learned: made.added.flatMap(({ line }) => (POINTER.test(line) ? [] : [factText(line)])),
    replaced: removed.flatMap(({ key, line }) => (plan.replaced.has(key) ? [factText(line)] : [])),
    // Lines MEMORY.md really gave up to each topic, also when the topic already had them.
    filed: [...plan.topics].flatMap(([topic, lines]) => {
      const gone = [...keySet(lines)].filter((key) => removed.some((r) => r.key === key));
      const count = Math.max(written.get(topic) ?? 0, gone.length);
      return count > 0 ? [{ topic, count }] : [];
    }),
    moved: removed.filter(({ key }) => !plan.filed.has(key) && !plan.replaced.has(key)).length,
    merged: asked.added.filter(({ line }) => askedRemoved.has(keyOf(line) ?? "") && !plan.redated.has(keyOf(line) ?? "")).length,
    refreshed: asked.added.filter(({ line }) => plan.redated.has(keyOf(line) ?? "")).length,
    dropped: plan.dropped,
  };
}

/**
 * Orca's Undo of a change: the lines it added that are still there, written as it wrote them and touched by
 * no later change (`later`: keys of lines later rows added or removed), come out; the lines it took out go
 * back, unless one of its lines was edited or taken out since (the old words were superseded).
 */
export function undoChange(change: Change, live: string, later: Set<string>): Change {
  const present = new Set(split(live).lines);
  const still = change.added.filter((l) => present.has(l.line) && !later.has(keyOf(l.line) ?? ""));
  const superseded = still.length < change.added.length;
  return { added: superseded ? [] : change.removed.filter((l) => !later.has(keyOf(l.line) ?? "")), removed: still };
}

/** Local calendar date as YYYY-MM-DD. */
export function dateOf(at: number) {
  const d = new Date(at);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}
