import "server-only";
import { unstable_cache } from "next/cache";
import { supabase } from "@/lib/supabase";
import { supabaseAdmin } from "@/lib/supabase-admin";
import {
  getMatchups,
  getSeasons,
  getTeams,
  isPlayed,
  firstUnfinishedWeek,
  type Matchup,
  type Season,
  type Team,
} from "@/lib/queries";
import { gameCounts } from "@/lib/league-config";

/** Pick'ems launched in 2026; earlier seasons have no picks to show. */
export const PICKEMS_FIRST_YEAR = 2026;

/** Cache tag for pick reads. Picks change only when someone submits, so the
 *  submit action drops this tag (updateTag) and the next render reads the new
 *  rows — a fresh submission is never hidden behind the cache. Deliberately
 *  separate from the daily-sync "db" tag. */
export const PICKEMS_TAG = "pickems";

export type PickRow = {
  week: number;
  pickerEspnId: number;
  matchupId: number;
  pickedEspnId: number;
  updatedAt: string;
};

/** Every pick made in a season. At most teams × games × weeks rows (~850), but
 *  paged anyway so PostgREST's 1000-row cap can't silently drop any. Errors
 *  throw rather than return [] so an outage never gets cached as "no picks". */
export const getPickRows = unstable_cache(
  async function getPickRows(year: number): Promise<PickRow[]> {
    const out: PickRow[] = [];
    const PAGE = 1000;
    for (let from = 0; ; from += PAGE) {
      const { data, error } = await supabase
        .from("pickems")
        .select("week, picker_espn_id, matchup_id, picked_espn_id, updated_at")
        .eq("year", year)
        .order("id", { ascending: true })
        .range(from, from + PAGE - 1);
      if (error) throw new Error(`pickems read failed: ${error.message}`);
      const rows = (data ?? []) as {
        week: number;
        picker_espn_id: number;
        matchup_id: number;
        picked_espn_id: number;
        updated_at: string;
      }[];
      for (const r of rows) {
        out.push({
          week: r.week,
          pickerEspnId: r.picker_espn_id,
          matchupId: r.matchup_id,
          pickedEspnId: r.picked_espn_id,
          updatedAt: r.updated_at,
        });
      }
      if (rows.length < PAGE) break;
    }
    return out;
  },
  ["getPickRows"],
  { revalidate: 3600, tags: [PICKEMS_TAG] },
);

/** Insert or replace one team's picks for a week (editable until the lock).
 *  Service role: the anon key can only read. */
export async function savePicks(
  year: number,
  week: number,
  pickerEspnId: number,
  picks: { matchupId: number; pickedEspnId: number }[],
): Promise<void> {
  const now = new Date().toISOString();
  const { error } = await supabaseAdmin()
    .from("pickems")
    .upsert(
      picks.map((p) => ({
        year,
        week,
        picker_espn_id: pickerEspnId,
        matchup_id: p.matchupId,
        picked_espn_id: p.pickedEspnId,
        updated_at: now,
      })),
      { onConflict: "year,week,picker_espn_id,matchup_id" },
    );
  if (error) throw new Error(error.message);
}

/** The season Pick'ems runs for: the active one, else the newest. */
export async function getPickemSeason(): Promise<Season | null> {
  const seasons = await getSeasons(); // newest first
  return seasons.find((s) => s.is_active) ?? seasons[0] ?? null;
}

// ---------------------------------------------------------------------------
// Grading
// ---------------------------------------------------------------------------

export type PickResult = "correct" | "incorrect" | "push" | "pending";

/** Whether a game is in Pick'ems at all. In the playoffs only the games that
 *  matter count (league-config COUNTED_PLAYOFF_GAMES); the rest are neither
 *  offered nor graded, and picks already made on them are ignored. */
export function isPickable(m: Matchup): boolean {
  return gameCounts(m.year, m.week, m.playoff_tier);
}

/** The winning franchise of a matchup that counts (see isPlayed), "tie" for a
 *  dead heat, or null while it's unplayed or its week is still live. */
export function matchupWinner(
  m: Matchup,
  espnByTeamId: Map<number, number>,
): number | "tie" | null {
  if (!isPlayed(m)) return null;
  const hs = m.home_score ?? 0;
  const as = m.away_score ?? 0;
  if (hs === as) return "tie";
  return espnByTeamId.get(hs > as ? m.home_team_id : m.away_team_id) ?? null;
}

