// Home-folder templates. They live here as strings, not in a templates/ folder: the daemon
// evaluates the server bundle from a string with no plugin path, and its esbuild has a text
// loader only for .svg.

export const CLAUDE_MD = `@SOUL.md
`;

export const soulMd = (name: string) => `# ${name}

${name} is a personal assistant bot. Replace this paragraph with a one-paragraph description of the bot.

## Persona

- Write who ${name} is, how it speaks, and what it looks after.
`;

// Edit rules also cover Write; AGENTS.md is a link to SOUL.md. Starting workers is pre-approved; answering their permissions is not.
export const SETTINGS_JSON = `${JSON.stringify(
  { permissions: { allow: ["mcp__paseo__create_agent", "mcp__paseo__list_profiles"], ask: ["Edit(/SOUL.md)", "Edit(/AGENTS.md)"] } },
  null,
  2,
)}
`;

export const GITIGNORE = `.claude/settings.local.json
.homebot/
`;
