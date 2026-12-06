// The seeded icon.svg, shared so the New bot preview and the file the server writes are identical.
// A 64x64 rounded gradient square with a white glyph stroked in #0F172A. The gradient id names the colour,
// so several inline icons in one web page never resolve `url(#…)` to another icon's gradient.

export const ICON_COLORS = [
  ["#60A5FA", "#A78BFA"],
  ["#34D399", "#22D3EE"],
  ["#FBBF24", "#F97316"],
  ["#F472B6", "#A78BFA"],
  ["#2DD4BF", "#3B82F6"],
  ["#A3E635", "#14B8A6"],
] as const;

const INK = "#0F172A";
const STROKE = `stroke="${INK}" stroke-width="3" stroke-linejoin="round" stroke-linecap="round"`;

const GLYPHS = {
  robot: `<g ${STROKE}><line x1="32" y1="18" x2="32" y2="11"/><circle cx="32" cy="9" r="3" fill="#FDE047"/>
<rect x="13" y="18" width="38" height="31" rx="9" fill="#fff"/>
<rect x="8" y="28" width="5" height="11" rx="2" fill="#fff"/><rect x="51" y="28" width="5" height="11" rx="2" fill="#fff"/>
</g><g fill="${INK}"><circle cx="24.5" cy="31" r="4"/><circle cx="39.5" cy="31" r="4"/><rect x="25" y="39.5" width="14" height="3.5" rx="1.75"/></g>`,
  cat: `<path ${STROKE} fill="#fff" d="M14 28 L16 11 L27 20 Q32 19 37 20 L48 11 L50 28 Q54 37 50 44 Q44 52 32 52 Q20 52 14 44 Q10 37 14 28 Z"/>
<g fill="${INK}"><circle cx="25" cy="33" r="3.5"/><circle cx="39" cy="33" r="3.5"/><path d="M29.5 39 h5 l-2.5 3 z"/></g>`,
  owl: `<path ${STROKE} fill="#fff" d="M14 22 L20 11 L26 18 Q32 16 38 18 L44 11 L50 22 V40 Q50 54 32 54 Q14 54 14 40 Z"/>
<g ${STROKE} fill="#fff"><circle cx="24" cy="30" r="7"/><circle cx="40" cy="30" r="7"/></g>
<g fill="${INK}"><circle cx="24" cy="30" r="3"/><circle cx="40" cy="30" r="3"/></g><path ${STROKE} fill="#FDE047" d="M27.5 38 h9 l-4.5 6.5 z"/>`,
  ghost: `<path ${STROKE} fill="#fff" d="M16 51 V30 Q16 13 32 13 Q48 13 48 30 V51 L42.7 46 L37.3 51 L32 46 L26.7 51 L21.3 46 Z"/>
<g fill="${INK}"><ellipse cx="26" cy="29" rx="3" ry="4"/><ellipse cx="38" cy="29" rx="3" ry="4"/><ellipse cx="32" cy="38" rx="2.5" ry="3"/></g>`,
};

export type IconGlyph = keyof typeof GLYPHS;
export const ICON_GLYPHS = Object.keys(GLYPHS) as [IconGlyph, ...IconGlyph[]];

/** The default colour: picked from the bot id, so bots differ. */
export function colorFor(id: string) {
  let h = 0;
  for (const ch of id) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return h % ICON_COLORS.length;
}

export function botIconSvg(glyph: IconGlyph, color: number) {
  const [a, b] = ICON_COLORS[color] ?? ICON_COLORS[0];
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><defs><linearGradient id="homebot-g${color}" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${a}"/><stop offset="1" stop-color="${b}"/></linearGradient></defs><rect width="64" height="64" rx="14" fill="url(#homebot-g${color})"/>
${GLYPHS[glyph]}</svg>
`;
}
