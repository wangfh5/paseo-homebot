/** A schedule's harness as the sheet edits it (null: unset, Paseo's default). */
export interface HarnessDraft {
  provider: string;
  model: string | null;
  thinking: string | null;
  modeId: string | null;
}

type Stored = { provider: string; model: string | null; modeId: string | null; thinkingOptionId: string | null };

export const draftOf = (h: Stored): HarnessDraft => ({ provider: h.provider, model: h.model, thinking: h.thinkingOptionId, modeId: h.modeId });

const same = (a: HarnessDraft, b: HarnessDraft) => a.provider === b.provider && a.model === b.model && a.thinking === b.thinking && a.modeId === b.modeId;

/**
 * What the schedule sheet's one Save does, given the saved row and the sheet's unsaved switch and pickers:
 * nothing; follow (writes the main chat's harness); stop following and keep the stored harness (writes nothing
 * to Paseo); or write a custom harness.
 */
export function planScheduleSave(
  row: { follow: boolean; stored: Stored },
  follow: boolean,
  draft: HarnessDraft,
): { kind: "none" } | { kind: "follow" } | { kind: "unfollow" } | { kind: "harness"; draft: HarnessDraft } {
  if (follow) return row.follow ? { kind: "none" } : { kind: "follow" };
  if (!same(draft, draftOf(row.stored))) return { kind: "harness", draft };
  return row.follow ? { kind: "unfollow" } : { kind: "none" };
}

/** An agent profile as the harness form uses it: Paseo's `daemon.agentProfiles` entry, its unset fields as null. */
export interface HarnessProfile extends HarnessDraft {
  id: string;
  name: string;
  icon: string | null;
  color: string | null;
  /** "Claude · Opus 5.5 · Auto · Medium", as Paseo's picker describes a profile. */
  summary: string;
}

/** Picking a profile copies its four fields; the form saves them as concrete values, not as a link to the profile. */
export const draftOfProfile = (p: HarnessProfile): HarnessDraft => ({ provider: p.provider, model: p.model, thinking: p.thinking, modeId: p.modeId });

/** The first profile the fields exactly equal, so the form can name it; none when any field differs. */
export const profileOf = <P extends HarnessProfile>(profiles: readonly P[] | undefined, draft: HarnessDraft): P | undefined =>
  profiles?.find((p) => same(draftOfProfile(p), draft));
