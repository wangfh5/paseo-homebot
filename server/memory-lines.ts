// MEMORY.md as facts: one fact per line, optionally dated ("- 2026-12-06 text"), maybe marked " · from: X".
// Everything else (headings, the intro line, blank lines, code fences) is kept as it is. Pure text helpers
// for the tidy-up: no relative imports, so `node --test` loads it.

/** Claude Code loads this many lines of MEMORY.md into a session. */
export const INDEX_LINE_CAP = 200;
/** The index a tidy-up aims for; past it, it may move out more than a fifth. */
export const TARGET_FACTS = 60;
/** New facts a tidy-up may add beyond the ones it takes out. */
export const MAX_NEW_FACTS = 6;
/** Lines a tidy-up may file into topic files in one run. */
export const MAX_FILED = 20;
export const ARCHIVE = "archive";
export const INTRO = "One line per fact, newest first. Longer notes go in memory/<topic>.md.";
const TOPIC = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const LIST = /^\s*[-*]\s+(.*)$/;
// Headings ("# x"), table rows, HTML comments and rules.
const NOT_A_FACT = /^(?:#{1,6}(?:\s|$)|\||<!--|[\s*_=:-]+$)/;
const DATED = /^(\d{4}-\d{2}-\d{2})(?:\s*[:–—-]\s*|\s+)(.*)$/;
const FROM = " · from: ";
const FENCE = /^\s*(```|~~~)/;

export interface Fact {
  date: string | null;
  text: string;
}
/** A fact line, and the non-blank line before it (null: the top of the file). */
export interface Line {
  line: string;
  after: string | null;
}
export interface Change {
  added: Line[];
  removed: Line[];
}

const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();

function factOf(raw: string): Fact | null {
  const plain = raw.trim();
  if (!plain || plain === INTRO || NOT_A_FACT.test(plain)) return null;
  const body = (LIST.exec(raw)?.[1] ?? plain).trim();
  if (!body) return null;
  const dated = DATED.exec(body);
  let text = dated ? dated[2]!.trim() : body;
  const at = text.lastIndexOf(FROM);
  if (at > 0) text = text.slice(0, at).trim();
  return { date: dated?.[1] ?? null, text };
}

/** Each line's fact, or null; a line inside a code fence is never one. */
function factsOf(lines: string[]): (Fact | null)[] {
  let fenced = false;
  return lines.map((raw) => {
    if (FENCE.test(raw)) {
      fenced = !fenced;
      return null;
    }
    return fenced ? null : factOf(raw);
  });
}

/** A fact's identity: its words, without date, mark or spacing. */
export function keyOf(line: string): string | null {
  const fact = factOf(line);
  return fact ? oneLine(fact.text) : null;
}

const keysIn = (text: string) => new Set(factsOf(text.split(/\r?\n/)).flatMap((f) => (f ? [oneLine(f.text)] : [])));

export function facts(text: string): Fact[] {
  return factsOf(text.split(/\r?\n/)).filter((f): f is Fact => f !== null);
}

/** Counted as Claude Code counts them. */
export function lineCount(text: string) {
  const t = text.trimEnd();
  return t ? t.split(/\r?\n/).length : 0;
}

/** The facts `after` has that `before` hasn't, and the reverse, by their words. */
export function diff(before: string, after: string): Change {
  const only = (from: string, other: string) => {
    const keys = keysIn(other);
    const lines = from.split(/\r?\n/);
    const parts = factsOf(lines);
    const out: Line[] = [];
    let previous: string | null = null;
    lines.forEach((raw, i) => {
      const f = parts[i];
      if (f && !keys.has(oneLine(f.text))) out.push({ line: raw.trimEnd(), after: previous });
      if (raw.trim()) previous = raw.trimEnd();
    });
    return out;
  };
  return { added: only(after, before), removed: only(before, after) };
}

/**
 * `text` with `change` made. A removed fact goes by its words; with `exact`, only a line still written
 * exactly as it was (Undo: a line edited since stays). An added line already there by its words is skipped;
 * the rest go after their anchor line, else above the first fact, else at the end.
 */
export function apply(text: string, change: Change, exact = false): string {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(/\r?\n/);
  const parts = factsOf(lines);
  const goneKeys = new Set(change.removed.map((l) => keyOf(l.line)));
  const goneLines = new Set(change.removed.map((l) => l.line.trim()));
  const kept = lines.filter((raw, i) => {
    const f = parts[i];
    if (!f || !goneKeys.has(oneLine(f.text))) return true;
    return exact && !goneLines.has(raw.trim());
  });
  const present = keysIn(kept.join("\n"));
  for (const { line, after } of change.added) {
    const key = keyOf(line);
    if (key === null || present.has(key)) continue;
    present.add(key);
    const anchor = after === null ? -1 : kept.findIndex((l) => l.trimEnd() === after);
    const firstFact = factsOf(kept).findIndex((f) => f !== null);
    let at = anchor >= 0 ? anchor + 1 : firstFact >= 0 ? firstFact : kept.length;
    if (at === kept.length && kept.length && kept.at(-1) === "") at--;
    kept.splice(at, 0, line);
  }
  return kept.join(eol);
}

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
  const nonBlank = (lines: string[]) => lines.map((l) => l.trimEnd()).filter((l) => l.trim());
  const topics = new Map<string, string[]>();
  for (const [name, lines] of blocks) {
    const topic = /^memory\/(.+)\.md$/.exec(name)?.[1];
    if (topic !== undefined) topics.set(topic, nonBlank(lines));
  }
  return { index: `${index.join("\n").trimEnd()}\n`, topics, replaced: nonBlank(blocks.get("REPLACED") ?? []) };
}

// Common key and token shapes, and "password: x" style lines.
const SECRET =
  /(sk-[A-Za-z0-9_-]{16,}|xox[abprs]-[A-Za-z0-9-]{10,}|xapp-[A-Za-z0-9-]{10,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_\w{20,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,}|-----BEGIN [A-Z ]*PRIVATE KEY|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.|\b(?:password|passwd|secret|token|api[_ -]?key)\s*[:=]\s*\S{6,}|\b[A-Fa-f0-9]{40,}\b|\b[A-Za-z0-9+/]{48,}={0,2})/i;
export const looksSecret = (line: string) => SECRET.test(line);

export interface Plan {
  change: Change;
  topics: Map<string, string[]>;
  /** Keys of lines filed into a topic, and of lines a newer one replaced. */
  filed: Set<string>;
  replaced: Set<string>;
  /** Secret-looking new lines left out. */
  dropped: number;
}

const keySet = (lines: string[]) => new Set(lines.flatMap((l) => keyOf(l) ?? []));

/** The checks on a draft against the MEMORY.md the run read: what it will do, or why nothing will. */
export function checkDraft(before: string, draft: Draft): { plan: Plan } | { refused: string } {
  for (const name of draft.topics.keys()) {
    if (name === ARCHIVE || !TOPIC.test(name)) return { refused: `bad topic name "memory/${name}.md"` };
  }
  // Dropped before the diff, so no other line is placed after one.
  const secret = new Set(diff(before, draft.index).added.map((l) => l.line).filter(looksSecret));
  const index = draft.index
    .split("\n")
    .filter((l) => !secret.has(l.trimEnd()))
    .join("\n");
  // Filing only copies MEMORY.md lines word for word; anything new goes through MEMORY.md itself.
  const lineOf = new Map(before.split(/\r?\n/).flatMap((l) => (keyOf(l) === null ? [] : [[keyOf(l)!, l.trimEnd()] as const])));
  const topics = new Map<string, string[]>();
  for (const [name, lines] of draft.topics) {
    const copied = lines.map((l, i) => (i === 0 && l.startsWith("# ") ? l : lineOf.get(keyOf(l) ?? "")));
    if (copied.some((l) => l === undefined)) return { refused: `memory/${name}.md got a line MEMORY.md does not have` };
    topics.set(name, copied as string[]);
  }
  const filedLines = [...topics.values()].flat().filter((l) => !l.startsWith("# "));
  if (filedLines.length > MAX_FILED) return { refused: `filed more than ${MAX_FILED} lines` };
  const raw = diff(before, index);
  if (raw.added.some((l) => !LIST.test(l.line))) return { refused: "added a line that is not a list line" };
  // A line without a date is the owner's or Claude's own index entry: never taken out.
  const undated = keySet(before.split(/\r?\n/).filter((l) => factOf(l)?.date === null));
  const change = { added: raw.added, removed: raw.removed.filter((l) => !undated.has(keyOf(l.line) ?? "")) };
  const filed = keySet(filedLines);
  const replaced = keySet(draft.replaced);
  const out = change.removed.filter((l) => !filed.has(keyOf(l.line) ?? ""));
  // A replaced line goes with a new one in its place; any other line out (moved, merged) counts against the cap.
  const swapped = out.filter((l) => replaced.has(keyOf(l.line) ?? "")).length;
  const n = facts(before).length;
  if (swapped > change.added.length) return { refused: "replaced more lines than it added" };
  if (out.length - swapped > Math.max(Math.ceil(n / 5), n - TARGET_FACTS)) return { refused: "took out too many lines" };
  if (change.added.length > change.removed.length + MAX_NEW_FACTS) return { refused: "added too many lines" };
  const plan: Plan = { change, topics, filed, replaced, dropped: secret.size };
  const after = lineCount(apply(before, change));
  if (after > INDEX_LINE_CAP && after >= lineCount(before)) return { refused: `MEMORY.md would stay over ${INDEX_LINE_CAP} lines` };
  return { plan };
}

/**
 * The plan's change on MEMORY.md as it is now: refused when a line it takes out has changed or gone since
 * the run read it, so a chat's newer edit wins.
 */
export function changeFor(plan: Plan, live: string): Change | { refused: string } {
  const keys = keysIn(live);
  if (plan.change.removed.some((l) => !keys.has(keyOf(l.line) ?? ""))) return { refused: "MEMORY.md changed while tidying; the next run tries again" };
  const after = lineCount(apply(live, plan.change));
  if (after > INDEX_LINE_CAP && after > lineCount(live)) return { refused: `MEMORY.md would grow past ${INDEX_LINE_CAP} lines` };
  return plan.change;
}

/** The lines each memory/ file gets: filed lines to their topic, the rest of what MEMORY.md lost to the archive. */
export function fileLines(plan: Plan, removed: Line[], today: string): Map<string, string[]> {
  const files = new Map(plan.topics);
  const archived = removed.flatMap(({ line }) => {
    const key = keyOf(line);
    if (key === null || plan.filed.has(key)) return [];
    if (!plan.replaced.has(key)) return [`${line} · moved ${today}`];
    const fact = factOf(line)!;
    return [`- ${fact.date ? `${fact.date} ` : ""}~~${fact.text}~~ · replaced ${today}`];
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

/** Local calendar date as YYYY-MM-DD. */
export function dateOf(at: number) {
  const d = new Date(at);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

export const factText = (line: string) => factOf(line)?.text ?? line.trim();
