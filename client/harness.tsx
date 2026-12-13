import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon, ProviderIcon, ScrollView, SettingsRow, SettingsSelect, TextInput } from "@getpaseo/plugin/client/ui";
import { useQueries, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { modelsRpc, profilesRpc, providersRpc } from "../shared/rpc";
import { type HarnessDraft, type HarnessProfile, draftOfProfile, profileOf } from "../shared/schedule-edit";
import { ProfileIcon } from "./profile-icon";

const DEFAULT = "__default";
/** Below this width the picker drills down (harnesses, then one harness's models) instead of two columns. */
const TWO_COLUMNS = 400;
/** The Model row's inset (Paseo's settings rows pad 16): the open menu keeps it on the sides and below, matching the row's own padding above. */
const ROW_INSET = 16;

type Colors = PluginSurfaceProps["theme"]["colors"];
type Model = { id: string; label: string; isDefault: boolean; legacy: boolean; thinking: { id: string; label: string }[]; defaultThinking: string | null };

const providersKey = ["homebot.providers"];
const modelsKey = (provider: string) => ["homebot.models", provider];

/** This host's harnesses and their models, for the New bot form and the Bot panel. */
export function useHarnesses(provider: string) {
  const listProviders = useRpc(providersRpc);
  const listModels = useRpc(modelsRpc);
  const providers = useQuery({ queryKey: providersKey, queryFn: () => listProviders({}), staleTime: 60_000 });
  const models = useQuery({ queryKey: modelsKey(provider), queryFn: () => listModels({ provider }), staleTime: 60_000, retry: false });
  return { providers, models };
}

/** This host's agent profiles, for the harness form. */
export function useProfiles(enabled = true) {
  const list = useRpc(profilesRpc);
  return useQuery({ queryKey: ["homebot.profiles"], queryFn: () => list({}), staleTime: 60_000, retry: false, enabled });
}

export function harnessLabel(providers: readonly { id: string; label: string }[] | undefined, provider: string) {
  return providers?.find((p) => p.id === provider)?.label ?? provider;
}

const defaultOf = (list: readonly Model[]) => list.find((m) => m.isDefault) ?? list[0];
const errorText = (e: unknown) => (e ? String((e as Error).message ?? e) : null);

/**
 * Paseo's model picker, redrawn with the plugin kit (Paseo does not export its own): a row showing the chosen model,
 * which opens a search box over harnesses on the left and their models on the right. Picking the model Paseo marks
 * as default stores no model (the bot follows the default). Thinking is its own row below, as in Paseo's composer,
 * since each model has its own levels. Another harness resets thinking; another model keeps it when it has it too.
 */
export function HarnessPicker(props: HarnessPickerProps) {
  return <>{useHarnessRows(props)}</>;
}

type HarnessPickerProps = {
  provider: string;
  model: string | null;
  thinking: string | null;
  onChange: (provider: string, model: string | null, thinking: string | null) => void;
  disabled?: boolean;
  colors: Colors;
  /** With these, the menu lists this host's agent profiles first; picking one sets all four fields at once. */
  modeId?: string | null;
  onProfile?: (draft: HarnessDraft) => void;
};

/**
 * The picker's rows (Model with its open menu, then Thinking) as separate children, so a SettingsCard divides them.
 * When the fields exactly equal a profile, the Model row names that profile instead of the model.
 */
export function useHarnessRows({ provider, model, thinking, onChange, disabled, colors, modeId, onProfile }: HarnessPickerProps) {
  const { providers, models } = useHarnesses(provider);
  const profiles = useProfiles(!!onProfile);
  const profile = onProfile ? profileOf(profiles.data, { provider, model, thinking, modeId: modeId ?? null }) : undefined;
  const [open, setOpen] = useState(false);
  const list = models.data ?? [];
  const chosen = model ? list.find((m) => m.id === model) : defaultOf(list);
  const modelLabel = models.isLoading ? "…" : (chosen?.label ?? model ?? "Default model");
  const triggerLabel = profile?.name ?? modelLabel;

  const levels = chosen?.thinking ?? [];
  const defaultLevel = levels.find((t) => t.id === chosen?.defaultThinking)?.label ?? chosen?.defaultThinking;
  const thinkingOptions = [{ value: DEFAULT, label: defaultLevel ? `Default (${defaultLevel})` : "Default" }, ...levels.map((t) => ({ value: t.id, label: t.label }))];
  if (thinking && !levels.some((t) => t.id === thinking)) thinkingOptions.push({ value: thinking, label: thinking });

  const pick = (nextProvider: string, next: Model, all: readonly Model[]) => {
    const nextModel = next.id === defaultOf(all)?.id ? null : next.id;
    const keep = nextProvider === provider && thinking && next.thinking.some((t) => t.id === thinking) ? thinking : null;
    onChange(nextProvider, nextModel, keep);
    setOpen(false);
  };
  const pickProfile = (p: HarnessProfile) => {
    onProfile?.(draftOfProfile(p));
    setOpen(false);
  };

  return [
    // The open menu belongs to the Model row: one card child, so the card's divider falls only after it.
    <View key="model">
    <SettingsRow label="Model" error={errorText(providers.error) ?? errorText(models.error)}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={profile ? `Model: ${profile.name} (${modelLabel})` : `Model: ${triggerLabel}`}
        disabled={disabled}
        onPress={() => setOpen((o) => !o)}
        style={{ flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: 10, paddingVertical: 6, borderRadius: 8, backgroundColor: colors.surface2, opacity: disabled ? 0.5 : 1, maxWidth: 260 }}
      >
        {profile ? <ProfileIcon profile={profile} size={14} colors={colors} /> : <ProviderIcon provider={provider} size={14} color={colors.foreground} />}
        <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: 13, flexShrink: 1 }}>
          {triggerLabel}
        </Text>
        <Icon name={open ? "ChevronUp" : "ChevronDown"} size={14} color={colors.foregroundMuted} />
      </Pressable>
    </SettingsRow>
    {open ? (
      <ModelMenu
        provider={provider}
        model={chosen?.id ?? null}
        providers={providers.data ?? []}
        onPick={pick}
        profiles={onProfile ? (profiles.data ?? []) : []}
        profile={profile?.id ?? null}
        onProfile={pickProfile}
        colors={colors}
      />
    ) : null}
    </View>,
    levels.length > 0 || thinking ? (
      <SettingsSelect
        key="thinking"
        label="Thinking"
        value={thinking ?? DEFAULT}
        options={thinkingOptions}
        disabled={disabled || models.isLoading}
        onValueChange={(next) => onChange(provider, model, next === DEFAULT ? null : next)}
      />
    ) : null,
  ];
}

