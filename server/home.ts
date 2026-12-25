import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmSync, rmdirSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { botIconSvg, colorFor, type IconGlyph } from "../shared/icon";
import { MEMORY_SEED } from "./memory-lines";
import { CLAUDE_MD, GITIGNORE, SETTINGS_JSON, soulMd } from "./templates";

export interface HomebotJson {
  homebot: 1;
  id: string;
  name: string;
  /** Older bots only; new bots get none. When set it still prefixes chat titles and the rules head. */
  emoji?: string;
  /** The main chat; workers and channel chats follow it. `provider` unset means claude; `model` unset means the provider's default; `modeId` unset means `auto` for claude, else the provider's default; `thinkingOptionId` unset means the model's default. */
  main: { provider?: string; model?: string; modeId?: string; thinkingOptionId?: string };
  /** Memory tidy-up; unset means on, every night. `since`: when it was last turned on. */
  tidyUp?: { on: boolean; every?: "night" | "week"; since?: number };
  /** Weekly structure review (Sundays from 5 AM); unset means on. `since`: when it was last turned on. */
  restructure?: { on: boolean; since?: number };
  /** Channel side-chat settings; `archiveAfterHours` unset means 72 (3 days), `null` means off. */
  channels?: { archiveAfterHours?: number | null };
  /** Ids of this bot's Paseo schedules that keep their own harness; every other schedule in the home follows `main`. */
  customSchedules?: string[];
}

export const DEFAULT_CHANNEL_ARCHIVE_HOURS = 72;

/** Channel side-chat idle archive threshold in hours, or `null` when turned off. */
export function channelArchiveHours(marker: HomebotJson): number | null {
  const raw = marker.channels?.archiveAfterHours;
  if (raw === undefined) return DEFAULT_CHANNEL_ARCHIVE_HOURS;
  if (raw === null) return null;
  if (typeof raw === "number" && Number.isFinite(raw)) return raw > 0 ? raw : null;
  return DEFAULT_CHANNEL_ARCHIVE_HOURS;
}

export const MARKER = "homebot.json";
const MARKER_MAX = 16 * 1024;
const BOT_ID = /^b_[0-9a-f-]{36}$/;
// Claude Code does not load CLAUDE.md from these paths.
const SCRATCHPAD = /(^|\/)claude(-\d+)?\/[^/]+\/[^/]+\/scratchpad(\/|$)/;

export const newBotId = () => `b_${randomUUID()}`;

/** Synchronous and size-bounded: safe inside blocking hooks. Null means "not a bot home". */
export function readMarker(home: string): HomebotJson | null {
  const text = readRegular(join(home, MARKER), MARKER_MAX);
  if (text === null) return null;
  try {
    const json = JSON.parse(text);
    if (!json || json.homebot !== 1 || typeof json.id !== "string" || !BOT_ID.test(json.id)) return null;
    return withDefaults(json);
  } catch {
    return null;
  }
}

/** Keys the plugin does not know are kept, so a rewrite (a copied folder's new id) does not drop them. */
function withDefaults(json: Partial<HomebotJson> & { id: string }): HomebotJson {
  return {
    homebot: 1,
    ...json,
    id: json.id,
    name: typeof json.name === "string" && json.name ? json.name : "Bot",
    main: { ...(json.main ?? {}) },
  };
}

const markerText = (marker: HomebotJson) => `${JSON.stringify(marker, null, 2)}\n`;

export function writeMarker(home: string, marker: HomebotJson) {
  writeFileSync(join(home, MARKER), markerText(marker));
}

export function assertPlaceable(path: string) {
  if (SCRATCHPAD.test(path) || path.split("/").includes(".artifact-work")) {
    throw new Error(`Claude Code does not load CLAUDE.md from ${path}; choose another folder`);
  }
}

/** Absolute, symlink-free path for an existing folder (macOS /tmp is /private/tmp). */
export function canonical(path: string) {
  const abs = resolve(path.replace(/^~(?=\/|$)/, homedir()));
  return existsSync(abs) ? realpathSync(abs) : abs;
}

export function defaultParent() {
  return join(homedir(), "Bots");
}

export function slugify(name: string) {
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  return slug || `bot-${Date.now().toString(36)}`;
}

export function newMarker(name: string, main: HomebotJson["main"] = { provider: "claude", modeId: "auto" }): HomebotJson {
  return withDefaults({ id: newBotId(), name, main });
}

