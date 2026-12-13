import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { Icon, ProviderIcon, SettingsRow } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { type HarnessDraft, type HarnessProfile, draftOfProfile, profileOf } from "../shared/schedule-edit";
import { inlineMenuStyle, useProfiles } from "./harness";

type Colors = PluginSurfaceProps["theme"]["colors"];

// Paseo's profile icon keys and the Lucide icon each draws (Paseo does not export its registry).
const ICONS: Record<string, string> = {
  code: "Code",
  terminal: "Terminal",
  bug: "Bug",
  wrench: "Wrench",
  hammer: "Hammer",
  flask: "FlaskConical",
  testTube: "TestTube",
  microscope: "Microscope",
  search: "Search",
  eye: "Eye",
  palette: "Palette",
  feather: "Feather",
  pencil: "Pencil",
  fileText: "FileText",
  book: "Book",
  rocket: "Rocket",
  package: "Package",
  boxes: "Boxes",
  server: "Server",
  database: "Database",
  cpu: "Cpu",
  cloud: "Cloud",
  globe: "Globe",
  gitBranch: "GitBranch",
  layers: "Layers",
  compass: "Compass",
  brain: "Brain",
  sparkles: "Sparkles",
  shield: "Shield",
};

// Paseo's identity colours (shared with host badges and workspace labels), per colour scheme.
const LIGHT: Record<string, string> = {
  violet: "#6d49b5",
  sky: "#3d6985",
  emerald: "#3e6e5d",
  orange: "#845838",
  pink: "#974168",
  indigo: "#5251c2",
  teal: "#3e6d6c",
  red: "#9c4243",
  amber: "#716239",
  blue: "#39649e",
};
const DARK: Record<string, string> = {
  violet: "#a392d5",
  sky: "#6aa6ce",
  emerald: "#6cae96",
  orange: "#cc8f64",
  pink: "#d87da3",
  indigo: "#9299d5",
  teal: "#6cacab",
  red: "#d88381",
  amber: "#b29d64",
  blue: "#7ba1d5",
};

/** The plugin theme has no colour scheme, so read it off the background. */
function isLight(hex: string) {
  const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})/i.exec(hex);
  if (!m) return false;
  const [r, g, b] = m.slice(1).map((x) => parseInt(x, 16));
  return 0.299 * r + 0.587 * g + 0.114 * b > 128;
}

/** A profile's icon as Paseo draws it: its icon key, else its provider's icon, tinted with its identity colour. */
export function ProfileIcon({ profile, size, colors }: { profile: { icon: string | null; color: string | null; provider: string }; size: number; colors: Colors }) {
  const color = (profile.color && (isLight(colors.surface0) ? LIGHT : DARK)[profile.color]) || colors.foregroundMuted;
  const name = profile.icon ? ICONS[profile.icon] : undefined;
  return name ? <Icon name={name} size={size} color={color} /> : <ProviderIcon provider={profile.provider} size={size} color={color} />;
}

/**
 * The harness form's first row: this host's agent profiles as a select (icon, name, what it sets) plus None. Picking a
 * profile copies its fields into the draft; the row names the profile the fields exactly equal, else None, so editing
 * Model, Thinking or Mode updates it at once. None leaves the fields as they are. No row when the host has no profile.
 */
export function useProfileRow({ value, onPick, disabled, colors }: { value: HarnessDraft; onPick: (draft: HarnessDraft) => void; disabled?: boolean; colors: Colors }) {
  const profiles = useProfiles();
  const [open, setOpen] = useState(false);
  const list = profiles.data ?? [];
  if (!list.length) return null;
  const current = profileOf(list, value);
  const muted = { color: colors.foregroundMuted, fontSize: 12 };
  const option = (p: HarnessProfile | null) => {
    const selected = (p?.id ?? null) === (current?.id ?? null);
    return (
      <Pressable
        key={p?.id ?? "none"}
        accessibilityRole="button"
        accessibilityLabel={p ? `${p.name} (${p.summary})` : "None"}
        onPress={() => {
          if (p) onPick(draftOfProfile(p));
          setOpen(false);
        }}
        style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 12, paddingVertical: 9, backgroundColor: selected ? colors.surface2 : "transparent" }}
      >
        {p ? <ProfileIcon profile={p} size={16} colors={colors} /> : <Icon name="Minus" size={16} color={colors.foregroundMuted} />}
        <View style={{ flex: 1, minWidth: 0 }}>
          <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: 13 }}>
            {p ? p.name : "None"}
          </Text>
          <Text numberOfLines={1} style={muted}>
            {p ? p.summary : "Model, thinking and mode set below"}
          </Text>
        </View>
        {selected ? <Icon name="Check" size={14} color={colors.foreground} /> : null}
      </Pressable>
    );
  };
  return (
    <View key="profile">
      <SettingsRow label="Profile">
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`Profile: ${current?.name ?? "None"}`}
          disabled={disabled}
          onPress={() => setOpen((o) => !o)}
          style={{ flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: 10, paddingVertical: 6, borderRadius: 8, backgroundColor: colors.surface2, opacity: disabled ? 0.5 : 1, maxWidth: 260 }}
        >
          {current ? <ProfileIcon profile={current} size={14} colors={colors} /> : null}
          <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: 13, flexShrink: 1 }}>
            {current?.name ?? "None"}
          </Text>
          <Icon name={open && !disabled ? "ChevronUp" : "ChevronDown"} size={14} color={colors.foregroundMuted} />
        </Pressable>
      </SettingsRow>
      {open && !disabled ? (
        <View style={inlineMenuStyle(colors)}>
          {option(null)}
          {list.map(option)}
        </View>
      ) : null}
    </View>
  );
}
