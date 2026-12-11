// Groups raw MEMORY.md line diffs (+added / -removed) into human-readable lineage buckets:
// pure additions, 1->1 updates, N->1 merges, minor formatting/pointer polishes, and pure removals.
// Pure helper with zero external dependencies so both client UI and node --test load it directly.

export interface DiffCounts {
  added: number;
  merged: number;
  updated: number;
  minor: number;
  removed: number;
}

export interface DiffGroup {
  /** Newly added lines with no matched ancestor in `removed`. */
  added: string[];
  /** Lines rewritten or compressed from 1+ removed lines (N->1 merges or substantive 1->1 edits). */
  changed: DiffPair[];
  /** Minor wording, date, formatting, or topic-pointer tweaks (high similarity 1->1 pairs). */
  polished: DiffPair[];
  /** Removed lines with no matched successor in `added` (retired or moved to topic files). */
  removed: string[];
}

export interface DiffPair {
  kind: "merged" | "updated" | "polished";
  from: string[];
  to: string;
}

const STOP = new Set([
  "the", "and", "for", "with", "from", "that", "this", "into", "only", "are", "was", "were",
  "has", "have", "had", "not", "but", "its", "via", "per", "all", "also", "use", "uses",
  "used", "using", "new", "old", "one", "two", "see", "details", "owner", "owners",
  "memory", "file", "files", "line", "lines", "chat", "chats", "run", "runs",
]);

/** Strips leading bullet/date and trailing provenance or topic-pointer suffix for semantic matching. */
export function stripLineMeta(line: string): string {
  return line
    .replace(/^\s*[-*]\s+/, "")
    .replace(/^\d{4}-\d{2}-\d{2}(?:\s*[:–—-]\s*|\s+)/, "")
    .replace(/\s*·\s*from:.*$/i, "")
    .replace(/\s*\(`?memory\/[a-z0-9_.-]+\.md`?\)\.?\s*$/i, "")
    .replace(/\s*(?:details|live|see)\s+in\s+`?memory\/[a-z0-9_.-]+\.md`?\.?\s*$/i, "")
    .trim();
}

/** Strips leading list bullet (`- ` / `* `) for clean display while keeping date and text. */
export const displayLine = (line: string) => line.replace(/^\s*[-*]\s+/, "").trim();

/** Distinct word / CJK-bigram tokens of a line (meta stripped), for similarity matching. */
export function tokenize(line: string): Set<string> {
  const s = stripLineMeta(line)
    .toLowerCase()
    .replace(/[`"'()[\]{}]/g, " ");
  const out = new Set<string>();
  for (const m of s.matchAll(/[a-z0-9_./-]{2,}/g)) {
    const w = m[0];
    if (!STOP.has(w)) out.add(w);
    if (w.includes("-") || w.includes("_") || w.includes("/")) {
      for (const part of w.split(/[-_/]+/)) {
        if (part.length >= 2 && !STOP.has(part)) out.add(part);
      }
    }
  }
  const cjk = s.replace(/[^\u4e00-\u9fff]/g, "");
  for (let i = 0; i < cjk.length - 1; i++) out.add(cjk.slice(i, i + 2));
  if (cjk.length === 1) out.add(cjk);
  return out;
}

/** Blended Jaccard/overlap similarity of two token sets (0 when they share too little). */
export function similarity(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const t of a) if (b.has(t)) inter++;
  // Short lines (<=3 tokens) can match on 1 shared distinct token if identical; otherwise require >=2.
  if (inter < 2 && !(inter === 1 && Math.min(a.size, b.size) === 1)) return 0;
  const jaccard = inter / (a.size + b.size - inter);
  const overlap = inter / Math.min(a.size, b.size);
  return 0.4 * jaccard + 0.6 * overlap;
}

const MATCH_THRESHOLD = 0.28;
const POLISH_THRESHOLD = 0.88;

/**
 * Pairs removed lines with their best matching added line (allowing N->1 merges), separating
 * pure additions, substantive updates/merges, minor polishes, and pure removals.
 */
export function groupMemoryDiff(added: readonly string[], removed: readonly string[]): DiffGroup {
  if (!added.length || !removed.length) {
    return { added: [...added], changed: [], polished: [], removed: [...removed] };
  }
  const aToks = added.map(tokenize);
  const rToks = removed.map(tokenize);
  const byAdded = new Map<number, { line: string; score: number }[]>();
  const matchedRemoved = new Set<number>();

  for (let ri = 0; ri < removed.length; ri++) {
    let bestAi = -1;
    let bestScore = 0;
    for (let ai = 0; ai < added.length; ai++) {
      const sc = similarity(rToks[ri]!, aToks[ai]!);
      if (sc > bestScore) {
        bestScore = sc;
        bestAi = ai;
      }
    }
    if (bestScore >= MATCH_THRESHOLD && bestAi !== -1) {
      matchedRemoved.add(ri);
      const list = byAdded.get(bestAi) ?? [];
      list.push({ line: removed[ri]!, score: bestScore });
      byAdded.set(bestAi, list);
    }
  }

  const pureAdded: string[] = [];
  const changed: DiffPair[] = [];
  const polished: DiffPair[] = [];

  for (let ai = 0; ai < added.length; ai++) {
    const prevs = byAdded.get(ai);
    if (!prevs) {
      pureAdded.push(added[ai]!);
      continue;
    }
    const from = prevs.map((p) => p.line);
    const to = added[ai]!;
    if (prevs.length > 1) {
      changed.push({ kind: "merged", from, to });
    } else if (prevs[0]!.score >= POLISH_THRESHOLD) {
      polished.push({ kind: "polished", from, to });
    } else {
      changed.push({ kind: "updated", from, to });
    }
  }

  // Show merges before 1->1 updates for quick scanning.
  changed.sort((a, b) => (a.kind === "merged" ? 0 : 1) - (b.kind === "merged" ? 0 : 1));
  const pureRemoved = removed.filter((_, ri) => !matchedRemoved.has(ri));
  return { added: pureAdded, changed, polished, removed: pureRemoved };
}

/** Counts per lineage bucket for compact headers stored in change.json. */
export function diffCounts(group: DiffGroup): DiffCounts {
  const merged = group.changed.filter((c) => c.kind === "merged").length;
  return {
    added: group.added.length,
    merged,
    updated: group.changed.length - merged,
    minor: group.polished.length,
    removed: group.removed.length,
  };
}

/** Compact one-line summary from precomputed counts (e.g. "2 added · 2 merged · 5 updated · 9 minor · 2 removed"). */
export function diffCountsText(counts: DiffCounts): string {
  const parts: string[] = [];
  if (counts.added) parts.push(`${counts.added} added`);
  if (counts.merged) parts.push(`${counts.merged} merged`);
  if (counts.updated) parts.push(`${counts.updated} updated`);
  if (counts.minor) parts.push(`${counts.minor} minor`);
  if (counts.removed) parts.push(`${counts.removed} removed`);
  return parts.join(" · ");
}

/** Compact one-line summary of a grouped diff. */
export function diffSummaryText(group: DiffGroup): string {
  return diffCountsText(diffCounts(group));
}
