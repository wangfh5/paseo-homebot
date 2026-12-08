import { type PluginScreenProps, useRpc } from "@getpaseo/plugin/client";
import { Icon, SettingsCard } from "@getpaseo/plugin/client/ui";
import { useMutation } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { Pressable, Text, TextInput, View } from "react-native";
import { botIconSvg, ICON_COLORS, ICON_GLYPHS, type IconGlyph } from "../shared/icon";
import { botAdoptRpc, botCreateRpc } from "../shared/rpc";
import { HarnessPicker } from "./harness";

/** A tappable icon preview; the chosen one has an accent ring. */
function IconChoice({ svg, label, selected, accent, onPress }: {
  svg: string;
  label: string;
  selected: boolean;
  accent: string;
  onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ selected }}
      onPress={onPress}
      style={{ padding: 3, borderRadius: 11, borderWidth: 2, borderColor: selected ? accent : "transparent" }}
    >
      <Icon icon={{ svg }} size={32} />
    </Pressable>
  );
}

/**
 * One form screen for both ways to get a bot: a new folder, or an existing one (adopt). A switch at the top
 * flips between them; `params.mode` ("adopt" from "Adopt folder as bot…") only picks where it starts.
 */
export function BotFormScreen({ theme, layout, host, params, navigation }: PluginScreenProps) {
  const [adopt, setAdopt] = useState(params.mode === "adopt");
  const c = theme.colors;
  const styles = useMemo(
    () => ({
      root: { flex: 1, padding: layout.compact ? 16 : 24, gap: 8, backgroundColor: c.surface0 },
      label: { color: c.foregroundMuted, fontSize: 12, marginTop: 8 },
      input: {
        color: c.foreground,
        borderWidth: 1,
        borderColor: c.border,
        borderRadius: 6,
        paddingHorizontal: 10,
        paddingVertical: 8,
        backgroundColor: c.surface1,
      },
      button: { marginTop: 16, paddingVertical: 10, paddingHorizontal: 14, borderRadius: 6, backgroundColor: c.accent, alignSelf: "flex-start" as const },
      buttonText: { color: c.accentForeground },
      muted: { color: c.foregroundMuted, fontSize: 13 },
      icons: { flexDirection: "row" as const, flexWrap: "wrap" as const, gap: 6 },
      error: { color: c.statusDanger, fontSize: 13 },
      tabs: { flexDirection: "row" as const, alignSelf: "flex-start" as const, borderWidth: 1, borderColor: c.border, borderRadius: 6, overflow: "hidden" as const },
      tab: { paddingVertical: 6, paddingHorizontal: 12 },
    }),
    [c, layout.compact],
  );
  const [name, setName] = useState("");
  const [glyph, setGlyph] = useState<IconGlyph>("robot");
  // Unset: the server picks the colour from the new bot's id.
  const [color, setColor] = useState(undefined as number | undefined);
  const [parent, setParent] = useState("");
  const [harness, setHarness] = useState<{ provider: string; model: string | null; thinking: string | null }>({ provider: "claude", model: null, thinking: null });
  const [path, setPath] = useState("");
  const create = useRpc(botCreateRpc);
  const adoptRpc = useRpc(botAdoptRpc);
  const submit = useMutation({
    mutationFn: () =>
      adopt
        ? adoptRpc({ path })
        : create({
            name,
            glyph,
            provider: harness.provider,
            ...(harness.model ? { model: harness.model } : {}),
            ...(harness.thinking ? { thinking: harness.thinking } : {}),
            ...(color === undefined ? {} : { color }),
            ...(parent ? { parent } : {}),
          }),
    onSuccess: (bot) => navigation?.openAgent({ agentId: bot.mainAgentId, serverId: host.id }),
  });
  const ready = adopt ? path.trim() !== "" : name.trim() !== "";

  return (
    <View style={styles.root}>
      <View style={styles.tabs} accessibilityRole="tablist">
        {([[false, "New folder"], [true, "Existing folder"]] as const).map(([value, label]) => (
          <Pressable
            key={label}
            accessibilityRole="tab"
            accessibilityState={{ selected: adopt === value }}
            disabled={submit.isPending}
            onPress={() => setAdopt(value)}
            style={[styles.tab, { backgroundColor: adopt === value ? c.surface2 : "transparent" }]}
          >
            <Text style={{ color: adopt === value ? c.foreground : c.foregroundMuted, fontSize: 13 }}>{label}</Text>
          </Pressable>
        ))}
      </View>
      {adopt ? (
        <>
          <Text style={styles.muted}>Turns a folder that already exists into a bot, for example one moved over from Orca. Its files are kept; missing bot files are added.</Text>
          <Text style={styles.label}>Folder (absolute path on the daemon host)</Text>
          <TextInput style={styles.input} value={path} onChangeText={setPath} autoCapitalize="none" placeholder="~/Bots/my-bot" placeholderTextColor={c.foregroundMuted} />
        </>
      ) : (
        <>
          <Text style={styles.label}>Name</Text>
          <TextInput style={styles.input} value={name} onChangeText={setName} placeholder="Atlas" placeholderTextColor={c.foregroundMuted} />
          <Text style={styles.label}>Main chat</Text>
          <SettingsCard>
            <HarnessPicker provider={harness.provider} model={harness.model} thinking={harness.thinking} colors={c} disabled={submit.isPending} onChange={(provider, model, thinking) => setHarness({ provider, model, thinking })} />
          </SettingsCard>
          <Text style={styles.label}>Icon</Text>
          <View style={styles.icons}>
            {ICON_GLYPHS.map((g) => (
              <IconChoice key={g} svg={botIconSvg(g, color ?? 0)} label={`Icon ${g}`} selected={g === glyph} accent={c.accent} onPress={() => setGlyph(g)} />
            ))}
          </View>
          <View style={styles.icons}>
            {ICON_COLORS.map((_, i) => (
              <IconChoice key={i} svg={botIconSvg(glyph, i)} label={`Colour ${i + 1}`} selected={i === color} accent={c.accent} onPress={() => setColor(i === color ? undefined : i)} />
            ))}
          </View>
          <Text style={styles.muted}>{color === undefined ? "No colour chosen: the preview shows the first; the bot gets one picked from its id." : "Tap the colour again to let the bot id pick it."} Replace the folder's icon.svg any time.</Text>
          <Text style={styles.label}>Parent folder</Text>
          <TextInput style={styles.input} value={parent} onChangeText={setParent} autoCapitalize="none" placeholder="~/Bots" placeholderTextColor={c.foregroundMuted} />
        </>
      )}
      <Pressable
        accessibilityRole="button"
        disabled={!ready || submit.isPending}
        onPress={() => submit.mutate()}
        style={[styles.button, { opacity: ready && !submit.isPending ? 1 : 0.5 }]}
      >
        <Text style={styles.buttonText}>{submit.isPending ? "Working…" : adopt ? "Adopt folder" : "Create bot"}</Text>
      </Pressable>
      {submit.error ? <Text style={styles.error}>{submit.error.message}</Text> : null}
      {submit.data ? <Text style={styles.muted}>Bot ready: {submit.data.botId}</Text> : null}
    </View>
  );
}