function ModelMenu({
  provider,
  model,
  providers,
  onPick,
  profiles,
  profile,
  onProfile,
  colors,
}: {
  provider: string;
  model: string | null;
  providers: readonly { id: string; label: string }[];
  onPick: (provider: string, model: Model, all: readonly Model[]) => void;
  profiles: readonly HarnessProfile[];
  /** The profile the fields equal: it is checked instead of a model. */
  profile: string | null;
  onProfile: (profile: HarnessProfile) => void;
  colors: Colors;
}) {
  const listModels = useRpc(modelsRpc);
  const [query, setQuery] = useState("");
  const [browsing, setBrowsing] = useState(provider);
  // Narrow: null shows the profiles and harness list, a value shows that harness's models.
  const [drilled, setDrilled] = useState<string | null>(profiles.length ? null : provider);
  const [width, setWidth] = useState(0);
  const [showLegacy, setShowLegacy] = useState(false);
  const wide = width >= TWO_COLUMNS;
  const q = query.trim().toLowerCase();
  const all = providers.some((p) => p.id === provider) ? providers : [{ id: provider, label: provider }, ...providers];
  // Search looks through every harness, as Paseo's does; otherwise only the one being browsed is fetched.
  const wanted = q ? all.map((p) => p.id) : [wide ? browsing : (drilled ?? browsing)];
  const results = useQueries({
    queries: wanted.map((id) => ({ queryKey: modelsKey(id), queryFn: () => listModels({ provider: id }), staleTime: 60_000, retry: false })),
  });
  const resultOf = (id: string) => results[wanted.indexOf(id)];
  const modelsOf = (id: string): readonly Model[] => resultOf(id)?.data ?? [];
  const label = (id: string) => all.find((p) => p.id === id)?.label ?? id;

  const row = (selected: boolean) => ({
    flexDirection: "row" as const,
    alignItems: "center" as const,
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 9,
    backgroundColor: selected ? colors.surface2 : "transparent",
  });
  const muted = { color: colors.foregroundMuted, fontSize: 12 };
  const note = (text: string, danger = false) => <Text style={{ color: danger ? colors.statusDanger : colors.foregroundMuted, fontSize: 12, padding: 12 }}>{text}</Text>;

  const heading = (text: string) => <Text style={[muted, { paddingHorizontal: 12, paddingTop: 10, paddingBottom: 4 }]}>{text}</Text>;

  // Profiles first, as in Paseo's picker: icon, name, then what it sets.
  const profileRow = (p: HarnessProfile) => (
    <Pressable key={`profile/${p.id}`} accessibilityRole="button" accessibilityLabel={`${p.name} (${p.summary})`} onPress={() => onProfile(p)} style={row(p.id === profile)}>
      <ProfileIcon profile={p} size={16} colors={colors} />
      <View style={{ flex: 1, minWidth: 0 }}>
        <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: 13 }}>
          {p.name}
        </Text>
        <Text numberOfLines={1} style={muted}>
          {p.summary}
        </Text>
      </View>
      {p.id === profile ? <Icon name="Check" size={14} color={colors.foreground} /> : null}
    </Pressable>
  );
  const shownProfiles = q ? profiles.filter((p) => `${p.name} ${p.summary}`.toLowerCase().includes(q)) : profiles;
  const profileBlock = shownProfiles.length ? (
    <View style={{ borderBottomWidth: 1, borderBottomColor: colors.border, paddingBottom: 4 }}>
      {heading("Profiles")}
      {shownProfiles.map(profileRow)}
    </View>
  ) : null;

  const modelRow = (id: string, m: Model, list: readonly Model[]) => {
    const selected = !profile && id === provider && m.id === model;
    return (
      <Pressable key={`${id}/${m.id}`} accessibilityRole="button" accessibilityLabel={`${m.label} (${label(id)})`} onPress={() => onPick(id, m, list)} style={row(selected)}>
        <ProviderIcon provider={id} size={14} color={colors.foreground} />
        <View style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "baseline", gap: 8, flexWrap: "wrap" }}>
          <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: 13 }}>
            {m.label}
          </Text>
          <Text numberOfLines={1} style={muted}>
            {m.id}
            {m.isDefault ? " · default" : ""}
          </Text>
        </View>
        {selected ? <Icon name="Check" size={14} color={colors.foreground} /> : null}
      </Pressable>
    );
  };

  const modelList = (id: string) => {
    const r = resultOf(id);
    if (r?.isLoading) return note("Loading models…");
    if (r?.error) return note(errorText(r.error) ?? "", true);
    const list = modelsOf(id);
    // Older models fold away as in Paseo, unless one of them is the chosen model.
    const current = list.filter((m) => !m.legacy || (id === provider && m.id === model));
    const older = list.filter((m) => !current.includes(m));
    return (
      <>
        {current.map((m) => modelRow(id, m, list))}
        {older.length === 0 ? null : showLegacy ? (
          older.map((m) => modelRow(id, m, list))
        ) : (
          <Pressable accessibilityRole="button" onPress={() => setShowLegacy(true)} style={row(false)}>
            <Text style={muted}>Show {older.length} older models</Text>
          </Pressable>
        )}
      </>
    );
  };

  const harnessRow = (p: { id: string; label: string }, selected: boolean, onPress: () => void, chevron: boolean) => (
    <Pressable key={p.id} accessibilityRole="button" accessibilityLabel={p.label} onPress={onPress} style={row(selected)}>
      <ProviderIcon provider={p.id} size={16} color={colors.foreground} />
      <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: 14, flex: 1 }}>
        {p.label}
      </Text>
      {chevron ? <Icon name="ChevronRight" size={14} color={colors.foregroundMuted} /> : null}
    </Pressable>
  );

  const searchHits = () => {
    const hits = all.flatMap((p) =>
      modelsOf(p.id)
        .filter((m) => `${p.label} ${m.label} ${m.id}`.toLowerCase().includes(q))
        .map((m) => modelRow(p.id, m, modelsOf(p.id))),
    );
    if (hits.length) return shownProfiles.length ? [<View key="models-heading">{heading("Models")}</View>, ...hits] : hits;
    return shownProfiles.length ? null : note(results.some((r) => r.isLoading) ? "Searching…" : "No model matches");
  };

  const browse = (go: () => void) => () => {
    go();
    setShowLegacy(false);
  };

  return (
    <View
      onLayout={(e) => setWidth(e.nativeEvent.layout.width)}
      style={{ marginHorizontal: ROW_INSET, marginBottom: ROW_INSET, borderWidth: 1, borderColor: colors.border, borderRadius: 10, backgroundColor: colors.surface1, overflow: "hidden" }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 12, paddingVertical: 8, borderBottomWidth: 1, borderBottomColor: colors.border }}>
        <Icon name="Search" size={14} color={colors.foregroundMuted} />
        <TextInput
          value={query}
          onChangeText={setQuery}
          placeholder={profiles.length ? "Search models and profiles..." : "Search models..."}
          placeholderTextColor={colors.foregroundMuted}
          autoCapitalize="none"
          autoCorrect={false}
          style={{ flex: 1, color: colors.foreground, fontSize: 13, paddingVertical: 4, outlineWidth: 0 }}
        />
      </View>
      {width === 0 ? null : q ? (
        <ScrollView style={{ maxHeight: 360 }}>
          {profileBlock}
          {searchHits()}
        </ScrollView>
      ) : wide ? (
        <>
        {profileBlock}
        <View style={{ flexDirection: "row", height: 360 }}>
          <ScrollView style={{ width: Math.min(200, Math.round(width * 0.36)), flexGrow: 0, borderRightWidth: 1, borderRightColor: colors.border }}>
            {all.map((p) => harnessRow(p, p.id === browsing, browse(() => setBrowsing(p.id)), false))}
          </ScrollView>
          <ScrollView style={{ flex: 1 }}>
            <Text style={[muted, { paddingHorizontal: 12, paddingTop: 10, paddingBottom: 4 }]}>{label(browsing)}</Text>
            {modelList(browsing)}
          </ScrollView>
        </View>
        </>
      ) : drilled ? (
        <ScrollView style={{ maxHeight: 360 }}>
          <Pressable accessibilityRole="button" accessibilityLabel="All harnesses" onPress={() => setDrilled(null)} style={[row(false), { paddingVertical: 8 }]}>
            <Icon name="ChevronLeft" size={14} color={colors.foregroundMuted} />
            <ProviderIcon provider={drilled} size={14} color={colors.foreground} />
            <Text style={{ color: colors.foreground, fontSize: 13, fontWeight: "600" }}>{label(drilled)}</Text>
          </Pressable>
          {modelList(drilled)}
        </ScrollView>
      ) : (
        <ScrollView style={{ maxHeight: 360 }}>
          {profileBlock}
          {profileBlock ? heading("Providers") : null}
          {all.map((p) => harnessRow(p, p.id === provider, browse(() => setDrilled(p.id)), true))}
        </ScrollView>
      )}
    </View>
  );
}
