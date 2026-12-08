import { useRpc } from "@getpaseo/plugin/client";
import { SettingsSelect } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { modelsRpc, providersRpc } from "../shared/rpc";

const DEFAULT = "__default";

/** This host's harnesses and their models, for the New bot form and the Bot panel. */
export function useHarnesses(provider: string) {
  const listProviders = useRpc(providersRpc);
  const listModels = useRpc(modelsRpc);
  const providers = useQuery({ queryKey: ["homebot.providers"], queryFn: () => listProviders({}), staleTime: 60_000 });
  const models = useQuery({ queryKey: ["homebot.models", provider], queryFn: () => listModels({ provider }), staleTime: 60_000, retry: false });
  return { providers, models };
}

export function harnessLabel(providers: readonly { id: string; label: string }[] | undefined, provider: string) {
  return providers?.find((p) => p.id === provider)?.label ?? provider;
}

/** Harness and model selects; picking another harness resets the model to its default. */
export function HarnessPicker({
  provider,
  model,
  onChange,
  disabled,
}: {
  provider: string;
  model: string | null;
  onChange: (provider: string, model: string | null) => void;
  disabled?: boolean;
}) {
  const { providers, models } = useHarnesses(provider);
  const providerOptions = (providers.data ?? []).map((p) => ({ value: p.id, label: p.label }));
  if (!providerOptions.some((o) => o.value === provider)) providerOptions.unshift({ value: provider, label: provider });
  const list = models.data ?? [];
  const fallback = list.find((m) => m.isDefault) ?? list[0];
  const modelOptions = [{ value: DEFAULT, label: fallback ? `Default (${fallback.label})` : "Default" }, ...list.map((m) => ({ value: m.id, label: m.label }))];
  if (model && !list.some((m) => m.id === model)) modelOptions.push({ value: model, label: model });
  return (
    <>
      <SettingsSelect
        label="Harness"
        value={provider}
        options={providerOptions}
        disabled={disabled}
        error={providers.error ? String(providers.error.message ?? providers.error) : null}
        onValueChange={(next) => next !== provider && onChange(next, null)}
      />
      <SettingsSelect
        label="Model"
        value={model ?? DEFAULT}
        options={modelOptions}
        disabled={disabled || models.isLoading}
        error={models.error ? String(models.error.message ?? models.error) : null}
        onValueChange={(next) => onChange(provider, next === DEFAULT ? null : next)}
      />
    </>
  );
}
