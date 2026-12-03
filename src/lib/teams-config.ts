/**
 * Per-franchise styling — EDIT THIS FILE to set each team's color and art.
 *
 * Teams are keyed by ESPN franchise id (`espn_id`), which is STABLE across seasons
 * even when the team name changes year to year. New franchises (e.g. the 2 teams
 * being added in 2026) don't need an entry here — they automatically get a color
 * from PALETTE via `teamColor()`. Add an entry when you want to lock in a specific
 * color or drop in real art.
 */

export type TeamMeta = {
  color: string; // hex; the franchise's signature color
  art?: string; // path under /public to the team's art (placeholder used if absent)
  /** CSS object-position for the full-width team-page banner, which only has
   *  room for a horizontal band of a portrait piece. "50% 0%" = top, "50% 50%"
   *  = middle. Aim it at the face. Defaults to "50% 25%". */
  artFocus?: string;
};

// Real team art is PORTRAIT (~9:16) and lives in /public/team-art — kept apart
// from /public/art, which holds the homepage gallery's matchup pieces.
// Entries still pointing at /art/... are PLACEHOLDERS guessed by owner nickname;
// swap each for its real portrait piece as it arrives.
export const teamMeta: Record<number, TeamMeta> = {
  1: { color: "#f97316", art: "/team-art/magic-in-the-hampton.webp", artFocus: "50% 28%" }, // Festive7 — Magic in the Hampton — orange
  3: { color: "#7c4a21", art: "/team-art/tiennamon-square.webp", artFocus: "50% 18%" }, // jasonsexybod — TiennAmon Square — brown
  4: { color: "#dc2626", art: "/team-art/the-brumderdogs.webp", artFocus: "50% 28%" }, // drasktic — The Brumderdogs — red
  5: { color: "#9333ea", art: "/team-art/bjjs.webp", artFocus: "50% 40%" }, // ESPNfan2807758783 — BJJ's — purple
  6: { color: "#1e3a8a", art: "/team-art/they-hit-the-second-bower.webp", artFocus: "50% 12%" }, // espn62403996 — They Hit the Second Bower — dark blue
  7: { color: "#ffb7c5", art: "/team-art/sauce.webp", artFocus: "50% 20%" }, // sauc3 — Sauce — sakura pink
  10: { color: "#eab308", art: "/art/jason-vs-varca-kicker-bowl.jpg" }, // fflubb — gold
  11: { color: "#14b8a6", art: "/team-art/the-brown-terrorists.webp", artFocus: "50% 18%" }, // Westy318 — The Brown Terrorists — teal
  12: { color: "#228b22", art: "/team-art/maltbys-mans.webp", artFocus: "50% 12%" }, // DraymondGreen…  — Maltby's Mans — forest green
  13: { color: "#c0c0c0", art: "/team-art/ldpenix.webp", artFocus: "50% 12%" }, // ESPNfan7205…  — LDPenix — silver
};

// Fallback colors for franchises without an explicit entry (e.g. future teams).
const PALETTE = [
  "#14b8a6",
  "#f97316",
  "#6366f1",
  "#84cc16",
  "#e11d48",
  "#0ea5e9",
  "#d946ef",
  "#22c55e",
];

export function teamColor(espnId: number): string {
  return teamMeta[espnId]?.color ?? PALETTE[espnId % PALETTE.length];
}

export function teamArt(espnId: number): string | null {
  return teamMeta[espnId]?.art ?? null;
}

export function teamArtFocus(espnId: number): string {
  return teamMeta[espnId]?.artFocus ?? "50% 25%";
}