export const mainProvider = (marker: HomebotJson) => marker.main.provider || "claude";

/** The bot's name, prefixed by the emoji an older homebot.json may still carry. */
export function botLabel(marker: HomebotJson) {
  return typeof marker.emoji === "string" && marker.emoji.trim() ? `${marker.emoji.trim()} ${marker.name}` : marker.name;
}

/** The existing `.claude/settings.local.json` as a plain object (`{}` if absent). Throws before anything is written if it cannot be merged. */
export function readLocalSettings(home: string): Record<string, unknown> {
  const local = join(home, ".claude", "settings.local.json");
  if (!existsSync(local)) return {};
  let json: unknown;
  try {
    json = JSON.parse(readFileSync(local, "utf8"));
  } catch {
    throw new Error(`${local} is not valid JSON; fix or remove it`);
  }
  if (!json || typeof json !== "object" || Array.isArray(json)) throw new Error(`${local} is not a JSON object; fix or remove it`);
  return json as Record<string, unknown>;
}

/** True for anything at `path`, a dangling symlink included. */
const present = (path: string) => {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
};

/**
 * Writes `homebot.json` when `writeMarkerFile` is set and the missing template files (never overwriting),
 * and points auto memory at this host's path. The soul and skills use the layout most harnesses read:
 * `AGENTS.md` links to `SOUL.md`, and skills live in `.agents/skills` with `.claude/skills` linking there
 * (an existing `.claude/skills` folder moves over). Returns an undo that takes back what it created or
 * moved and restores `settings.local.json`, for a create or adopt that fails afterwards.
 */
export function seedHome(
  home: string,
  marker: HomebotJson,
  writeMarkerFile: boolean,
  localSettings: Record<string, unknown>,
  icon: { glyph?: IconGlyph; color?: number } = {},
) {
  const undos: Array<() => void> = [];
  const mkdirs = (dir: string) => {
    if (present(dir)) return;
    mkdirs(dirname(dir));
    mkdirSync(dir);
    // A folder that is no longer empty stays.
    undos.push(() => {
      try {
        rmdirSync(dir);
      } catch {}
    });
  };
  const create = (rel: string, make: (file: string) => void) => {
    const file = join(home, rel);
    if (present(file)) return;
    mkdirs(dirname(file));
    make(file);
    undos.push(() => rmSync(file, { force: true }));
  };
  const write = (rel: string, content: string) => create(rel, (file) => writeFileSync(file, content));
  const link = (rel: string, target: string) => create(rel, (file) => symlinkSync(target, file));
  if (writeMarkerFile) write(MARKER, markerText(marker));
  write("CLAUDE.md", CLAUDE_MD);
  write("SOUL.md", soulMd(marker.name));
  link("AGENTS.md", "SOUL.md");
  write("memory/MEMORY.md", MEMORY_SEED);
  write(".claude/settings.json", SETTINGS_JSON);
  write(".gitignore", GITIGNORE);
  write("icon.svg", botIconSvg(icon.glyph ?? "robot", icon.color ?? colorFor(marker.id)));
  const skills = join(home, ".agents", "skills");
  const claudeSkills = join(home, ".claude", "skills");
  if (!present(skills) && present(claudeSkills) && lstatSync(claudeSkills).isDirectory()) {
    mkdirs(dirname(skills));
    renameSync(claudeSkills, skills);
    undos.push(() => renameSync(skills, claudeSkills));
  }
  mkdirs(skills);
  link(".claude/skills", "../.agents/skills");
  const local = join(home, ".claude", "settings.local.json");
  const before = existsSync(local) ? readFileSync(local) : null;
  writeFileSync(local, `${JSON.stringify({ ...localSettings, autoMemoryDirectory: join(home, "memory") }, null, 2)}\n`);
  return () => {
    if (before) writeFileSync(local, before);
    else rmSync(local, { force: true });
    // Newest first, so links and files go before the folders they sit in.
    for (const undo of undos.reverse()) {
      try {
        undo();
      } catch {}
    }
  };
}

/**
 * A regular file's text if it is at most `maxBytes`, else null. O_NONBLOCK keeps a FIFO (or a file swapped
 * for one) from blocking the open, and fstat checks the file actually opened, so devices are rejected too.
 */
export function readRegular(file: string, maxBytes: number): string | null {
  let fd: number;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK);
  } catch {
    return null;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > maxBytes) return null;
    return readFileSync(fd, "utf8");
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}