export function gradePick(
  pickedEspnId: number,
  winner: number | "tie" | null,
): PickResult {
  if (winner == null) return "pending";
  if (winner === "tie") return "push";
  return winner === pickedEspnId ? "correct" : "incorrect";
}

export type WeekRecord = { correct: number; incorrect: number };

export type PickemStanding = {
  /** null until any of the team's picks have been graded (no placement yet). */
  rank: number | null;
  team: Team;
  correct: number;
  incorrect: number;
  /** Graded record per finished week (only weeks the team picked in). */
  byWeek: Map<number, WeekRecord>;
};

export type PickemSeasonData = {
  year: number;
  teams: Team[];
  /** Pickable games only (see isPickable). */
  matchups: Matchup[];
  /** Picks on pickable games only. */
  picks: PickRow[];
  /** Finished weeks with at least one graded pick, ascending. */
  gradedWeeks: number[];
  /** Best correct count per graded week (for highlighting the week's winner). */
  bestByWeek: Map<number, number>;
  standings: PickemStanding[];
  espnByTeamId: Map<number, number>;
  /** First week still being played (Infinity once the season is over). */
  liveFrom: number;
};

/** Every team's graded record for a season. Only weeks that have finished
 *  count — a live week's leader hasn't won yet (see isPlayed). */
export async function getPickemSeasonData(
  year: number,
): Promise<PickemSeasonData> {
  const [teams, allMatchups, allPicks, seasons] = await Promise.all([
    getTeams(year),
    getMatchups(year),
    getPickRows(year),
    getSeasons(),
  ]);
  const matchups = allMatchups.filter(isPickable);
  const espnByTeamId = new Map(teams.map((t) => [t.id, t.espn_id]));
  const matchupById = new Map(matchups.map((m) => [m.id, m]));
  const picks = allPicks.filter((p) => matchupById.has(p.matchupId));
  const liveFrom = firstUnfinishedWeek(seasons.find((s) => s.year === year));

  const records = new Map<number, Map<number, WeekRecord>>();
  for (const p of picks) {
    const m = matchupById.get(p.matchupId);
    if (!m) continue;
    const result = gradePick(p.pickedEspnId, matchupWinner(m, espnByTeamId));
    if (result !== "correct" && result !== "incorrect") continue;
    let weeks = records.get(p.pickerEspnId);
    if (!weeks) records.set(p.pickerEspnId, (weeks = new Map()));
    const wr = weeks.get(p.week) ?? { correct: 0, incorrect: 0 };
    wr[result]++;
    weeks.set(p.week, wr);
  }

  const gradedWeekSet = new Set<number>();
  const bestByWeek = new Map<number, number>();
  for (const weeks of records.values()) {
    for (const [w, r] of weeks) {
      gradedWeekSet.add(w);
      bestByWeek.set(w, Math.max(bestByWeek.get(w) ?? 0, r.correct));
    }
  }

  const rows = teams.map((team) => {
    const byWeek = records.get(team.espn_id) ?? new Map<number, WeekRecord>();
    let correct = 0;
    let incorrect = 0;
    for (const r of byWeek.values()) {
      correct += r.correct;
      incorrect += r.incorrect;
    }
    return { team, correct, incorrect, byWeek };
  });
  rows.sort(
    (a, b) =>
      b.correct - a.correct ||
      a.incorrect - b.incorrect ||
      a.team.name.localeCompare(b.team.name),
  );

  // Competition ranking ("1, 1, 3"); teams with nothing graded get no rank.
  const standings: PickemStanding[] = [];
  rows.forEach((r, i) => {
    const graded = r.correct + r.incorrect > 0;
    const prev = standings[i - 1];
    const tiedWithPrev =
      prev &&
      prev.rank != null &&
      prev.correct === r.correct &&
      prev.incorrect === r.incorrect;
    standings.push({
      ...r,
      rank: !graded ? null : tiedWithPrev ? prev.rank : i + 1,
    });
  });

  return {
    year,
    teams,
    matchups,
    picks,
    gradedWeeks: [...gradedWeekSet].sort((a, b) => a - b),
    bestByWeek,
    standings,
    espnByTeamId,
    liveFrom,
  };
}
