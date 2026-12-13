import type { WorkspaceIndicator } from "@getpaseo/plugin";

/** Paseo 0.21's `waiting` (no turn running, but subagents or background work it started are), absent from older SDK types. */
export type Bucket = WorkspaceIndicator | "waiting";

/** Paseo's collapsed-row order: whatever needs you, then failures, then work in progress, then waiting (then unread). */
const LIVE = ["needs_input", "failed", "running", "waiting"] as const;

/** The badge for a bot whose workspaces show `indicators`; `unread` when a reply is waiting to be read. */
export function badgeBucket(indicators: Iterable<string>, unread: boolean): Bucket {
  const seen = new Set(indicators);
  return LIVE.find((b) => seen.has(b)) ?? (unread ? "attention" : "done");
}

/**
 * Paseo's waiting mark: the running ring's stroke and colour as 8 still dashes, no centre dot, 10 across,
 * a dash (not a gap) across the top.
 */
export function waitingRingSvg(color: string) {
  const r = (10 - 1.5) / 2;
  const dash = (2 * Math.PI * r) / 16;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10" viewBox="0 0 10 10"><circle cx="5" cy="5" r="${r}" fill="none" stroke="${color}" stroke-width="1.5" stroke-dasharray="${dash} ${dash}" transform="rotate(-101.25 5 5)"/></svg>`;
}
