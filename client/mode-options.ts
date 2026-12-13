/** A provider's mode as `providers.modes` lists it. */
export type ModeEntry = { id: string; label: string; unattended: boolean; isDefault?: boolean };

/** The select's value for an unset mode. */
export const DEFAULT_MODE = "__default";

/**
 * The Mode select's options: an unset mode reads "Default (<the mode Paseo starts the provider in>)", as Thinking
 * names the model's default level; the unattended mode is marked; a stored mode the provider no longer lists stays.
 */
export function modeOptions(list: readonly ModeEntry[], value: string | null) {
  const fallback = list.find((m) => m.isDefault)?.label;
  return [
    ...(value ? [] : [{ value: DEFAULT_MODE, label: fallback ? `Default (${fallback})` : "Default" }]),
    ...list.map((m) => ({ value: m.id, label: m.unattended ? `${m.label} (unattended)` : m.label })),
    ...(value && !list.some((m) => m.id === value) ? [{ value, label: value }] : []),
  ];
}
