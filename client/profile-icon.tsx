import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { Icon, ProviderIcon } from "@getpaseo/plugin/client/ui";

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
