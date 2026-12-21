import { unstable_cache } from "next/cache";
import { supabase } from "@/lib/supabase";
import {
  isPlayoffWeek,
  playoffStartWeek,
  isChampion,
  championshipsFor,
  finalPlacement,
  preseasonPowerRankings,
  divisionsFor,
} from "@/lib/league-config";
import { teamColor } from "@/lib/teams-config";
import { volatility } from "@/lib/volatility";
import { firstWeekAfter, nextKickoffWeek } from "@/lib/ranking-week";

// The database only changes once a day (GitHub Actions sync runs daily), so read
// results are cached and reused across requests — this is what makes navigation
// feel instant instead of re-querying Supabase (a cold render costs seconds).
// A short TTL made caches expire constantly on this low-traffic site, so most
// visits hit a cold render; an hour is still far fresher than the daily data.
// `cached()` wraps a query function; the cache key is the args plus the label.
//
// Careful: a cached function called from INSIDE another cached function skips
// the cache and always re-queries Supabase (Next.js bypasses nested
// unstable_cache reads — see unstable-cache.js, isNestedUnstableCache). That's
// fine for small lookups like getTeams/getMatchups, but never call a heavy one
// (e.g. getPlayerComparison) from another cached function: getPlayerDetail did,
// and every player modal a crawler opened re-downloaded a whole position's
// season, which blew through the Supabase free-plan egress quota.
const READ_TTL_SECONDS = 3600;
function cached<A extends unknown[], R>(
  fn: (...args: A) => Promise<R>,
  label: string,
): (...args: A) => Promise<R> {
  return unstable_cache(fn, [label], {
    revalidate: READ_TTL_SECONDS,
    tags: ["db"],
  });
}

export type Season = {
  year: number;
  current_week: number;
  is_active: boolean;
};

export type Team = {
  id: number;
  espn_id: number;
  year: number;
  name: string;
  owner: string;
};

export type Matchup = {
  id: number;
  year: number;
  week: number;
  home_team_id: number;
  away_team_id: number;
  home_score: number | null;
  away_score: number | null;
  /** False while the week is still being played. Scores tick up live from
   *  Thursday night on, so a leading team is not a winning team yet — see
   *  getMatchups for how the live week is identified. */
  final: boolean;
  /** ESPN's bracket (see PlayoffTier in league-config): "NONE" in the regular
   *  season, null if not synced yet. Only getMatchups fills it. */
  playoff_tier?: string | null;
};

export type Standing = {
  rank: number;
  team: Team;
  wins: number;
  losses: number;
  ties: number;
  pointsFor: number;
  pointsAgainst: number;
};

/** A matchup that counts toward records, standings and season stats: its week
 *  has finished AND it has scores. Everything that aggregates results should go
 *  through this rather than testing the scores directly — mid-week the live
 *  week has real-looking scores that are only partial. */
export function isPlayed(m: Matchup): boolean {
  if (!m.final) return false;
  const hs = m.home_score ?? 0;
  const as = m.away_score ?? 0;
  return !(hs === 0 && as === 0);
}

/** The first week whose games aren't all in yet, for one season.
 *  `current_week` is ESPN's scoringPeriodId — the week being scored right now —
 *  so in the live season that week and everything after it are unfinished. A
 *  season that is over is final all the way through.
 *
 *  This means a week starts counting when the daily sync sees ESPN roll over to
 *  the next scoring period (Tuesday), not the instant the last game ends. */
export function firstUnfinishedWeek(season: Season | undefined): number {
  if (!season || !season.is_active) return Number.POSITIVE_INFINITY;
  return season.current_week;
}

export const getSeasons = cached(async function getSeasons(): Promise<Season[]> {
  const { data } = await supabase
    .from("seasons")
    .select("year, current_week, is_active")
    .order("year", { ascending: false });
  return (data as Season[]) ?? [];
}, "getSeasons");

export const getTeams = cached(async function getTeams(
  year: number,
): Promise<Team[]> {
  const { data } = await supabase
    .from("teams")
    .select("id, espn_id, year, name, owner")
    .eq("year", year);
  return (data as Team[]) ?? [];
}, "getTeams");

export type FantasyTeamRef = { name: string; espnId: number };

/** Which fantasy team has each player, by player name, straight from ESPN's
 *  rosters (the `rosters` table): the current roster for the active season, the
 *  final roster for a past one. A player who isn't in the map is a free agent.
 *
 *  This is the one place to answer "what team is he on". Don't work it out from
 *  weekly lineups: "whoever rostered him most" keeps showing dropped and traded
 *  players on their old team, and a week's lineups leave out teams with no game
 *  (playoff byes, eliminated teams). */
export const getRosterTeams = cached(getRosterTeamsImpl, "getRosterTeams");
async function getRosterTeamsImpl(
  year: number,
): Promise<Record<string, FantasyTeamRef>> {
  const [teams, { data }] = await Promise.all([
    getTeams(year),
    supabase.from("rosters").select("player_name, espn_id").eq("year", year),
  ]);
  const nameByEspn = new Map(teams.map((t) => [t.espn_id, t.name.trim()]));
  const out: Record<string, FantasyTeamRef> = {};
  for (const r of (data ?? []) as { player_name: string; espn_id: number }[]) {
    out[r.player_name] = {
      name: nameByEspn.get(r.espn_id) ?? `Team ${r.espn_id}`,
      espnId: r.espn_id,
    };
  }
  return out;
}

/** One player's fantasy team (see getRosterTeams), or null for a free agent. */
async function getRosterTeamOf(
  name: string,
  year: number,
): Promise<FantasyTeamRef | null> {
  const [teams, { data }] = await Promise.all([
    getTeams(year),
    supabase
      .from("rosters")
      .select("espn_id")
      .eq("year", year)
      .eq("player_name", name)
      .limit(1),
  ]);
  const espnId = (data as { espn_id: number }[] | null)?.[0]?.espn_id;
  if (espnId == null) return null;
  const t = teams.find((x) => x.espn_id === espnId);
  return { name: t ? t.name.trim() : `Team ${espnId}`, espnId };
}

export const getMatchups = cached(async function getMatchups(
  year: number,
): Promise<Matchup[]> {
  const [seasons, res] = await Promise.all([
    getSeasons(),
    supabase
      .from("matchups")
      .select(
        "id, year, week, home_team_id, away_team_id, home_score, away_score, playoff_tier",
      )
      .eq("year", year)
      .order("week", { ascending: true }),
  ]);
  const liveFrom = firstUnfinishedWeek(seasons.find((s) => s.year === year));
  const rows = (res.data as Omit<Matchup, "final">[] | null) ?? [];
  return rows.map((m) => ({ ...m, final: m.week < liveFrom }));
}, "getMatchups");

export type MatchupProjection = {
  id: number;
  home_projected: number | null;
  away_projected: number | null;
};

/** One week's team projections. For the week being played these are ESPN's
 *  live projections, which swap in real points as games finish, so they
 *  converge on the final score. */
export const getMatchupProjections = cached(async function getMatchupProjections(
  year: number,
  week: number,
): Promise<MatchupProjection[]> {
  const { data } = await supabase
    .from("matchups")
    .select("id, home_projected, away_projected")
    .eq("year", year)
    .eq("week", week);
  return (data as MatchupProjection[]) ?? [];
}, "getMatchupProjections");

/** Each NFL team's bye week for a season. */
export const getProTeamByes = cached(async function getProTeamByes(
  year: number,
): Promise<{ proTeam: string; byeWeek: number }[]> {
  const { data } = await supabase
    .from("pro_team_byes")
    .select("pro_team, bye_week")
    .eq("year", year);
  return ((data ?? []) as { pro_team: string; bye_week: number }[]).map((b) => ({
    proTeam: b.pro_team,
    byeWeek: b.bye_week,
  }));
}, "getProTeamByes");

export function buildStandings(teams: Team[], matchups: Matchup[]): Standing[] {
  const acc = new Map<
    number,
    Omit<Standing, "rank"> & { team: Team }
  >();
  for (const team of teams) {
    acc.set(team.id, {
      team,
      wins: 0,
      losses: 0,
      ties: 0,
      pointsFor: 0,
      pointsAgainst: 0,
    });
  }

  for (const m of matchups) {
    if (!isPlayed(m)) continue;
    if (isPlayoffWeek(m.year, m.week)) continue; // regular-season records only
    const home = acc.get(m.home_team_id);
    const away = acc.get(m.away_team_id);
    if (!home || !away) continue;
    const hs = m.home_score ?? 0;
    const as = m.away_score ?? 0;
    home.pointsFor += hs;
    home.pointsAgainst += as;
    away.pointsFor += as;
    away.pointsAgainst += hs;
    if (hs > as) {
      home.wins++;
      away.losses++;
    } else if (as > hs) {
      away.wins++;
      home.losses++;
    } else {
      home.ties++;
      away.ties++;
    }
  }

  return [...acc.values()]
    .sort(
      (a, b) =>
        b.wins - a.wins ||
        a.losses - b.losses ||
        b.pointsFor - a.pointsFor,
    )
    .map((s, i) => ({ ...s, rank: i + 1 }));
}

/** Games that actually counted toward a record. Before the first week of a
 *  season finishes this is 0 for everyone, which means the standings order is
 *  arbitrary — callers must not present it as a placement. */
export function gamesPlayed(s: {
  wins: number;
  losses: number;
  ties: number;
}): number {
  return s.wins + s.losses + s.ties;
}

export function winPct(s: Standing): number {
  const games = s.wins + s.losses + s.ties;
  if (games === 0) return 0;
  return (s.wins + s.ties * 0.5) / games;
}

/** Aggregate regular-season standings across every season, by franchise (espn_id). */
export const getAllTimeStandings = cached(
  getAllTimeStandingsImpl,
  "getAllTimeStandings",
);
async function getAllTimeStandingsImpl(): Promise<Standing[]> {
  const seasons = await getSeasons();
  if (seasons.length === 0) return [];

  const perYear = await Promise.all(
    seasons.map(async (s) => {
      const [teams, matchups] = await Promise.all([
        getTeams(s.year),
        getMatchups(s.year),
      ]);
      return { year: s.year, standings: buildStandings(teams, matchups) };
    }),
  );

  const latestYear = Math.max(...seasons.map((s) => s.year));
  const agg = new Map<
    number,
    {
      team: Team;
      wins: number;
      losses: number;
      ties: number;
      pointsFor: number;
      pointsAgainst: number;
    }
  >();

  for (const { year, standings } of perYear) {
    for (const st of standings) {
      const espnId = st.team.espn_id;
      let row = agg.get(espnId);
      if (!row) {
        row = {
          team: st.team,
          wins: 0,
          losses: 0,
          ties: 0,
          pointsFor: 0,
          pointsAgainst: 0,
        };
        agg.set(espnId, row);
      }
      row.wins += st.wins;
      row.losses += st.losses;
      row.ties += st.ties;
      row.pointsFor += st.pointsFor;
      row.pointsAgainst += st.pointsAgainst;
      if (year === latestYear) row.team = st.team; // use most recent name/owner
    }
  }

  return [...agg.values()]
    .sort(
      (a, b) =>
        b.wins - a.wins || a.losses - b.losses || b.pointsFor - a.pointsFor,
    )
    .map((r, i) => ({
      rank: i + 1,
      team: { ...r.team, id: r.team.espn_id }, // stable key for the table
      wins: r.wins,
      losses: r.losses,
      ties: r.ties,
      pointsFor: r.pointsFor,
      pointsAgainst: r.pointsAgainst,
    }));
}

export type FraudRow = {
  team: Team;
  record: string;
  wins: number;
  losses: number;
  ties: number;
  winPct: number; // 0-100
  pointsFor: number;
  pointsAgainst: number;
  pfPercentile: number;
  paPercentile: number;
  fraudScore: number;
  /** All-time only: how many seasons were averaged into fraudScore. */
  seasons?: number;
};

export type GameRow = {
  team: Team;
  year: number;
  score: number;
  week: number;
  opponent: Team | null;
  opponentScore: number;
  won: boolean;
  matchupId: number;
};

export type MismanageRow = {
  team: Team;
  record: string;
  pctOptimal: number; // 0-100
  maxPoints: number;
  actualPoints: number;
  pointsLeft: number;
  avgPerWeek: number;
  weeks: number;
};

export type YearStats = {
  fraud: FraudRow[];
  club200: GameRow[];
  subClub: GameRow[];
  mismanage: MismanageRow[];
};

type OptPlayer = { points: number; eligible: string[]; slot: string; isBench: boolean };

/** Best possible starting points given the slots the team actually started. */
function optimalPoints(players: OptPlayer[]): number {
  const width = (s: string) => s.split("/").length;
  const slots = players
    .filter((p) => !p.isBench)
    .map((p) => ({ slot: p.slot, w: width(p.slot), filled: false }));
  const cands = [...players].sort((a, b) => b.points - a.points);
  let total = 0;
  for (const p of cands) {
    let best: (typeof slots)[number] | null = null;
    for (const s of slots) {
      if (s.filled) continue;
      if (p.eligible.includes(s.slot) && (!best || s.w < best.w)) best = s;
    }
    if (best) {
      best.filled = true;
      total += p.points;
    }
  }
  return total;
}

/** Season-level stat leaderboards for one year. */
export const getYearStats = cached(getYearStatsImpl, "getYearStats");
async function getYearStatsImpl(year: number): Promise<YearStats> {
  const [teams, matchups] = await Promise.all([
    getTeams(year),
    getMatchups(year),
  ]);
  const teamById = new Map<number, Team>(teams.map((t) => [t.id, t]));
  const standings = buildStandings(teams, matchups); // regular season

  // --- Fraud Watch (matches the original formula) ---
  const pfs = standings.map((s) => s.pointsFor);
  const pas = standings.map((s) => s.pointsAgainst);
  const minPF = Math.min(...pfs);
  const maxPF = Math.max(...pfs);
  const minPA = Math.min(...pas);
  const maxPA = Math.max(...pas);
  const pct = (v: number, lo: number, hi: number) =>
    hi > lo ? ((v - lo) / (hi - lo)) * 100 : 50;

  const fraud: FraudRow[] = standings
    .map((s) => {
      const games = s.wins + s.losses + s.ties;
      const winPct = games ? (s.wins / games) * 100 : 0;
      const pfPercentile = pct(s.pointsFor, minPF, maxPF);
      const paPercentile = pct(s.pointsAgainst, minPA, maxPA);
      return {
        team: s.team,
        record: `${s.wins}-${s.losses}${s.ties ? `-${s.ties}` : ""}`,
        wins: s.wins,
        losses: s.losses,
        ties: s.ties,
        winPct,
        pointsFor: s.pointsFor,
        pointsAgainst: s.pointsAgainst,
        pfPercentile,
        paPercentile,
        fraudScore: winPct - pfPercentile * 0.75 - paPercentile * 0.5,
      };
    })
    .sort((a, b) => b.fraudScore - a.fraudScore);

  // --- 200 Club / Sub-100 Club (single-game team scores, all weeks) ---
  const games: GameRow[] = [];
  for (const m of matchups) {
    if (!isPlayed(m)) continue;
    const hs = m.home_score ?? 0;
    const as = m.away_score ?? 0;
    const home = teamById.get(m.home_team_id) ?? null;
    const away = teamById.get(m.away_team_id) ?? null;
    games.push({
      team: home!,
      year,
      score: hs,
      week: m.week,
      opponent: away,
      opponentScore: as,
      won: hs > as,
      matchupId: m.id,
    });
    games.push({
      team: away!,
      year,
      score: as,
      week: m.week,
      opponent: home,
      opponentScore: hs,
      won: as > hs,
      matchupId: m.id,
    });
  }
  const club200 = games
    .filter((g) => g.team && g.score >= 200)
    .sort((a, b) => b.score - a.score);
  const subClub = games
    .filter((g) => g.team && g.score > 0 && g.score < 100)
    .sort((a, b) => a.score - b.score);

  // --- Mismanagement (% of optimal points) ---
  // All played weeks, including playoffs (mismanagement spans the whole season).
  const playedIds = matchups.filter(isPlayed).map((m) => m.id);
  const matchupSide = new Map<number, { home: number; away: number }>();
  for (const m of matchups) {
    matchupSide.set(m.id, { home: m.home_team_id, away: m.away_team_id });
  }

  const recordByTeam = new Map<number, string>(
    standings.map((s) => [
      s.team.id,
      `${s.wins}-${s.losses}${s.ties ? `-${s.ties}` : ""}`,
    ]),
  );

  // teamId -> { week -> OptPlayer[] }
  const teamWeeks = new Map<number, Map<number, OptPlayer[]>>();
  const weekByMatchup = new Map<number, number>(
    matchups.map((m) => [m.id, m.week]),
  );

  if (playedIds.length > 0) {
    type SlotQueryRow = {
      matchup_id: number;
      team_side: "home" | "away";
      points: number | null;
      slot: string;
      is_bench: boolean | null;
      eligible_slots: string[] | null;
    };
    // Fetch in matchup-id chunks to stay under the 1000-row response cap.
    const rows: SlotQueryRow[] = [];
    const CHUNK = 20;
    const chunks: number[][] = [];
    for (let i = 0; i < playedIds.length; i += CHUNK)
      chunks.push(playedIds.slice(i, i + CHUNK));
    const results = await Promise.all(
      chunks.map((chunk) =>
        supabase
          .from("player_slots")
          .select("matchup_id, team_side, points, slot, is_bench, eligible_slots")
          .in("matchup_id", chunk),
      ),
    );
    for (const { data } of results) if (data) rows.push(...(data as SlotQueryRow[]));

    for (const r of rows) {
      const sides = matchupSide.get(r.matchup_id);
      if (!sides) continue;
      const teamId = r.team_side === "home" ? sides.home : sides.away;
      const week = weekByMatchup.get(r.matchup_id) ?? 0;
      let wm = teamWeeks.get(teamId);
      if (!wm) {
        wm = new Map();
        teamWeeks.set(teamId, wm);
      }
      const arr = wm.get(week) ?? [];
      arr.push({
        points: Number(r.points ?? 0),
        eligible: Array.isArray(r.eligible_slots) ? r.eligible_slots : [],
        slot: r.slot,
        isBench: !!r.is_bench,
      });
      wm.set(week, arr);
    }
  }

  const mismanage: MismanageRow[] = [];
  for (const [teamId, weeks] of teamWeeks) {
    const team = teamById.get(teamId);
    if (!team) continue;
    let actual = 0;
    let optimal = 0;
    for (const players of weeks.values()) {
      actual += players
        .filter((p) => !p.isBench)
        .reduce((a, p) => a + p.points, 0);
      optimal += optimalPoints(players);
    }
    const pointsLeft = optimal - actual;
    mismanage.push({
      team,
      record: recordByTeam.get(teamId) ?? "",
      pctOptimal: optimal > 0 ? (actual / optimal) * 100 : 100,
      maxPoints: optimal,
      actualPoints: actual,
      pointsLeft,
      avgPerWeek: weeks.size ? pointsLeft / weeks.size : 0,
      weeks: weeks.size,
    });
  }
  mismanage.sort((a, b) => a.pctOptimal - b.pctOptimal); // worst first

  return { fraud, club200, subClub, mismanage };
}

/** All-time aggregation of the year-stat leaderboards across every season. */
export const getAllTimeStats = cached(getAllTimeStatsImpl, "getAllTimeStats-v2");
async function getAllTimeStatsImpl(): Promise<YearStats> {
  const seasons = await getSeasons(); // newest first
  const per = await Promise.all(seasons.map((s) => getYearStats(s.year)));

  // Clubs: just combine every season's single-game feats.
  const club200 = per
    .flatMap((p) => p.club200)
    .sort((a, b) => b.score - a.score);
  const subClub = per
    .flatMap((p) => p.subClub)
    .sort((a, b) => a.score - b.score);

  // Fraud: each franchise's score is the average of its per-season scores.
  // Recomputing percentiles from career PF/PA totals instead would rank a
  // franchise with fewer seasons at the bottom of PF and PA just for having
  // played fewer games — which reads as a huge fraud. Record/PF/PA shown are
  // still career totals. Seasons with no finished games (e.g. week 1 of a new
  // year, where every team is 0-0) don't count toward the average.
  type FAgg = {
    team: Team;
    wins: number;
    losses: number;
    ties: number;
    pf: number;
    pa: number;
    seasons: number;
    scoreSum: number;
    pfPctSum: number;
    paPctSum: number;
  };
  const fMap = new Map<number, FAgg>();
  for (const p of per) {
    for (const f of p.fraud) {
      if (f.wins + f.losses + f.ties === 0) continue;
      const id = f.team.espn_id;
      let a = fMap.get(id);
      if (!a) {
        a = {
          team: f.team,
          wins: 0,
          losses: 0,
          ties: 0,
          pf: 0,
          pa: 0,
          seasons: 0,
          scoreSum: 0,
          pfPctSum: 0,
          paPctSum: 0,
        };
        fMap.set(id, a); // first seen = latest season (per is newest first)
      }
      a.wins += f.wins;
      a.losses += f.losses;
      a.ties += f.ties;
      a.pf += f.pointsFor;
      a.pa += f.pointsAgainst;
      a.seasons += 1;
      a.scoreSum += f.fraudScore;
      a.pfPctSum += f.pfPercentile;
      a.paPctSum += f.paPercentile;
    }
  }
  const fAggs = [...fMap.values()];
  const fraud: FraudRow[] = fAggs
    .map((a) => {
      const games = a.wins + a.losses + a.ties;
      return {
        team: a.team,
        record: `${a.wins}-${a.losses}${a.ties ? `-${a.ties}` : ""}`,
        wins: a.wins,
        losses: a.losses,
        ties: a.ties,
        winPct: games ? (a.wins / games) * 100 : 0,
        pointsFor: a.pf,
        pointsAgainst: a.pa,
        pfPercentile: a.pfPctSum / a.seasons,
        paPercentile: a.paPctSum / a.seasons,
        fraudScore: a.scoreSum / a.seasons,
        seasons: a.seasons,
      };
    })
    .sort((a, b) => b.fraudScore - a.fraudScore);

  // Mismanagement: aggregate optimal/actual/weeks by franchise.
  type MAgg = {
    team: Team;
    actual: number;
    max: number;
    weeks: number;
    record: string;
  };
  const mMap = new Map<number, MAgg>();
  for (const p of per) {
    for (const m of p.mismanage) {
      const id = m.team.espn_id;
      let a = mMap.get(id);
      if (!a) {
        a = { team: m.team, actual: 0, max: 0, weeks: 0, record: "" };
        mMap.set(id, a);
      }
      a.actual += m.actualPoints;
      a.max += m.maxPoints;
      a.weeks += m.weeks;
    }
  }
  const recordByEspn = new Map(
    fAggs.map((a) => [
      a.team.espn_id,
      `${a.wins}-${a.losses}${a.ties ? `-${a.ties}` : ""}`,
    ]),
  );
  const mismanage: MismanageRow[] = [...mMap.values()]
    .map((a) => {
      const pointsLeft = a.max - a.actual;
      return {
        team: a.team,
        record: recordByEspn.get(a.team.espn_id) ?? "",
        pctOptimal: a.max > 0 ? (a.actual / a.max) * 100 : 100,
        maxPoints: a.max,
        actualPoints: a.actual,
        pointsLeft,
        avgPerWeek: a.weeks ? pointsLeft / a.weeks : 0,
        weeks: a.weeks,
      };
    })
    .sort((a, b) => a.pctOptimal - b.pctOptimal);

  return { fraud, club200, subClub, mismanage };
}

export type PerfPoint = {
  week: number;
  score: number;
  opponentName: string | null;
  opponentScore: number;
  won: boolean;
  isPlayoff: boolean;
};

export type PerfSeries = {
  team: Team;
  color: string;
  points: PerfPoint[]; // week-ordered, only weeks this team played
};

export type YearPerformance = {
  year: number;
  weeks: number[]; // sorted unique played weeks
  playoffStartWeek: number;
  series: PerfSeries[];
};

/** Every team's weekly score across a full season (regular season + playoffs). */
export const getYearPerformance = cached(
  getYearPerformanceImpl,
  "getYearPerformance",
);
async function getYearPerformanceImpl(
  year: number,
): Promise<YearPerformance> {
  const [teams, matchups] = await Promise.all([
    getTeams(year),
    getMatchups(year),
  ]);
  const teamById = new Map<number, Team>(teams.map((t) => [t.id, t]));

  const byTeam = new Map<number, PerfPoint[]>();
  const weeks = new Set<number>();
  const push = (
    tid: number,
    week: number,
    score: number,
    opp: Team | null,
    oppScore: number,
  ) => {
    const arr = byTeam.get(tid) ?? [];
    arr.push({
      week,
      score,
      opponentName: opp ? opp.name.trim() : null,
      opponentScore: oppScore,
      won: score > oppScore,
      isPlayoff: isPlayoffWeek(year, week),
    });
    byTeam.set(tid, arr);
  };

  for (const m of matchups) {
    if (!isPlayed(m)) continue;
    const hs = m.home_score ?? 0;
    const as = m.away_score ?? 0;
    const home = teamById.get(m.home_team_id) ?? null;
    const away = teamById.get(m.away_team_id) ?? null;
    push(m.home_team_id, m.week, hs, away, as);
    push(m.away_team_id, m.week, as, home, hs);
    weeks.add(m.week);
  }

  const series: PerfSeries[] = [...byTeam.entries()]
    .map(([tid, points]) => {
      const team = teamById.get(tid)!;
      return {
        team,
        color: teamColor(team.espn_id),
        points: points.sort((a, b) => a.week - b.week),
      };
    })
    .filter((s) => s.team)
    .sort((a, b) => a.team.name.trim().localeCompare(b.team.name.trim()));

  return {
    year,
    weeks: [...weeks].sort((a, b) => a - b),
    playoffStartWeek: playoffStartWeek(year),
    series,
  };
}

export type ProjDiffWeek = {
  year: number;
  week: number;
  matchupId: number;
  actual: number;
  projected: number;
  diff: number; // actual - projected
  isPlayoff: boolean;
};

export type ProjDiffRow = {
  team: Team;
  games: number;
  actual: number;
  projected: number;
  diff: number;
  avgDiff: number;
  beat: number; // weeks scoring above projection
  best: ProjDiffWeek | null;
  worst: ProjDiffWeek | null;
  weeks: ProjDiffWeek[]; // week-ordered; empty for all-time
};

export type ProjectedDiff = {
  weeks: number[]; // sorted unique finished weeks; empty for all-time
  playoffStartWeek: number | null;
  rows: ProjDiffRow[]; // biggest over-performers first
};

function summarizeProjDiff(team: Team, weeks: ProjDiffWeek[]): ProjDiffRow {
  const actual = weeks.reduce((a, w) => a + w.actual, 0);
  const projected = weeks.reduce((a, w) => a + w.projected, 0);
  const diff = actual - projected;
  const byDiff = [...weeks].sort((a, b) => b.diff - a.diff);
  return {
    team,
    games: weeks.length,
    actual,
    projected,
    diff,
    avgDiff: weeks.length ? diff / weeks.length : 0,
    beat: weeks.filter((w) => w.diff > 0).length,
    best: byDiff[0] ?? null,
    worst: byDiff[byDiff.length - 1] ?? null,
    weeks,
  };
}

/** Each team's actual score vs. its projection, week by week.
 *
 *  Only FINISHED weeks count, and that matters more here than anywhere else:
 *  for the week being played, ESPN's team projection is `totalProjectedPointsLive`,
 *  which swaps in real points as games end and converges on the final score. For
 *  finished weeks the sync stores the sum of the starters' pre-game projections
 *  instead (verified equal in the DB), which is the number we want. */
export const getProjectedDiff = cached(getProjectedDiffImpl, "getProjectedDiff");
async function getProjectedDiffImpl(year: number): Promise<ProjectedDiff> {
  const [seasons, teams, res] = await Promise.all([
    getSeasons(),
    getTeams(year),
    supabase
      .from("matchups")
      .select(
        "id, year, week, home_team_id, away_team_id, home_score, away_score, home_projected, away_projected",
      )
      .eq("year", year)
      .order("week", { ascending: true }),
  ]);
  const liveFrom = firstUnfinishedWeek(seasons.find((s) => s.year === year));
  type MRow = Omit<Matchup, "final"> & {
    home_projected: number | null;
    away_projected: number | null;
  };
  const rows = ((res.data ?? []) as MRow[]).map((m) => ({
    ...m,
    final: m.week < liveFrom,
  }));
  const teamById = new Map<number, Team>(teams.map((t) => [t.id, t]));

  const byTeam = new Map<number, ProjDiffWeek[]>();
  const weeks = new Set<number>();
  const push = (tid: number, m: MRow, actual: number, projected: number) => {
    if (projected <= 0) return; // no projection recorded
    const arr = byTeam.get(tid) ?? [];
    arr.push({
      year,
      week: m.week,
      matchupId: m.id,
      actual,
      projected,
      diff: actual - projected,
      isPlayoff: isPlayoffWeek(year, m.week),
    });
    byTeam.set(tid, arr);
    weeks.add(m.week);
  };
  for (const m of rows) {
    if (!isPlayed(m)) continue;
    push(m.home_team_id, m, Number(m.home_score ?? 0), Number(m.home_projected ?? 0));
    push(m.away_team_id, m, Number(m.away_score ?? 0), Number(m.away_projected ?? 0));
  }

  const out = [...byTeam.entries()]
    .filter(([tid]) => teamById.has(tid))
    .map(([tid, ws]) =>
      summarizeProjDiff(teamById.get(tid)!, ws.sort((a, b) => a.week - b.week)),
    )
    .sort((a, b) => b.avgDiff - a.avgDiff);

  return {
    weeks: [...weeks].sort((a, b) => a - b),
    playoffStartWeek: playoffStartWeek(year),
    rows: out,
  };
}

/** Projected differential summed per franchise (espn_id) across every season. */
export const getAllTimeProjectedDiff = cached(
  getAllTimeProjectedDiffImpl,
  "getAllTimeProjectedDiff",
);
async function getAllTimeProjectedDiffImpl(): Promise<ProjectedDiff> {
  const seasons = await getSeasons(); // newest first
  const per = await Promise.all(seasons.map((s) => getProjectedDiff(s.year)));
  const byFranchise = new Map<number, { team: Team; weeks: ProjDiffWeek[] }>();
  for (const p of per) {
    for (const r of p.rows) {
      const a = byFranchise.get(r.team.espn_id);
      if (a) a.weeks.push(...r.weeks);
      else byFranchise.set(r.team.espn_id, { team: r.team, weeks: [...r.weeks] }); // first seen = latest name
    }
  }
  const rows = [...byFranchise.values()]
    .map(({ team, weeks }) => ({ ...summarizeProjDiff(team, weeks), weeks: [] }))
    .sort((a, b) => b.avgDiff - a.avgDiff);
  return { weeks: [], playoffStartWeek: null, rows };
}

export type RecapTeamWeek = {
  team: Team;
  opponent: Team | null;
  matchupId: number;
  score: number;
  oppScore: number;
  won: boolean;
  tied: boolean;
  projected: number; // 0 = none recorded
  optimal: number; // best possible lineup from the same roster
  pctOptimal: number; // 0-100
  pointsLeft: number; // optimal - actual starters
};

export type WeeklyRecapAward = {
  key: string;
  label: string;
  winners: RecapTeamWeek[]; // everyone tied for the top value (often several at 100%)
  runnersUp: RecapTeamWeek[]; // the next two after the winners
};

export type WeeklyRecap = {
  year: number;
  week: number;
  isPlayoff: boolean;
  awards: WeeklyRecapAward[];
  entries: RecapTeamWeek[]; // every team that played, highest score first
  finishedWeeks: number[]; // this season's recappable weeks, ascending
};

/** Superlatives for the most recently FINISHED week (the live week never
 *  counts — see isPlayed). Falls back to an earlier season when the current
 *  one hasn't finished a week yet. Efficiency uses the same optimal-lineup
 *  math as the Mismanagement tab; projections are the pre-game ones (see
 *  getProjectedDiff for why that only holds for finished weeks). */
export const getWeeklyRecap = cached(getWeeklyRecapImpl, "getWeeklyRecap-v5");
async function getWeeklyRecapImpl(): Promise<WeeklyRecap | null> {
  const seasons = await getSeasons(); // newest first
  for (const season of seasons) {
    const recap = await weeklyRecapFor(season.year);
    if (recap) return recap;
  }
  return null;
}

/** The recap for one specific week; null if that week hasn't finished. */
export const getWeeklyRecapFor = cached(weeklyRecapFor, "getWeeklyRecapFor-v4");

async function weeklyRecapFor(
  year: number,
  requestedWeek?: number,
): Promise<WeeklyRecap | null> {
  const [seasons, teams, res] = await Promise.all([
    getSeasons(),
    getTeams(year),
    supabase
      .from("matchups")
      .select(
        "id, year, week, home_team_id, away_team_id, home_score, away_score, home_projected, away_projected",
      )
      .eq("year", year),
  ]);
  const liveFrom = firstUnfinishedWeek(seasons.find((s) => s.year === year));
  type MRow = Omit<Matchup, "final"> & {
    home_projected: number | null;
    away_projected: number | null;
  };
  const played = ((res.data ?? []) as MRow[])
    .map((m) => ({ ...m, final: m.week < liveFrom }))
    .filter(isPlayed);
  if (played.length === 0) return null;
  const finishedWeeks = [...new Set(played.map((m) => m.week))].sort((a, b) => a - b);
  const week = requestedWeek ?? finishedWeeks[finishedWeeks.length - 1];
  if (!finishedWeeks.includes(week)) return null;
  const weekGames = played.filter((m) => m.week === week);
  const teamById = new Map<number, Team>(teams.map((t) => [t.id, t]));

  type SlotRow = {
    matchup_id: number;
    team_side: "home" | "away";
    points: number | null;
    slot: string;
    is_bench: boolean | null;
    eligible_slots: string[] | null;
  };
  const { data: slotData } = await supabase
    .from("player_slots")
    .select("matchup_id, team_side, points, slot, is_bench, eligible_slots")
    .in(
      "matchup_id",
      weekGames.map((m) => m.id),
    );
  const lineups = new Map<string, OptPlayer[]>(); // `${matchupId}-${side}`
  for (const r of (slotData ?? []) as SlotRow[]) {
    const k = `${r.matchup_id}-${r.team_side}`;
    const arr = lineups.get(k) ?? [];
    arr.push({
      points: Number(r.points ?? 0),
      eligible: Array.isArray(r.eligible_slots) ? r.eligible_slots : [],
      slot: r.slot,
      isBench: !!r.is_bench,
    });
    lineups.set(k, arr);
  }

  const entries: RecapTeamWeek[] = [];
  for (const m of weekGames) {
    for (const side of ["home", "away"] as const) {
      const team = teamById.get(side === "home" ? m.home_team_id : m.away_team_id);
      if (!team) continue;
      const opp = teamById.get(side === "home" ? m.away_team_id : m.home_team_id) ?? null;
      const score = Number((side === "home" ? m.home_score : m.away_score) ?? 0);
      const oppScore = Number((side === "home" ? m.away_score : m.home_score) ?? 0);
      const players = lineups.get(`${m.id}-${side}`) ?? [];
      const starters = players
        .filter((p) => !p.isBench)
        .reduce((a, p) => a + p.points, 0);
      const optimal = optimalPoints(players);
      entries.push({
        team,
        opponent: opp,
        matchupId: m.id,
        score,
        oppScore,
        won: score > oppScore,
        tied: score === oppScore,
        projected: Number((side === "home" ? m.home_projected : m.away_projected) ?? 0),
        optimal,
        pctOptimal: optimal > 0 ? (starters / optimal) * 100 : 100,
        pointsLeft: Math.max(0, optimal - starters),
      });
    }
  }

  // Everyone sharing the best `value` (higher = better) wins. Values are
  // compared at the 0.1 precision they're displayed at, so two teams that
  // look tied on screen are tied. Score only orders teams within a tie.
  const pick = (
    key: string,
    label: string,
    pool: RecapTeamWeek[],
    value: (e: RecapTeamWeek) => number,
  ): WeeklyRecapAward | null => {
    if (pool.length === 0) return null;
    const shown = (e: RecapTeamWeek) => Math.round(value(e) * 10);
    const sorted = [...pool].sort(
      (a, b) => shown(b) - shown(a) || b.score - a.score,
    );
    const winners = sorted.filter((e) => shown(e) === shown(sorted[0]));
    return {
      key,
      label,
      winners,
      runnersUp: sorted.slice(winners.length, winners.length + 2),
    };
  };
  const withProj = entries.filter((e) => e.projected > 0);
  const awards = [
    pick("efficient", "Most efficient", entries, (e) => e.pctOptimal),
    pick("inefficient", "Least efficient", entries, (e) => -e.pctOptimal),
    pick("fraudWin", "Most fraudulent win", entries.filter((e) => e.won), (e) => -e.score),
    pick("goodLoss", "Least fraudulent loss", entries.filter((e) => !e.won && !e.tied), (e) => e.score),
    pick("over", "Over achiever", withProj, (e) => e.score - e.projected),
    pick("under", "Under achiever", withProj, (e) => e.projected - e.score),
    pick("bum", "Bum of the week", entries, (e) => -e.score),
  ].filter((a): a is WeeklyRecapAward => a != null);

  return {
    year,
    week,
    isPlayoff: isPlayoffWeek(year, week),
    awards,
    entries: [...entries].sort((a, b) => b.score - a.score),
    finishedWeeks,
  };
}

export type PlayerCompRow = {
  name: string;
  /** Who has him now (active season) or at season's end; null = free agent. */
  fantasyTeam: FantasyTeamRef | null;
  nflTeam: string;
  games: number;
  totalPts: number;
  avgPts: number;
  variance: number; // over weeks played
  sd: number;
  cv: number | null;
  consistency: number | null; // 0-100, higher = steadier
  floor: number | null; // 20th-pctile week
  ceiling: number | null; // 80th-pctile week
  bustPct: number | null;
  boomPct: number | null;
  s: Record<string, number>; // summed raw NFL stats
};

const YARD_STATS = ["passingYards", "rushingYards", "receivingYards"];

/**
 * A player_season stat line with yardage as season totals, plus a `…PerGame`
 * key for each. Rows synced before the stat-name fix in espn_api/constant.py
 * hold ESPN's per-game yardage under the total's name (stats 22/40/61 shared
 * a name with 3/24/42 and the per-game one won), so those are multiplied back
 * out by games played. Rows that already have the `…PerGame` keys are left as
 * they are.
 */
function seasonTotals(
  stats: Record<string, number> | null,
  games: number,
): Record<string, number> {
  const s = { ...(stats ?? {}) };
  for (const key of YARD_STATS) {
    const perGame = `${key}PerGame`;
    if (s[key] == null || s[perGame] != null || games <= 0) continue;
    s[perGame] = s[key];
    s[key] = Math.round(s[key] * games);
  }
  return s;
}

/** Per-player season aggregates for one position, ranked by total fantasy points. */
export const getPlayerComparison = cached(
  getPlayerComparisonImpl,
  "getPlayerComparison",
);
async function getPlayerComparisonImpl(
  year: number,
  position: string,
): Promise<PlayerCompRow[]> {
  const [matchups, rosterTeams] = await Promise.all([
    getMatchups(year),
    getRosterTeams(year),
  ]);
  const ids = matchups.map((m) => m.id);
  if (ids.length === 0) return [];

  // Only what the weekly aggregation below reads. Stat lines and NFL team come
  // from player_season, fantasy team from rosters; the per-week stats blob is
  // most of a slot row's size.
  type Raw = {
    player_name: string;
    points: number | null;
    game_played: number | null;
  };

  const rows: Raw[] = [];
  const CHUNK = 20;
  const chunks: number[][] = [];
  for (let i = 0; i < ids.length; i += CHUNK) chunks.push(ids.slice(i, i + CHUNK));
  // player_slots (per-week) and player_season (season totals) are independent —
  // fetch them together so a cold render doesn't pay for them back to back.
  const [chunkResults, psRes] = await Promise.all([
    Promise.all(
      chunks.map((chunk) =>
        supabase
          .from("player_slots")
          .select("player_name, points, game_played")
          .eq("position", position)
          .in("matchup_id", chunk),
      ),
    ),
    supabase
      .from("player_season")
      .select("player_name, pro_team, total_points, games, stats")
      .eq("year", year)
      .eq("position", position),
  ]);
  for (const { data } of chunkResults) {
    if (data) rows.push(...(data as Raw[]));
  }

  type Agg = {
    name: string;
    pts: number;
    weekly: number[];
    played: number[]; // points in weeks the player actually played (game_played>0)
    games: number;
  };
  const byPlayer = new Map<string, Agg>();

  for (const r of rows) {
    let a = byPlayer.get(r.player_name);
    if (!a) {
      a = {
        name: r.player_name,
        pts: 0,
        weekly: [],
        played: [],
        games: 0,
      };
      byPlayer.set(r.player_name, a);
    }
    const pts = Number(r.points ?? 0);
    a.pts += pts;
    a.weekly.push(pts);
    if ((r.game_played ?? 0) > 0) {
      a.games += 1;
      a.played.push(pts);
    }
  }

  // Full-season totals + stats for everyone (rostered + free agents).
  const ps = (psRes.data ?? []) as {
    player_name: string;
    pro_team: string;
    total_points: number;
    games: number;
    stats: Record<string, number> | null;
  }[];

  // Weeks a player scored while NOT on a fantasy roster (waiver wire). Merged
  // with roster weeks so volatility reflects the player's full weekly game log,
  // not just the weeks they happened to be rostered.
  const psNames = ps.map((r) => r.player_name);
  const faByPlayer = new Map<string, number[]>();
  if (psNames.length > 0) {
    // Supabase returns at most 1000 rows per request and drops the rest without
    // an error. A player has at most one waiver row per week (≤18 a season), so
    // 50 names stay under the cap; 200 names was ~1600 rows for WRs, and the
    // missing weeks skewed everyone's floor/ceiling/consistency.
    const NCHUNK = 50;
    const nameChunks: string[][] = [];
    for (let i = 0; i < psNames.length; i += NCHUNK)
      nameChunks.push(psNames.slice(i, i + NCHUNK));
    const faResults = await Promise.all(
      nameChunks.map((names) =>
        supabase
          .from("free_agent_week")
          .select("player_name, points")
          .eq("year", year)
          .in("player_name", names),
      ),
    );
    for (const { data } of faResults) {
      for (const r of (data ?? []) as {
        player_name: string;
        points: number | null;
      }[]) {
        const arr = faByPlayer.get(r.player_name) ?? [];
        arr.push(Number(r.points ?? 0));
        faByPlayer.set(r.player_name, arr);
      }
    }
  }

  const out: PlayerCompRow[] = ps.map((r) => {
    const a = byPlayer.get(r.player_name);
    const playedAll = [
      ...(a?.played ?? []),
      ...(faByPlayer.get(r.player_name) ?? []),
    ];
    const vol = volatility(playedAll, position);
    const games = r.games || 0;
    const totalPts = Number(r.total_points);
    return {
      name: r.player_name,
      fantasyTeam: rosterTeams[r.player_name] ?? null,
      nflTeam: r.pro_team,
      games,
      totalPts,
      avgPts: games ? totalPts / games : 0,
      variance: vol.variance,
      sd: vol.sd,
      cv: vol.cv,
      consistency: vol.consistency,
      floor: vol.floor,
      ceiling: vol.ceiling,
      bustPct: vol.bustPct,
      boomPct: vol.boomPct,
      s: seasonTotals(r.stats, games),
    };
  });

  return out.sort((x, y) => y.totalPts - x.totalPts);
}

export type PlayerWeekPoint = {
  week: number;
  points: number;
  dnp: boolean; // no game that week (inactive / not on a roster or wire)
  freeAgent: boolean; // was on the waiver wire that week
  bye: boolean; // the player's NFL team was on bye
  injury: string | null; // injury tag for the week (live season only), else null
};

export type PlayerSeasonLine = {
  year: number;
  position: string;
  nflTeam: string;
  games: number;
  totalPts: number;
  avgPts: number;
  s: Record<string, number>; // summed raw NFL stats
};

export type NflMate = {
  name: string;
  targets: number;
  points: number;
  isSelf: boolean;
};

export type PlayerDetail = {
  name: string;
  position: string;
  nflTeam: string;
  /** Who has him: the current roster when `year` is the live season, else that
   *  season's final roster. null = free agent. */
  fantasyTeam: FantasyTeamRef | null;
  year: number; // season the weekly chart covers
  liveSeason: boolean; // `year` is the season being played now
  weekly: PlayerWeekPoint[]; // week 1..maxWeek
  avg: number; // this player's average over weeks played
  bestWeek: PlayerWeekPoint | null;
  seasons: PlayerSeasonLine[]; // newest first, every season on record
  nflShare: { nflTeam: string; mates: NflMate[] } | null; // teammates' target/points split
};

export type PlayerName = { name: string; position: string };

/** Every distinct player on record (for the compare picker), with their most
 *  recent position. Sorted by name. */
export const getAllPlayerNames = cached(async function getAllPlayerNames(): Promise<
  PlayerName[]
> {
  // One request per season: every season at once is over the 1000-row response
  // cap, which silently dropped the oldest season's players.
  const seasons = await getSeasons(); // newest first
  const results = await Promise.all(
    seasons.map((s) =>
      supabase
        .from("player_season")
        .select("player_name, position")
        .eq("year", s.year),
    ),
  );
  // Newest season first, so each player keeps their most recent position.
  const seen = new Map<string, string>();
  for (const { data } of results)
    for (const r of (data ?? []) as {
      player_name: string;
      position: string | null;
    }[]) {
      if (r.player_name && !seen.has(r.player_name))
        seen.set(r.player_name, r.position ?? "");
    }
  return [...seen.entries()]
    .map(([name, position]) => ({ name, position }))
    .sort((a, b) => a.name.localeCompare(b.name));
}, "getAllPlayerNames");

/** Short weekly injury tag, or null when healthy / unknown. */
function injuryTag(status: string | null | undefined): string | null {
  const s = (status ?? "").toUpperCase();
  if (!s || s === "ACTIVE" || s === "NORMAL") return null;
  const map: Record<string, string> = {
    QUESTIONABLE: "Q",
    DOUBTFUL: "D",
    OUT: "OUT",
    INJURY_RESERVE: "IR",
    SUSPENSION: "SUS",
    DAY_TO_DAY: "DTD",
  };
  return map[s] ?? s.slice(0, 3);
}

/** Everything for one player's detail window: header, weekly scoring for the
 *  season, season-by-season stat lines, and their share of the NFL team. */
export const getPlayerDetail = cached(getPlayerDetailImpl, "getPlayerDetail");
async function getPlayerDetailImpl(
  name: string,
  year: number,
): Promise<PlayerDetail | null> {
  const [matchups, fantasyTeam, allSeasons, { data: psRaw }] = await Promise.all([
    getMatchups(year),
    getRosterTeamOf(name, year),
    getSeasons(),
    supabase
      .from("player_season")
      .select("year, position, pro_team, total_points, games, stats")
      .eq("player_name", name)
      .order("year", { ascending: false }),
  ]);
  // Injury status is only per-week accurate for the live (in-progress) season;
  // past seasons carry a single end-of-year snapshot, so we suppress it there.
  const injuryLive = allSeasons.find((s) => s.year === year)?.is_active ?? false;

  const seasons: PlayerSeasonLine[] = (
    (psRaw ?? []) as {
      year: number;
      position: string | null;
      pro_team: string | null;
      total_points: number | null;
      games: number | null;
      stats: Record<string, number> | null;
    }[]
  ).map((r) => {
    const games = Number(r.games ?? 0);
    const totalPts = Number(r.total_points ?? 0);
    return {
      year: Number(r.year),
      position: r.position ?? "",
      nflTeam: r.pro_team ?? "",
      games,
      totalPts,
      avgPts: games ? totalPts / games : 0,
      s: seasonTotals(r.stats, games),
    };
  });

  const thisSeason = seasons.find((s) => s.year === year) ?? seasons[0] ?? null;
  const position = thisSeason?.position ?? "";
  const nflTeam = thisSeason?.nflTeam ?? "";

  const weekByMatchup = new Map<number, number>(
    matchups.map((m) => [m.id, m.week]),
  );
  const ids = matchups.map((m) => m.id);

  const wk = new Map<
    number,
    { points: number; freeAgent: boolean; bye: boolean; injury: string | null }
  >();
  const CHUNK = 20;
  const slotChunks: number[][] = [];
  for (let i = 0; i < ids.length; i += CHUNK)
    slotChunks.push(ids.slice(i, i + CHUNK));
  // Every independent per-player read runs concurrently so a cold render is one
  // round-trip deep, not five.
  const [slotResults, faRes, byeResults, matesRes] = await Promise.all([
    Promise.all(
      slotChunks.map((chunk) =>
        supabase
          .from("player_slots")
          .select("matchup_id, points, is_bye, injury_status")
          .eq("player_name", name)
          .in("matchup_id", chunk),
      ),
    ),
    supabase
      .from("free_agent_week")
      .select("week, points")
      .eq("year", year)
      .eq("player_name", name),
    nflTeam
      ? Promise.all(
          slotChunks.map((chunk) =>
            supabase
              .from("player_slots")
              .select("matchup_id")
              .eq("pro_team", nflTeam)
              .eq("is_bye", true)
              .in("matchup_id", chunk),
          ),
        )
      : Promise.resolve(
          [] as { data: { matchup_id: number }[] | null }[],
        ),
    // Same-position teammates on his NFL team, for the target/points share. Just
    // those few rows: getPlayerComparison has the same numbers, but calling it
    // from here skips its cache and downloads the whole position (see cached()).
    ["WR", "RB", "TE"].includes(position) && nflTeam
      ? supabase
          .from("player_season")
          .select("player_name, total_points, targets:stats->receivingTargets")
          .eq("year", year)
          .eq("position", position)
          .eq("pro_team", nflTeam)
      : Promise.resolve({ data: null }),
  ]);

  for (const { data } of slotResults) {
    for (const r of (data ?? []) as {
      matchup_id: number;
      points: number | null;
      is_bye: boolean | null;
      injury_status: string | null;
    }[]) {
      const week = weekByMatchup.get(r.matchup_id);
      if (week == null) continue;
      wk.set(week, {
        points: Number(r.points ?? 0),
        freeAgent: false,
        bye: !!r.is_bye,
        injury: injuryLive ? injuryTag(r.injury_status) : null,
      });
    }
  }

  for (const r of (faRes.data ?? []) as {
    week: number;
    points: number | null;
  }[]) {
    const week = Number(r.week);
    if (!wk.has(week))
      wk.set(week, {
        points: Number(r.points ?? 0),
        freeAgent: true,
        bye: false,
        injury: null,
      });
  }

  // The player's NFL team bye week(s), from any rostered player of that team —
  // so a bye is labeled even in weeks this player wasn't rostered.
  const teamByeWeeks = new Set<number>();
  for (const { data } of byeResults)
    for (const r of (data ?? []) as { matchup_id: number }[]) {
      const w = weekByMatchup.get(r.matchup_id);
      if (w != null) teamByeWeeks.add(w);
    }

  const maxWeek = matchups.reduce((a, m) => Math.max(a, m.week), 0);
  const weekly: PlayerWeekPoint[] = [];
  for (let w = 1; w <= maxWeek; w++) {
    const e = wk.get(w);
    weekly.push({
      week: w,
      points: e ? e.points : 0,
      dnp: !e,
      freeAgent: e?.freeAgent ?? false,
      bye: (e?.bye ?? false) || teamByeWeeks.has(w),
      injury: e?.injury ?? null,
    });
  }
  // Bye weeks are not "did not play" volatility — exclude them from the metrics.
  const played = weekly.filter((x) => !x.dnp && !x.bye);
  if (seasons.length === 0 && played.length === 0) return null;

  const avg = played.length
    ? played.reduce((a, x) => a + x.points, 0) / played.length
    : 0;
  const bestWeek = played.length
    ? played.reduce((a, x) => (x.points > a.points ? x : a))
    : null;

  // Share of the NFL team's targets/points among fantasy-relevant teammates.
  let nflShare: PlayerDetail["nflShare"] = null;
  if (matesRes.data && nflTeam) {
    const mates = (
      matesRes.data as {
        player_name: string;
        total_points: number | null;
        targets: number | null;
      }[]
    )
      .map((r) => ({
        name: r.player_name,
        targets: Number(r.targets ?? 0),
        points: Number(r.total_points ?? 0),
        isSelf: r.player_name === name,
      }))
      .sort((a, b) => b.points - a.points);
    if (mates.length) nflShare = { nflTeam, mates };
  }

  return {
    name,
    position,
    nflTeam,
    fantasyTeam,
    year,
    liveSeason: injuryLive,
    weekly,
    avg,
    bestWeek,
    seasons,
    nflShare,
  };
}

export type RosterStint = {
  team: { name: string; espnId: number };
  fromWeek: number;
  toWeek: number;
  /** How he got to this team: a trade from `tradedFrom`, or (no trade on
   *  record) the draft or a waiver/free-agent pickup. */
  joinedBy: "trade" | "draft or pickup";
  tradedFrom?: { name: string; espnId: number };
};

export type PlayerRosterStatus = {
  year: number;
  /** The newest week with lineups loaded; the stints run up to it. */
  week: number;
  /** The team that has him now, from ESPN's roster; null = free agent. */
  current: FantasyTeamRef | null;
  stints: RosterStint[]; // oldest first; empty if nobody has rostered them
};

/** The newest week of a season that has lineups in the database. */
const getLatestLineupWeek = cached(getLatestLineupWeekImpl, "getLatestLineupWeek");
async function getLatestLineupWeekImpl(year: number): Promise<number | null> {
  const matchups = await getMatchups(year);
  const weeks = [...new Set(matchups.map((m) => m.week))].sort((a, b) => b - a);
  const season = (await getSeasons()).find((s) => s.year === year);
  for (const week of weeks) {
    if (season?.is_active && week > season.current_week) continue;
    const { data } = await supabase
      .from("player_slots")
      .select("matchup_id")
      .in(
        "matchup_id",
        matchups.filter((m) => m.week === week).map((m) => m.id),
      )
      .limit(1);
    if (data?.length) return week;
  }
  return null;
}

/** Who has a player right now, and who had them earlier this season.
 *
 *  `current` is ESPN's roster (see getRosterTeams). The stints come from weekly
 *  lineups: every rostered player gets a slot each week, including on a bye
 *  (is_bye), so a gap in his slots is a stretch nobody had him. */
export const getPlayerRosterStatus = cached(
  getPlayerRosterStatusImpl,
  "getPlayerRosterStatus-v3",
);
async function getPlayerRosterStatusImpl(
  name: string,
): Promise<PlayerRosterStatus | null> {
  const seasons = await getSeasons(); // newest first
  const year = (seasons.find((s) => s.is_active) ?? seasons[0])?.year;
  if (year == null) return null;
  const [matchups, teams, week, current] = await Promise.all([
    getMatchups(year),
    getTeams(year),
    getLatestLineupWeek(year),
    getRosterTeamOf(name, year),
  ]);
  if (week == null) return null;

  const matchupById = new Map(matchups.map((m) => [m.id, m]));
  const teamById = new Map<number, Team>(teams.map((t) => [t.id, t]));
  const [{ data }, { data: tradeRows }] = await Promise.all([
    supabase
      .from("player_slots")
      .select("matchup_id, team_side")
      .eq("player_name", name)
      .in("matchup_id", [...matchupById.keys()]),
    supabase
      .from("trade_players")
      .select("traded_at, from_espn_id, to_espn_id")
      .eq("year", year)
      .eq("player_name", name),
  ]);
  const trades = (
    (tradeRows ?? []) as {
      traded_at: string;
      from_espn_id: number;
      to_espn_id: number;
    }[]
  ).map((t) => ({
    week: firstWeekAfter(t.traded_at, year),
    from: t.from_espn_id,
    to: t.to_espn_id,
  }));
  const teamRef = (espnId: number) => {
    const t = teams.find((x) => x.espn_id === espnId);
    return { name: t ? t.name.trim() : `Team ${espnId}`, espnId };
  };

  const weeks = ((data ?? []) as { matchup_id: number; team_side: "home" | "away" }[])
    .flatMap((r) => {
      const m = matchupById.get(r.matchup_id);
      const team = m
        ? teamById.get(r.team_side === "home" ? m.home_team_id : m.away_team_id)
        : null;
      return m && team ? [{ week: m.week, team }] : [];
    })
    .sort((a, b) => a.week - b.week);

  const stints: RosterStint[] = [];
  for (const { week: w, team } of weeks) {
    const last = stints[stints.length - 1];
    if (last?.team.espnId === team.espn_id) {
      last.toWeek = w;
      continue;
    }
    // A trade to this team that took effect after his previous stint began.
    const trade = trades.find(
      (t) =>
        t.to === team.espn_id &&
        t.week <= w &&
        (last == null || t.week > last.fromWeek),
    );
    stints.push({
      team: { name: team.name.trim(), espnId: team.espn_id },
      fromWeek: w,
      toWeek: w,
      joinedBy: trade ? "trade" : "draft or pickup",
      ...(trade && { tradedFrom: teamRef(trade.from) }),
    });
  }

  return { year, week, current, stints };
}

export type DraftValueRow = {
  name: string;
  position: string;
  fantasyTeam: { name: string; espnId: number } | null;
  originalDrafter: { name: string; espnId: number } | null;
  nflTeam: string;
  totalPts: number;
  round: number;
  pick: number;
  overall: number;
  value: number;
};

/** Draft Pick Value for TE/RB/WR: value = (total points)^2 * sqrt(draft position). */
export const getDraftValue = cached(getDraftValueImpl, "getDraftValue");
async function getDraftValueImpl(year: number): Promise<DraftValueRow[]> {
  const yearTeams = await getTeams(year);
  const teamCount = yearTeams.length || 8;
  const nameByEspn = new Map<number, string>(
    yearTeams.map((t) => [t.espn_id, t.name.trim()]),
  );

  const positions = ["WR", "RB", "TE"];
  const compByPos = await Promise.all(
    positions.map((p) => getPlayerComparison(year, p)),
  );
  const players = new Map<
    string,
    { pos: string; row: PlayerCompRow }
  >();
  compByPos.forEach((rows, idx) => {
    for (const r of rows) {
      if (!players.has(r.name)) players.set(r.name, { pos: positions[idx], row: r });
    }
  });

  const { data: draftRaw } = await supabase
    .from("draft_picks")
    .select("player_name, round, pick, drafted_by")
    .eq("year", year);
  const draft = (draftRaw ?? []) as {
    player_name: string;
    round: number;
    pick: number;
    drafted_by: number | null;
  }[];

  const out: DraftValueRow[] = [];
  for (const d of draft) {
    const p = players.get(d.player_name);
    if (!p) continue; // not a TE/RB/WR who appeared
    const overall = (d.round - 1) * teamCount + d.pick;
    const value = (Math.pow(p.row.totalPts, 2) * Math.sqrt(overall)) / 1000;
    const drafter =
      d.drafted_by != null && nameByEspn.has(d.drafted_by)
        ? { name: nameByEspn.get(d.drafted_by)!, espnId: d.drafted_by }
        : null;
    out.push({
      name: d.player_name,
      position: p.pos,
      fantasyTeam: p.row.fantasyTeam,
      originalDrafter: drafter,
      nflTeam: p.row.nflTeam,
      totalPts: p.row.totalPts,
      round: d.round,
      pick: d.pick,
      overall,
      value,
    });
  }
  return out.sort((a, b) => b.value - a.value);
}

// ---------------------------------------------------------------------------
// Defense vs. position: how many fantasy points each NFL defense gives up to
// each position, and the weekly Outlook built on top of it.
// ---------------------------------------------------------------------------

/** Positions rated, in display order. */
export const DEF_POSITIONS = ["QB", "RB", "WR", "TE", "K", "D/ST"];

/** ESPN marks a bye with opponent "BYE" — not a defense, never rated. */
const BYE = "BYE";

/** Below this many player-games the average is too noisy to lean on; the UI
 *  greys it out rather than hiding it. With free agents counted, QB/K/D/ST get
 *  about one sample per game (WR ~4), so 5 roughly means "faced five of them";
 *  a full season clears it everywhere, and it only bites around byes and the
 *  first weeks a new season is rated on. */
export const DEF_MIN_SAMPLES = 5;

/** A season needs this many played weeks before its own defense numbers beat
 *  last season's full sample. */
const DEF_MIN_WEEKS = 4;

export type DefenseVsPos = {
  defense: string;
  position: string;
  /** Player-games counted. */
  samples: number;
  /** Fantasy points allowed per player-game. */
  avgAllowed: number;
  /** 1 = gives up the most points to this position (the softest matchup). */
  rank: number;
  /** avgAllowed minus the league average for the position. */
  vsLeague: number;
  /** True when `samples` is too small to trust. */
  thin: boolean;
};

export type DefenseRatings = {
  /** Season the numbers come from — not necessarily the season being viewed. */
  year: number;
  weeks: number;
  positions: string[];
  defenses: string[];
  leagueAvg: Record<string, number>;
  /** defense -> position -> rating */
  table: Record<string, Record<string, DefenseVsPos>>;
};

/** Weeks of a season that have actually been played. */
async function playedWeekCount(year: number): Promise<number> {
  const matchups = await getMatchups(year);
  const weeks = new Set<number>();
  for (const m of matchups) if (isPlayed(m)) weeks.add(m.week);
  return weeks.size;
}

/** Which season's games to rate defenses on: the newest one that has played
 *  enough weeks to stand on its own, else the newest with any games at all.
 *  Early in a season last year's full sample beats three noisy weeks. */
export const getDefenseRatingsYear = cached(
  getDefenseRatingsYearImpl,
  "getDefenseRatingsYear",
);
async function getDefenseRatingsYearImpl(): Promise<number | null> {
  const seasons = await getSeasons(); // newest first
  let fallback: number | null = null;
  for (const s of seasons) {
    const weeks = await playedWeekCount(s.year);
    if (weeks >= DEF_MIN_WEEKS) return s.year;
    if (weeks > 0 && fallback == null) fallback = s.year;
  }
  return fallback;
}

/** Fantasy points each defense allows per player-game, by position.
 *
 *  Counts rostered players (player_slots — starters and bench alike) AND
 *  waiver-wire players (free_agent_week), so the average reflects the whole
 *  position, not just the good players. Opponents for free agents come from the
 *  schedule rebuilt the same way as getDefenseStats. Only finished weeks count;
 *  byes are excluded outright.
 *
 *  "Played" differs by source: rostered rows have game_played, free-agent rows
 *  don't, so a free agent with exactly 0 points is treated as not having played.
 *  Those rows are mostly inactives and no-snap backups (about 40% of WR/TE
 *  free-agent rows vs. ~10% for rostered players who did play); keeping them
 *  would drown the average in non-games. Negative scores imply a stat, so they
 *  stay. */
export const getDefenseRatings = cached(
  getDefenseRatingsImpl,
  "getDefenseRatings",
);
async function getDefenseRatingsImpl(year: number): Promise<DefenseRatings> {
  const matchups = await getMatchups(year);
  const idsByWeek = new Map<number, number[]>();
  for (const m of matchups) {
    if (!isPlayed(m)) continue;
    const arr = idsByWeek.get(m.week) ?? [];
    arr.push(m.id);
    idsByWeek.set(m.week, arr);
  }
  const weeks = [...idsByWeek.keys()].sort((a, b) => a - b);
  const empty: DefenseRatings = {
    year,
    weeks: 0,
    positions: DEF_POSITIONS,
    defenses: [],
    leagueAvg: {},
    table: {},
  };
  if (weeks.length === 0) return empty;

  type SlotRaw = {
    position: string | null;
    pro_team: string | null;
    opponent: string | null;
    points: number | null;
    game_played: number | null;
  };
  type FaRaw = {
    position: string | null;
    pro_team: string | null;
    points: number | null;
  };
  // One request per week per table stays under the 1000-row API cap.
  const perWeek = await Promise.all(
    weeks.map(async (week) => {
      const [slots, fa] = await Promise.all([
        supabase
          .from("player_slots")
          .select("position, pro_team, opponent, points, game_played")
          .in("matchup_id", idsByWeek.get(week)!),
        supabase
          .from("free_agent_week")
          .select("position, pro_team, points")
          .eq("year", year)
          .eq("week", week),
      ]);
      return {
        slots: (slots.data ?? []) as SlotRaw[],
        fa: (fa.data ?? []) as FaRaw[],
      };
    }),
  );

  const agg = new Map<string, { sum: number; n: number }>();
  const posTotal = new Map<string, { sum: number; n: number }>();
  const defenses = new Set<string>();

  const add = (pos: string | null, def: string | undefined, pts: number) => {
    if (!pos || !def || !DEF_POSITIONS.includes(pos)) return;
    defenses.add(def);
    const key = def + "|" + pos;
    const cell = agg.get(key);
    if (cell) {
      cell.sum += pts;
      cell.n += 1;
    } else {
      agg.set(key, { sum: pts, n: 1 });
    }
    const pt = posTotal.get(pos);
    if (pt) {
      pt.sum += pts;
      pt.n += 1;
    } else {
      posTotal.set(pos, { sum: pts, n: 1 });
    }
  };

  for (const { slots, fa } of perWeek) {
    // This week's schedule: NFL team -> opponent, from both sides of each game.
    const opp = new Map<string, string>();
    for (const r of slots) {
      if (!r.pro_team || !r.opponent || r.opponent === BYE) continue;
      opp.set(r.pro_team, r.opponent);
      opp.set(r.opponent, r.pro_team);
    }
    for (const r of slots) {
      if (r.opponent === BYE || !(Number(r.game_played) > 0)) continue;
      add(r.position, r.opponent ?? undefined, Number(r.points ?? 0));
    }
    for (const r of fa) {
      const pts = Number(r.points ?? 0);
      if (pts === 0) continue; // no game_played column; 0 = didn't play
      add(r.position, r.pro_team ? opp.get(r.pro_team) : undefined, pts);
    }
  }
  if (agg.size === 0) return empty;

  const leagueAvg: Record<string, number> = {};
  for (const [pos, t] of posTotal) leagueAvg[pos] = t.n ? t.sum / t.n : 0;

  // Rank within each position: 1 = allows the most.
  const table: Record<string, Record<string, DefenseVsPos>> = {};
  for (const pos of DEF_POSITIONS) {
    const cells = [...defenses]
      .map((def) => {
        const cell = agg.get(def + "|" + pos);
        return cell && cell.n > 0
          ? { def, avg: cell.sum / cell.n, n: cell.n }
          : null;
      })
      .filter((c): c is { def: string; avg: number; n: number } => c !== null)
      .sort((a, b) => b.avg - a.avg);

    cells.forEach((c, i) => {
      const forDef = table[c.def] ?? (table[c.def] = {});
      forDef[pos] = {
        defense: c.def,
        position: pos,
        samples: c.n,
        avgAllowed: c.avg,
        rank: i + 1,
        vsLeague: c.avg - (leagueAvg[pos] ?? 0),
        thin: c.n < DEF_MIN_SAMPLES,
      };
    });
  }

  return {
    year,
    weeks: weeks.length,
    positions: DEF_POSITIONS,
    defenses: [...defenses].sort(),
    leagueAvg,
    table,
  };
}

/** Positions on the Defense Stats page, in display order. */
export const DEF_STATS_POSITIONS = ["QB", "RB", "WR", "TE", "K"];

export type DefenseStatCell = {
  /** Every fantasy point scored at this position against the defense. */
  total: number;
  /** total / games. */
  perGame: number;
  /** 1 = gives up the most per game. */
  rank: number;
};

export type DefenseStats = {
  year: number;
  /** Finished weeks counted. */
  weeks: number;
  positions: string[];
  defenses: {
    defense: string;
    games: number;
    cells: Record<string, DefenseStatCell>;
  }[];
  /** Per-game average across all defenses, by position. */
  leagueAvg: Record<string, number>;
};

/** Total fantasy points each NFL defense gives up per game to each position —
 *  the standard "points allowed" view, as opposed to getDefenseRatings' per
 *  player-game average.
 *
 *  Counts rostered players (player_slots) AND waiver-wire players
 *  (free_agent_week), so a position's whole output is captured, not just the
 *  good players. free_agent_week has no opponent column, so the NFL schedule is
 *  rebuilt from player_slots: any rostered player on a team that week reveals
 *  its opponent, and every game is added in both directions. Free agents whose
 *  team can't be matched (released players with no NFL team) are dropped —
 *  about 1.5% of points on 2025. Only finished weeks count. */
export const getDefenseStats = cached(getDefenseStatsImpl, "getDefenseStats");
async function getDefenseStatsImpl(year: number): Promise<DefenseStats> {
  const matchups = await getMatchups(year);
  const idsByWeek = new Map<number, number[]>();
  for (const m of matchups) {
    if (!isPlayed(m)) continue;
    const arr = idsByWeek.get(m.week) ?? [];
    arr.push(m.id);
    idsByWeek.set(m.week, arr);
  }
  const weeks = [...idsByWeek.keys()].sort((a, b) => a - b);
  const empty: DefenseStats = {
    year,
    weeks: 0,
    positions: DEF_STATS_POSITIONS,
    defenses: [],
    leagueAvg: {},
  };
  if (weeks.length === 0) return empty;

  type SlotRaw = {
    position: string | null;
    pro_team: string | null;
    opponent: string | null;
    points: number | null;
  };
  type FaRaw = {
    position: string | null;
    pro_team: string | null;
    points: number | null;
  };
  // One request per week per table keeps each response well under the
  // 1000-row API cap (a week is ~200 slot rows and ~300 free-agent rows).
  const perWeek = await Promise.all(
    weeks.map(async (week) => {
      const [slots, fa] = await Promise.all([
        supabase
          .from("player_slots")
          .select("position, pro_team, opponent, points")
          .in("matchup_id", idsByWeek.get(week)!),
        supabase
          .from("free_agent_week")
          .select("position, pro_team, points")
          .eq("year", year)
          .eq("week", week),
      ]);
      return {
        week,
        slots: (slots.data ?? []) as SlotRaw[],
        fa: (fa.data ?? []) as FaRaw[],
      };
    }),
  );

  const sums = new Map<string, number>(); // defense|position -> points
  const gamesByDef = new Map<string, number>();

  for (const { slots, fa } of perWeek) {
    // This week's schedule: NFL team -> opponent, from both sides of each game.
    const opp = new Map<string, string>();
    for (const r of slots) {
      if (!r.pro_team || !r.opponent || r.opponent === BYE) continue;
      opp.set(r.pro_team, r.opponent);
      opp.set(r.opponent, r.pro_team);
    }
    for (const def of new Set(opp.values()))
      gamesByDef.set(def, (gamesByDef.get(def) ?? 0) + 1);

    const add = (pos: string | null, def: string | undefined, pts: number) => {
      if (!pos || !def || !DEF_STATS_POSITIONS.includes(pos)) return;
      const key = def + "|" + pos;
      sums.set(key, (sums.get(key) ?? 0) + pts);
    };
    for (const r of slots) {
      if (r.opponent === BYE) continue;
      add(r.position, r.opponent ?? undefined, Number(r.points ?? 0));
    }
    for (const r of fa) {
      add(r.position, r.pro_team ? opp.get(r.pro_team) : undefined, Number(r.points ?? 0));
    }
  }
  if (gamesByDef.size === 0) return empty;

  const defenses = [...gamesByDef.entries()].map(([defense, games]) => {
    const cells: Record<string, DefenseStatCell> = {};
    for (const pos of DEF_STATS_POSITIONS) {
      const total = sums.get(defense + "|" + pos) ?? 0;
      cells[pos] = { total, perGame: total / games, rank: 0 };
    }
    return { defense, games, cells };
  });

  const leagueAvg: Record<string, number> = {};
  for (const pos of DEF_STATS_POSITIONS) {
    const sorted = [...defenses].sort(
      (a, b) => b.cells[pos].perGame - a.cells[pos].perGame,
    );
    sorted.forEach((d, i) => (d.cells[pos].rank = i + 1));
    leagueAvg[pos] =
      defenses.reduce((s, d) => s + d.cells[pos].perGame, 0) / defenses.length;
  }

  return {
    year,
    weeks: weeks.length,
    positions: DEF_STATS_POSITIONS,
    defenses: defenses.sort((a, b) => a.defense.localeCompare(b.defense)),
    leagueAvg,
  };
}

export type OutlookPlayer = {
  slot: string;
  isBench: boolean;
  playerName: string;
  position: string | null;
  proTeam: string | null;
  /** NFL opponent for the week, or "BYE". */
  opponent: string | null;
  projected: number | null;
  /** How that opponent defends this player's position. Null on a bye, for an
   *  unrated position, or when that defense has no data. */
  rating: DefenseVsPos | null;
};

export type TeamOutlook = {
  year: number;
  week: number;
  team: Team;
  fantasyOpponent: Team | null;
  /** True when the week's games have already been played. */
  played: boolean;
  starters: OutlookPlayer[];
  bench: OutlookPlayer[];
  ratings: DefenseRatings | null;
};

/** One franchise's next (or most recent) week, with each player's matchup
 *  graded against how that defense treats their position. */
export const getTeamOutlook = cached(getTeamOutlookImpl, "getTeamOutlook");
async function getTeamOutlookImpl(espnId: number): Promise<TeamOutlook | null> {
  const home = await getTeamHome(espnId);
  if (!home) return null;
  const match = home.upcoming[0] ?? home.lastResult;
  if (!match) return null;

  const ratingsYear = await getDefenseRatingsYear();
  const [slotsRes, ratings] = await Promise.all([
    supabase
      .from("player_slots")
      .select(
        "slot, player_name, position, pro_team, opponent, projected, points, is_bench, sort_idx",
      )
      .eq("matchup_id", match.matchupId)
      .eq("team_side", match.isHome ? "home" : "away")
      .order("sort_idx", { ascending: true }),
    ratingsYear == null ? Promise.resolve(null) : getDefenseRatings(ratingsYear),
  ]);

  type SRow = {
    slot: string;
    player_name: string;
    position: string | null;
    pro_team: string | null;
    opponent: string | null;
    projected: number | null;
    points: number | null;
    is_bench: boolean | null;
  };

  const toPlayer = (r: SRow): OutlookPlayer => {
    const pos = r.position;
    const opp = r.opponent;
    const rating =
      ratings && pos && opp && opp !== BYE
        ? (ratings.table[opp]?.[pos] ?? null)
        : null;
    return {
      slot: r.slot,
      isBench: Boolean(r.is_bench),
      playerName: r.player_name,
      position: pos,
      proTeam: r.pro_team,
      opponent: opp,
      projected: r.projected == null ? null : Number(r.projected),
      rating,
    };
  };

  const rows = ((slotsRes.data ?? []) as SRow[]).map(toPlayer);
  return {
    year: home.year,
    week: match.week,
    team: home.team,
    fantasyOpponent: match.opponent,
    played: match.played,
    starters: rows.filter((r) => !r.isBench),
    bench: rows.filter((r) => r.isBench),
    ratings,
  };
}

export type DraftRecapPick = {
  round: number;
  pick: number; // pick within the round
  overall: number;
  playerName: string;
  position: string | null;
  nflTeam: string | null;
  drafter: { name: string; espnId: number } | null;
  /** Season points and value, or null for picks the value metric doesn't cover
   *  (it is defined for TE/RB/WR only) and for players who never appeared. */
  totalPts: number | null;
  value: number | null;
};

export type DraftRecap = {
  year: number;
  teamCount: number;
  totalPicks: number;
  rounds: { round: number; picks: DraftRecapPick[] }[];
  /** Best picks by draft value, best first. Empty until the season has points. */
  topValue: DraftRecapPick[];
  /** False before the season has produced any points (e.g. a fresh draft). */
  scored: boolean;
};

/** The full draft board for a year, with each pick's Draft Pick Value.
 *
 *  Points and value come straight from getDraftValue so this page and the
 *  Draft Value tab can never disagree — which also means they are only present
 *  for TE/RB/WR, the positions that metric is defined over. Every other pick
 *  still gets its position and NFL team (from player_season) so the board is
 *  complete. */
export const getDraftRecap = cached(getDraftRecapImpl, "getDraftRecap");
async function getDraftRecapImpl(year: number): Promise<DraftRecap> {
  const [teams, valueRows] = await Promise.all([
    getTeams(year),
    getDraftValue(year),
  ]);
  const teamCount = teams.length || 8;
  const nameByEspn = new Map<number, string>(
    teams.map((t) => [t.espn_id, t.name.trim()]),
  );
  const valueByName = new Map(valueRows.map((r) => [r.name, r]));

  const { data: draftRaw } = await supabase
    .from("draft_picks")
    .select("player_name, round, pick, drafted_by")
    .eq("year", year);
  const raw = (draftRaw ?? []) as {
    player_name: string;
    round: number;
    pick: number;
    drafted_by: number | null;
  }[];
  if (raw.length === 0) {
    return {
      year,
      teamCount,
      totalPicks: 0,
      rounds: [],
      topValue: [],
      scored: false,
    };
  }

  // Position / NFL team for the picks getDraftValue skips (QB, K, D/ST).
  // Filtered to the drafted names so this stays one small request.
  const { data: seasonRaw } = await supabase
    .from("player_season")
    .select("player_name, position, pro_team")
    .eq("year", year)
    .in(
      "player_name",
      raw.map((d) => d.player_name),
    );
  const metaByName = new Map(
    ((seasonRaw ?? []) as {
      player_name: string;
      position: string | null;
      pro_team: string | null;
    }[]).map((r) => [r.player_name, r]),
  );

  const picks: DraftRecapPick[] = raw.map((d) => {
    const v = valueByName.get(d.player_name);
    const meta = metaByName.get(d.player_name);
    return {
      round: d.round,
      pick: d.pick,
      overall: (d.round - 1) * teamCount + d.pick,
      playerName: d.player_name,
      position: v?.position ?? meta?.position ?? null,
      nflTeam: v?.nflTeam || meta?.pro_team || null,
      drafter:
        d.drafted_by != null && nameByEspn.has(d.drafted_by)
          ? { name: nameByEspn.get(d.drafted_by)!, espnId: d.drafted_by }
          : null,
      totalPts: v ? v.totalPts : null,
      value: v ? v.value : null,
    };
  });

  const byRound = new Map<number, DraftRecapPick[]>();
  for (const p of picks) {
    const list = byRound.get(p.round);
    if (list) list.push(p);
    else byRound.set(p.round, [p]);
  }
  const rounds = [...byRound.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([round, ps]) => ({
      round,
      picks: ps.sort((a, b) => a.pick - b.pick),
    }));

  const scored = picks.some((p) => (p.totalPts ?? 0) > 0);
  const topValue = scored
    ? [...picks]
        .filter((p) => p.value != null && p.value > 0)
        .sort((a, b) => (b.value ?? 0) - (a.value ?? 0))
        .slice(0, 5)
    : [];

  return { year, teamCount, totalPicks: picks.length, rounds, topValue, scored };
}

export type SlotRow = {
  slot: string;
  playerName: string;
  proTeam: string | null;
  opponent: string | null;
  points: number;
  projected: number | null;
  isBench: boolean;
  side: "home" | "away";
};

export type MatchupDetail = {
  id: number;
  year: number;
  week: number;
  homeTeam: Team | null;
  awayTeam: Team | null;
  homeScore: number;
  awayScore: number;
  homeProjected: number | null;
  awayProjected: number | null;
  away: { starters: SlotRow[]; bench: SlotRow[] };
  home: { starters: SlotRow[]; bench: SlotRow[] };
};

export const getMatchupDetail = cached(getMatchupDetailImpl, "getMatchupDetail");
async function getMatchupDetailImpl(
  matchupId: number,
): Promise<MatchupDetail | null> {
  const { data: mRaw } = await supabase
    .from("matchups")
    .select(
      "id, year, week, home_team_id, away_team_id, home_score, away_score, home_projected, away_projected",
    )
    .eq("id", matchupId)
    .maybeSingle();
  if (!mRaw) return null;
  const m = mRaw as {
    id: number;
    year: number;
    week: number;
    home_team_id: number;
    away_team_id: number;
    home_score: number | null;
    away_score: number | null;
    home_projected: number | null;
    away_projected: number | null;
  };

  const { data: teamRows } = await supabase
    .from("teams")
    .select("id, espn_id, year, name, owner")
    .in("id", [m.home_team_id, m.away_team_id]);
  const teams = (teamRows as Team[]) ?? [];
  const homeTeam = teams.find((t) => t.id === m.home_team_id) ?? null;
  const awayTeam = teams.find((t) => t.id === m.away_team_id) ?? null;

  const { data: slotRaw } = await supabase
    .from("player_slots")
    .select(
      "team_side, slot, player_name, pro_team, opponent, points, projected, is_bench, sort_idx",
    )
    .eq("matchup_id", matchupId)
    .order("sort_idx", { ascending: true });

  const rows = (slotRaw ?? []) as {
    team_side: "home" | "away";
    slot: string;
    player_name: string;
    pro_team: string | null;
    opponent: string | null;
    points: number | null;
    projected: number | null;
    is_bench: boolean | null;
  }[];

  const make = (side: "home" | "away") => {
    const all = rows
      .filter((r) => r.team_side === side)
      .map<SlotRow>((r) => ({
        slot: r.slot,
        playerName: r.player_name,
        proTeam: r.pro_team,
        opponent: r.opponent,
        points: Number(r.points ?? 0),
        projected: r.projected == null ? null : Number(r.projected),
        isBench: !!r.is_bench,
        side,
      }));
    return {
      starters: all.filter((r) => !r.isBench),
      bench: all.filter((r) => r.isBench),
    };
  };

  return {
    id: m.id,
    year: m.year,
    week: m.week,
    homeTeam,
    awayTeam,
    homeScore: Number(m.home_score ?? 0),
    awayScore: Number(m.away_score ?? 0),
    homeProjected: m.home_projected == null ? null : Number(m.home_projected),
    awayProjected: m.away_projected == null ? null : Number(m.away_projected),
    away: make("away"),
    home: make("home"),
  };
}

export type OptimalRosterPlayer = {
  slot: string;
  playerName: string;
  position: string;
  proTeam: string | null;
  points: number;
  teamName: string | null; // owning fantasy team; null = free agent
  teamEspnId: number | null; // for the team color dot; null = free agent
};

export type WeekOptimalRoster = {
  year: number;
  week: number;
  slots: OptimalRosterPlayer[]; // canonical slot order
  total: number;
  fromFreeAgents: number; // how many starters came off the waiver wire
  freeAgentPoints: number; // points those free agents contributed
};

// Canonical display/sort order for starting slots.
const SLOT_ORDER = ["QB", "RB", "WR", "TE", "RB/WR", "RB/WR/TE", "OP", "D/ST", "K"];
// Fallback eligibility by position, if a row is missing eligible_slots.
const POS_ELIGIBLE: Record<string, string[]> = {
  QB: ["QB", "OP"],
  RB: ["RB", "RB/WR", "RB/WR/TE", "OP"],
  WR: ["WR", "RB/WR", "WR/TE", "RB/WR/TE", "OP"],
  TE: ["TE", "WR/TE", "RB/WR/TE", "OP"],
  K: ["K"],
  "D/ST": ["D/ST"],
};

type PoolCand = {
  name: string;
  position: string;
  proTeam: string | null;
  points: number;
  eligible: string[];
  teamId: number | null; // null = free agent
};

/**
 * The single best possible starting lineup for one week, drawn from EVERY
 * player in the league that week — all teams' rosters (starters + bench, IR
 * excluded) plus free agents on the waiver wire. Greedy by points, assigning
 * each player to the narrowest eligible open slot.
 */
export const getWeekOptimalRoster = cached(
  getWeekOptimalRosterImpl,
  "getWeekOptimalRoster",
);
async function getWeekOptimalRosterImpl(
  year: number,
  week: number,
): Promise<WeekOptimalRoster | null> {
  const [teams, matchups] = await Promise.all([
    getTeams(year),
    getMatchups(year),
  ]);
  const teamById = new Map<number, Team>(teams.map((t) => [t.id, t]));
  const weekMatchups = matchups.filter((m) => m.week === week);
  if (weekMatchups.length === 0) return null;

  const sideTeam = new Map<number, { home: number; away: number }>();
  for (const m of weekMatchups)
    sideTeam.set(m.id, { home: m.home_team_id, away: m.away_team_id });
  const ids = weekMatchups.map((m) => m.id);

  type SlotQ = {
    matchup_id: number;
    team_side: "home" | "away";
    slot: string;
    player_name: string;
    pro_team: string | null;
    position: string | null;
    points: number | null;
    is_bench: boolean | null;
    eligible_slots: string[] | null;
  };
  const rows: SlotQ[] = [];
  const CHUNK = 20;
  const orChunks: number[][] = [];
  for (let i = 0; i < ids.length; i += CHUNK)
    orChunks.push(ids.slice(i, i + CHUNK));
  const orResults = await Promise.all(
    orChunks.map((chunk) =>
      supabase
        .from("player_slots")
        .select(
          "matchup_id, team_side, slot, player_name, pro_team, position, points, is_bench, eligible_slots",
        )
        .in("matchup_id", chunk),
    ),
  );
  for (const { data } of orResults) if (data) rows.push(...(data as SlotQ[]));

  const eligibleOf = (elig: string[] | null, position: string | null) =>
    Array.isArray(elig) && elig.length > 0
      ? elig
      : POS_ELIGIBLE[position ?? ""] ?? [];

  // Build the starting-slot template from the actual lineups (all teams share
  // settings; take the longest starting lineup seen in case one left a hole).
  const startersByEntity = new Map<string, string[]>();
  const byName = new Map<string, PoolCand>();
  for (const r of rows) {
    if (r.slot !== "IR") {
      // rostered candidate (starters + bench, never injured reserve)
      const sides = sideTeam.get(r.matchup_id);
      const teamId = sides
        ? r.team_side === "home"
          ? sides.home
          : sides.away
        : null;
      const cand: PoolCand = {
        name: r.player_name,
        position: r.position ?? "",
        proTeam: r.pro_team,
        points: Number(r.points ?? 0),
        eligible: eligibleOf(r.eligible_slots, r.position),
        teamId,
      };
      const prev = byName.get(r.player_name);
      if (!prev || cand.points > prev.points) byName.set(r.player_name, cand);
    }
    if (!r.is_bench && r.slot !== "IR") {
      const key = `${r.matchup_id}:${r.team_side}`;
      const arr = startersByEntity.get(key) ?? [];
      arr.push(r.slot);
      startersByEntity.set(key, arr);
    }
  }

  let template: string[] = [];
  for (const arr of startersByEntity.values())
    if (arr.length > template.length) template = arr;
  if (template.length === 0) return null;

  // Free agents that week (waiver wire) — only if not already rostered.
  const { data: faRaw } = await supabase
    .from("free_agent_week")
    .select("player_name, position, pro_team, points, eligible_slots")
    .eq("year", year)
    .eq("week", week);
  for (const f of (faRaw ?? []) as {
    player_name: string;
    position: string | null;
    pro_team: string | null;
    points: number | null;
    eligible_slots: string[] | null;
  }[]) {
    if (byName.has(f.player_name)) continue;
    byName.set(f.player_name, {
      name: f.player_name,
      position: f.position ?? "",
      proTeam: f.pro_team,
      points: Number(f.points ?? 0),
      eligible: eligibleOf(f.eligible_slots, f.position),
      teamId: null,
    });
  }

  // Greedy assignment: highest scorers first, into the narrowest eligible slot.
  const width = (s: string) => s.split("/").length;
  const slotDefs = template.map((slot) => ({
    slot,
    w: width(slot),
    filled: null as PoolCand | null,
  }));
  const cands = [...byName.values()].sort((a, b) => b.points - a.points);
  for (const p of cands) {
    let best: (typeof slotDefs)[number] | null = null;
    for (const s of slotDefs) {
      if (s.filled) continue;
      if (p.eligible.includes(s.slot) && (!best || s.w < best.w)) best = s;
    }
    if (best) best.filled = p;
  }

  const orderIdx = (slot: string) => {
    const i = SLOT_ORDER.indexOf(slot);
    return i === -1 ? SLOT_ORDER.length : i;
  };
  const ordered = slotDefs
    .filter((s) => s.filled)
    .sort((a, b) => orderIdx(a.slot) - orderIdx(b.slot));

  const slots: OptimalRosterPlayer[] = ordered.map((s) => {
    const p = s.filled!;
    const team = p.teamId != null ? teamById.get(p.teamId) : null;
    return {
      slot: s.slot,
      playerName: p.name,
      position: p.position,
      proTeam: p.proTeam,
      points: p.points,
      teamName: team ? team.name.trim() : null,
      teamEspnId: team ? team.espn_id : null,
    };
  });

  return {
    year,
    week,
    slots,
    total: slots.reduce((a, s) => a + s.points, 0),
    fromFreeAgents: slots.filter((s) => s.teamEspnId == null).length,
    freeAgentPoints: slots
      .filter((s) => s.teamEspnId == null)
      .reduce((a, s) => a + s.points, 0),
  };
}

export type PowerRow = {
  rank: number;
  team: Team;
  change: number | null; // rank change vs previous week (+ = moved up); null = new
};

export type PositionStrengthPlayer = {
  name: string;
  /** Points per game played (projected points per game in the preseason). */
  value: number;
  /** NFL games played this season; null in the preseason. */
  games: number | null;
};
export type PositionStrengthRow = {
  rank: number;
  team: Team;
  score: number; // total of the top-N players' values
  players: PositionStrengthPlayer[]; // the top-N that were counted
};
export type PositionGroup = {
  key: string;
  label: string;
  pos: string;
  count: number;
  rows: PositionStrengthRow[]; // ranked best → worst
};
export type PositionStrength = {
  year: number;
  preseason: boolean; // true = ranked by projected points, not points scored
  /** Games a player needs before he can outrank players who've played that
   *  many — dropped for a team without enough players who meet it. */
  minGames: number;
  groups: PositionGroup[];
};

// How many of each position count toward a team's positional strength.
export const POSITION_STRENGTH_DEFS = [
  { key: "QB", pos: "QB", label: "QB", count: 1 },
  { key: "RB", pos: "RB", label: "RB", count: 3 },
  { key: "WR", pos: "WR", label: "WR", count: 3 },
  { key: "TE", pos: "TE", label: "TE", count: 1 },
  { key: "K", pos: "K", label: "K", count: 1 },
  { key: "DST", pos: "D/ST", label: "D/ST", count: 1 },
] as const;

/**
 * Ranks every team by positional depth: for each position, total the points
 * per game of each team's best N players at that spot (N per
 * POSITION_STRENGTH_DEFS). Per game rather than season totals, so a player who
 * missed time to injury isn't marked down for it. Before any games are played
 * (preseason) uses projected points.
 *
 * Eligibility is "is the player on this team's roster right now" (its latest
 * lineup, bench and IR included), so a traded or dropped player only counts for
 * the team that has him now. A player's value covers his whole season, games
 * played for a previous team included.
 */
export const getPositionStrength = cached(
  getPositionStrengthImpl,
  "getPositionStrength-v7",
);
async function getPositionStrengthImpl(
  year: number,
): Promise<PositionStrength> {
  const [teams, matchups] = await Promise.all([
    getTeams(year),
    getMatchups(year),
  ]);
  const teamById = new Map<number, Team>(teams.map((t) => [t.id, t]));
  const sideOf = new Map<number, { home: number; away: number }>();
  for (const m of matchups)
    sideOf.set(m.id, { home: m.home_team_id, away: m.away_team_id });
  const ids = matchups.map((m) => m.id);
  const weekOf = new Map<number, number>(matchups.map((m) => [m.id, m.week]));

  type SlotQ = {
    matchup_id: number;
    team_side: "home" | "away";
    player_name: string;
    position: string | null;
    points: number | null;
    projected: number | null;
  };
  const rows: SlotQ[] = [];
  const CHUNK = 20;
  const chunks: number[][] = [];
  for (let i = 0; i < ids.length; i += CHUNK) chunks.push(ids.slice(i, i + CHUNK));
  const results = await Promise.all(
    chunks.map((chunk) =>
      supabase
        .from("player_slots")
        .select(
          "matchup_id, team_side, player_name, position, points, projected",
        )
        .in("matchup_id", chunk),
    ),
  );
  for (const { data } of results) if (data) rows.push(...(data as SlotQ[]));

  // Season points and NFL games played per player, for points per game.
  // player_season is the true full-season line (all NFL weeks, any fantasy
  // team); but it's occasionally missing a player (e.g. Lamar Jackson), so we
  // fall back to the box scores (every team's slots + waiver weeks), counting
  // each week he scored as a game played.
  const boxPts = new Map<string, number>();
  const boxWeeks = new Map<string, Set<number>>();
  const addBox = (name: string, week: number, pts: number) => {
    boxPts.set(name, (boxPts.get(name) ?? 0) + pts);
    if (pts === 0) return;
    let weeks = boxWeeks.get(name);
    if (!weeks) {
      weeks = new Set();
      boxWeeks.set(name, weeks);
    }
    weeks.add(week);
  };
  for (const r of rows)
    addBox(r.player_name, weekOf.get(r.matchup_id) ?? 0, Number(r.points ?? 0));
  const { data: psRaw } = await supabase
    .from("player_season")
    .select("player_name, total_points, games")
    .eq("year", year);
  const psLine = new Map<string, { points: number; games: number }>(
    (
      (psRaw ?? []) as {
        player_name: string;
        total_points: number | null;
        games: number | null;
      }[]
    ).map((r) => [
      r.player_name,
      { points: Number(r.total_points ?? 0), games: Number(r.games ?? 0) },
    ]),
  );
  // Waiver weeks only for the players that need the fallback. The whole
  // season's free_agent_week (~5000 rows) is over the 1000-row response cap —
  // the rest was silently dropped — and nearly all of it would go unused.
  // A player has at most one waiver row per week, so 50 names stay under it.
  const fallbackNames = [...boxPts.keys()].filter(
    (n) => !((psLine.get(n)?.points ?? 0) > 0),
  );
  const FA_CHUNK = 50;
  const faResults = await Promise.all(
    Array.from(
      { length: Math.ceil(fallbackNames.length / FA_CHUNK) },
      (_, i) =>
        supabase
          .from("free_agent_week")
          .select("player_name, week, points")
          .eq("year", year)
          .in("player_name", fallbackNames.slice(i * FA_CHUNK, (i + 1) * FA_CHUNK)),
    ),
  );
  for (const { data } of faResults)
    for (const r of (data ?? []) as {
      player_name: string;
      week: number;
      points: number | null;
    }[])
      addBox(r.player_name, r.week, Number(r.points ?? 0));
  const seasonLine = (name: string) => {
    const ps = psLine.get(name);
    const boxGames = boxWeeks.get(name)?.size ?? 0;
    if (ps && ps.points > 0)
      return { points: ps.points, games: ps.games > 0 ? ps.games : boxGames };
    return { points: boxPts.get(name) ?? 0, games: boxGames };
  };
  const preseason = ![...boxPts.values()].some((v) => v > 0);

  // Per-game averages are noisy over a game or two, so a player needs a few
  // games before he can outrank someone who's cleared the bar — otherwise one
  // big spot start beats a full season of steady production. Early in the year
  // the bar drops to however many games have been played.
  const gamesSoFar = Math.max(0, ...[...psLine.values()].map((p) => p.games));
  const minGames = Math.min(3, Math.max(1, gamesSoFar));

  // Latest week with a lineup per team → its "current roster".
  const latestWeek = new Map<number, number>();
  for (const r of rows) {
    const sides = sideOf.get(r.matchup_id);
    if (!sides) continue;
    const tid = r.team_side === "home" ? sides.home : sides.away;
    const wk = weekOf.get(r.matchup_id) ?? 0;
    if (wk > (latestWeek.get(tid) ?? 0)) latestWeek.set(tid, wk);
  }

  // currentRoster: tid -> name -> {pos, projected}  (latest-week lineup — the
  // live week's slots are refreshed by every sync, so trades show up there)
  const currentRoster = new Map<
    number,
    Map<string, { pos: string; projected: number }>
  >();
  for (const r of rows) {
    const sides = sideOf.get(r.matchup_id);
    if (!sides) continue;
    const tid = r.team_side === "home" ? sides.home : sides.away;
    if ((weekOf.get(r.matchup_id) ?? 0) !== latestWeek.get(tid)) continue;
    let pm = currentRoster.get(tid);
    if (!pm) {
      pm = new Map();
      currentRoster.set(tid, pm);
    }
    pm.set(r.player_name, {
      pos: r.position ?? "",
      projected: Number(r.projected ?? 0),
    });
  }

  const groups: PositionGroup[] = POSITION_STRENGTH_DEFS.map((def) => {
    const posRows: PositionStrengthRow[] = [];
    for (const [tid, roster] of currentRoster) {
      const team = teamById.get(tid);
      if (!team) continue;
      // Only the current roster is eligible — starters and bench alike. Once
      // games are played they're valued by points per game played, so time
      // missed to injury or a bye doesn't count against them; the preseason
      // has no points yet, so it uses each player's weekly projection.
      const candidates = [...roster.entries()]
        .filter(([, v]) => v.pos === def.pos)
        .map(([name, v]): PositionStrengthPlayer & { qualified: boolean } => {
          if (preseason)
            return { name, value: v.projected, games: null, qualified: true };
          const { points, games } = seasonLine(name);
          return {
            name,
            value: games > 0 ? points / games : 0,
            games,
            qualified: games >= minGames,
          };
        });
      // The games minimum only applies when the team has enough players who
      // meet it to fill every counted spot; otherwise it's dropped and the
      // spot goes purely by PPG.
      const enforceMin =
        candidates.filter((c) => c.qualified).length >= def.count;
      const players: PositionStrengthPlayer[] = candidates
        .sort(
          (a, b) =>
            (enforceMin ? Number(b.qualified) - Number(a.qualified) : 0) ||
            b.value - a.value,
        )
        .slice(0, def.count)
        .map(({ name, value, games }) => ({ name, value, games }));
      posRows.push({
        rank: 0,
        team,
        // Total of the counted players' PPG — a team short a player at the
        // spot just has nothing to add for the empty one.
        score: players.reduce((a, p) => a + p.value, 0),
        players,
      });
    }
    posRows.sort((a, b) => b.score - a.score);
    posRows.forEach((r, i) => (r.rank = i + 1));
    return {
      key: def.key,
      label: def.label,
      pos: def.pos,
      count: def.count,
      rows: posRows,
    };
  });

  return { year, preseason, minGames, groups };
}

/**
 * Power rankings: sum of a team's 3 most recent game scores, plus half of the
 * 4th and 5th most recent. Uses all played games (regular season + playoffs).
 * `change` compares the current ranking to the ranking as of the prior week.
 */
export const getPowerRankings = cached(getPowerRankingsImpl, "getPowerRankings");
async function getPowerRankingsImpl(year: number): Promise<PowerRow[]> {
  const [teams, matchups] = await Promise.all([getTeams(year), getMatchups(year)]);
  const teamById = new Map<number, Team>(teams.map((t) => [t.id, t]));

  const byTeam = new Map<number, { week: number; score: number }[]>();
  const push = (tid: number, week: number, score: number) => {
    const arr = byTeam.get(tid) ?? [];
    arr.push({ week, score });
    byTeam.set(tid, arr);
  };
  let maxWeek = 0;
  for (const m of matchups) {
    if (!isPlayed(m)) continue;
    const hs = m.home_score ?? 0;
    const as = m.away_score ?? 0;
    push(m.home_team_id, m.week, hs);
    push(m.away_team_id, m.week, as);
    if (m.week > maxWeek) maxWeek = m.week;
  }

  const WEIGHTS = [1, 1, 1, 0.5, 0.5];
  // Ordered team ids by power, considering only games up to `cutoff`.
  const orderAt = (cutoff: number): number[] =>
    [...byTeam.entries()]
      .map(([tid, list]) => {
        const recent = list
          .filter((g) => g.week <= cutoff)
          .sort((a, b) => b.week - a.week)
          .slice(0, 5);
        const power = recent.reduce(
          (sum, g, i) => sum + g.score * (WEIGHTS[i] ?? 0),
          0,
        );
        return { tid, power, played: recent.length };
      })
      .filter((r) => r.played > 0)
      .sort((a, b) => b.power - a.power)
      .map((r) => r.tid);

  const current = orderAt(maxWeek);
  const prev = orderAt(maxWeek - 1);
  const prevRank = new Map<number, number>(prev.map((tid, i) => [tid, i + 1]));

  return current
    .map((tid, i) => {
      const rank = i + 1;
      const pr = prevRank.get(tid);
      return {
        rank,
        team: teamById.get(tid)!,
        change: pr == null ? null : pr - rank,
      };
    })
    .filter((r) => r.team);
}

export type DivisionStandings = { name: string; standings: Standing[] };

/** Regular-season standings for a year, split into the league's divisions
 *  (from league-config), each re-ranked within its division. */
export const getDivisionStandings = cached(
  getDivisionStandingsImpl,
  "getDivisionStandings",
);
async function getDivisionStandingsImpl(
  year: number,
): Promise<DivisionStandings[]> {
  const divs = divisionsFor(year);
  if (divs.length === 0) return [];
  const [teams, matchups] = await Promise.all([
    getTeams(year),
    getMatchups(year),
  ]);
  const all = buildStandings(teams, matchups); // overall, sorted
  return divs.map((d) => ({
    name: d.name,
    standings: all
      .filter((s) => d.espnIds.includes(s.team.espn_id))
      .map((s, i) => ({ ...s, rank: i + 1 })),
  }));
}

/** Manual preseason power rankings for a year, built from the hand-entered
 *  espn_id order in league-config. Empty if none configured. */
export const getPreseasonPowerRankings = cached(
  getPreseasonPowerRankingsImpl,
  "getPreseasonPowerRankings",
);
async function getPreseasonPowerRankingsImpl(
  year: number,
): Promise<PowerRow[]> {
  const order = preseasonPowerRankings(year);
  if (order.length === 0) return [];
  const teams = await getTeams(year);
  const byEspn = new Map<number, Team>(teams.map((t) => [t.espn_id, t]));
  const rows: PowerRow[] = [];
  order.forEach((espnId, i) => {
    const team = byEspn.get(espnId);
    if (team) rows.push({ rank: i + 1, team, change: null });
  });
  return rows;
}

/**
 * Power rankings for the homepage. Uses the most recent season that has played
 * games; if the newest season hasn't started, it uses the hand-entered
 * preseason rankings for that season (league-config) before falling back to the
 * latest completed season.
 */
export const getLatestPowerRankings = cached(
  getLatestPowerRankingsImpl,
  "getLatestPowerRankings",
);
async function getLatestPowerRankingsImpl(): Promise<{
  year: number;
  rows: PowerRow[];
  preseason: boolean;
}> {
  const seasons = await getSeasons(); // newest first
  for (const s of seasons) {
    const rows = await getPowerRankings(s.year);
    if (rows.length > 0) return { year: s.year, rows, preseason: false };
    const manual = await getPreseasonPowerRankings(s.year);
    if (manual.length > 0) return { year: s.year, rows: manual, preseason: true };
  }
  return { year: seasons[0]?.year ?? 0, rows: [], preseason: false };
}

export type FranchiseSeason = {
  year: number;
  name: string;
  owner: string;
  teamId: number;
  rank: number;
  teamCount: number;
  wins: number;
  losses: number;
  ties: number;
  pointsFor: number;
  pointsAgainst: number;
  isChampion: boolean;
};

export type Franchise = {
  espnId: number;
  latestName: string;
  owner: string;
  seasons: FranchiseSeason[]; // newest first
};

/** All teams from the most recent season — the franchise roster shown on /teams. */
export const getCurrentFranchises = cached(
  getCurrentFranchisesImpl,
  "getCurrentFranchises",
);
async function getCurrentFranchisesImpl(): Promise<Team[]> {
  const seasons = await getSeasons();
  if (seasons.length === 0) return [];
  const teams = await getTeams(seasons[0].year);
  return [...teams].sort((a, b) => a.espn_id - b.espn_id);
}

export type FranchiseSummary = {
  espnId: number;
  latestName: string;
  owner: string;
  seasonsPlayed: number;
  titles: number;
  latest: {
    year: number;
    record: string;
    rank: number;
    teamCount: number;
    pointsFor: number;
  } | null;
};

/**
 * Light per-franchise stats for everyone in the most recent season, computed in
 * a single pass over all seasons (one teams + one matchups query per year).
 */
export const getFranchiseSummaries = cached(
  getFranchiseSummariesImpl,
  "getFranchiseSummaries",
);
async function getFranchiseSummariesImpl(): Promise<FranchiseSummary[]> {
  const seasons = await getSeasons();
  if (seasons.length === 0) return [];

  const perYear = await Promise.all(
    seasons.map(async (s) => {
      const [teams, matchups] = await Promise.all([
        getTeams(s.year),
        getMatchups(s.year),
      ]);
      return { year: s.year, standings: buildStandings(teams, matchups) };
    }),
  );

  const latestYear = Math.max(...seasons.map((s) => s.year));
  const byEspn = new Map<number, FranchiseSummary>();

  for (const { year, standings } of perYear) {
    for (const st of standings) {
      const espnId = st.team.espn_id;
      let f = byEspn.get(espnId);
      if (!f) {
        f = {
          espnId,
          latestName: st.team.name,
          owner: st.team.owner,
          seasonsPlayed: 0,
          titles: 0,
          latest: null,
        };
        byEspn.set(espnId, f);
      }
      f.seasonsPlayed++;
      if (year === latestYear) {
        f.latestName = st.team.name;
        f.owner = st.team.owner;
        f.latest = {
          year,
          record: `${st.wins}-${st.losses}${st.ties ? `-${st.ties}` : ""}`,
          rank:
            finalPlacement(st.team.espn_id, year) ??
            (gamesPlayed(st) > 0 ? st.rank : 0),
          teamCount: standings.length,
          pointsFor: st.pointsFor,
        };
      }
    }
  }

  for (const f of byEspn.values()) {
    f.titles = championshipsFor(f.espnId);
  }

  return [...byEspn.values()].sort((a, b) => a.espnId - b.espnId);
}

/** One franchise (by espn_id) with its per-season record across all years. */
export const getFranchise = cached(getFranchiseImpl, "getFranchise");
async function getFranchiseImpl(espnId: number): Promise<Franchise | null> {
  const { data: rows } = await supabase
    .from("teams")
    .select("id, espn_id, year, name, owner")
    .eq("espn_id", espnId)
    .order("year", { ascending: false });

  const teamRows = (rows as Team[]) ?? [];
  if (teamRows.length === 0) return null;

  const seasons: FranchiseSeason[] = [];
  for (const row of teamRows) {
    const [yearTeams, matchups] = await Promise.all([
      getTeams(row.year),
      getMatchups(row.year),
    ]);
    const standings = buildStandings(yearTeams, matchups);
    const mine = standings.find((s) => s.team.id === row.id);
    seasons.push({
      year: row.year,
      name: row.name,
      owner: row.owner,
      teamId: row.id,
      rank:
        finalPlacement(espnId, row.year) ??
        (mine && gamesPlayed(mine) > 0 ? mine.rank : 0),
      teamCount: standings.length,
      wins: mine?.wins ?? 0,
      losses: mine?.losses ?? 0,
      ties: mine?.ties ?? 0,
      pointsFor: mine?.pointsFor ?? 0,
      pointsAgainst: mine?.pointsAgainst ?? 0,
      isChampion: isChampion(espnId, row.year),
    });
  }

  return {
    espnId,
    latestName: teamRows[0].name,
    owner: teamRows[0].owner,
    seasons,
  };
}

export type HeadToHeadRow = {
  opponentEspnId: number;
  opponentName: string; // most recent name
  wins: number;
  losses: number;
  ties: number;
  games: number;
  winPct: number; // 0-1
};

export type FranchiseHeadToHead = {
  overall: { wins: number; losses: number; ties: number };
  opponents: HeadToHeadRow[]; // best win% first
};

/**
 * Lifetime head-to-head record for a franchise vs every other franchise, keyed
 * by espn_id so it follows a team across name changes. Counts EVERY played game
 * (regular season + playoffs), so this is a true lifetime series record and will
 * run ahead of the regular-season-only "Overall record" in Career totals.
 */
export const getFranchiseHeadToHead = cached(
  getFranchiseHeadToHeadImpl,
  "getFranchiseHeadToHead",
);
async function getFranchiseHeadToHeadImpl(
  espnId: number,
): Promise<FranchiseHeadToHead> {
  const seasons = await getSeasons(); // newest first
  if (seasons.length === 0) {
    return { overall: { wins: 0, losses: 0, ties: 0 }, opponents: [] };
  }

  const perYear = await Promise.all(
    seasons.map(async (s) => {
      const [teams, matchups] = await Promise.all([
        getTeams(s.year),
        getMatchups(s.year),
      ]);
      return { teams, matchups };
    }),
  );

  // opponent espn_id -> record; and the most recent name we've seen per franchise
  const h2h = new Map<number, { wins: number; losses: number; ties: number }>();
  const latestName = new Map<number, string>();

  for (const { teams, matchups } of perYear) {
    const espnByTeamId = new Map<number, number>(
      teams.map((t) => [t.id, t.espn_id]),
    );
    // perYear is newest-first, so the first name seen for a franchise is latest.
    for (const t of teams) {
      if (!latestName.has(t.espn_id)) latestName.set(t.espn_id, t.name.trim());
    }

    for (const m of matchups) {
      if (!isPlayed(m)) continue; // lifetime: regular season + playoffs
      const homeEspn = espnByTeamId.get(m.home_team_id);
      const awayEspn = espnByTeamId.get(m.away_team_id);
      if (homeEspn == null || awayEspn == null) continue;

      let side: "home" | "away" | null = null;
      if (homeEspn === espnId) side = "home";
      else if (awayEspn === espnId) side = "away";
      if (!side) continue;

      const oppEspn = side === "home" ? awayEspn : homeEspn;
      const myScore = side === "home" ? m.home_score ?? 0 : m.away_score ?? 0;
      const oppScore = side === "home" ? m.away_score ?? 0 : m.home_score ?? 0;

      let rec = h2h.get(oppEspn);
      if (!rec) {
        rec = { wins: 0, losses: 0, ties: 0 };
        h2h.set(oppEspn, rec);
      }
      if (myScore > oppScore) rec.wins++;
      else if (myScore < oppScore) rec.losses++;
      else rec.ties++;
    }
  }

  const overall = { wins: 0, losses: 0, ties: 0 };
  const opponents: HeadToHeadRow[] = [...h2h.entries()].map(([oppEspn, rec]) => {
    overall.wins += rec.wins;
    overall.losses += rec.losses;
    overall.ties += rec.ties;
    const games = rec.wins + rec.losses + rec.ties;
    return {
      opponentEspnId: oppEspn,
      opponentName: latestName.get(oppEspn) ?? `Team ${oppEspn}`,
      wins: rec.wins,
      losses: rec.losses,
      ties: rec.ties,
      games,
      winPct: games ? (rec.wins + rec.ties * 0.5) / games : 0,
    };
  });

  opponents.sort(
    (a, b) => b.winPct - a.winPct || b.games - a.games || b.wins - a.wins,
  );

  return { overall, opponents };
}

export type RosterPlayer = {
  name: string;
  position: string;
  points: number;
  weeks: number;
  endedOnTeam: boolean; // on ESPN's roster now (live season) or at season's end
};

export type FranchiseRoster = {
  byYear: { year: number; players: RosterPlayer[] }[]; // newest first
  topScorers: { name: string; points: number }[]; // top 3 across all years
};

/**
 * Roster + scoring for a franchise. player_slots link to matchups by
 * (matchup_id, team_side), so we map each of the team's matchups to the side it
 * played, keep only those slots, and aggregate points per player.
 */
export const getFranchiseRoster = cached(
  getFranchiseRosterImpl,
  "getFranchiseRoster",
);
async function getFranchiseRosterImpl(
  espnId: number,
): Promise<FranchiseRoster> {
  const { data: teamRowsRaw } = await supabase
    .from("teams")
    .select("id, year")
    .eq("espn_id", espnId);
  const teamRows = (teamRowsRaw as { id: number; year: number }[]) ?? [];
  if (teamRows.length === 0) return { byYear: [], topScorers: [] };

  const teamIds = teamRows.map((t) => t.id);
  const idList = teamIds.join(",");

  type RosterMatchupRow = Pick<
    Matchup,
    "id" | "year" | "week" | "home_team_id" | "away_team_id"
  >;
  const [{ data: msRaw }, { data: rosterRaw }] = await Promise.all([
    supabase
      .from("matchups")
      .select("id, year, week, home_team_id, away_team_id")
      .or(`home_team_id.in.(${idList}),away_team_id.in.(${idList})`),
    // Who is on the team now (or was at the end of a past season), per ESPN.
    supabase
      .from("rosters")
      .select("year, player_name, position")
      .eq("espn_id", espnId),
  ]);
  const matchups = (msRaw as RosterMatchupRow[] | null) ?? [];
  if (matchups.length === 0) return { byYear: [], topScorers: [] };
  const espnRoster = new Map<number, Map<string, string>>(); // year -> name -> pos
  for (const r of (rosterRaw ?? []) as {
    year: number;
    player_name: string;
    position: string | null;
  }[]) {
    let m = espnRoster.get(r.year);
    if (!m) espnRoster.set(r.year, (m = new Map()));
    m.set(r.player_name, r.position ?? "");
  }

  const idSet = new Set(teamIds);
  const matchupInfo = new Map<
    number,
    { year: number; week: number; side: "home" | "away" }
  >();
  for (const m of matchups) {
    const side = idSet.has(m.home_team_id) ? "home" : "away";
    matchupInfo.set(m.id, { year: m.year, week: m.week, side });
  }

  type SlotQ = {
    matchup_id: number;
    team_side: "home" | "away";
    player_name: string;
    points: number | null;
    position: string | null;
    is_bench: boolean | null;
  };
  // Chunk by matchup id to stay under the 1000-row response cap.
  const slots: SlotQ[] = [];
  const mIds = [...matchupInfo.keys()];
  const mIdChunks: number[][] = [];
  for (let i = 0; i < mIds.length; i += 20)
    mIdChunks.push(mIds.slice(i, i + 20));
  const mIdResults = await Promise.all(
    mIdChunks.map((chunk) =>
      supabase
        .from("player_slots")
        .select("matchup_id, team_side, player_name, points, position, is_bench")
        .in("matchup_id", chunk),
    ),
  );
  for (const { data } of mIdResults) if (data) slots.push(...(data as SlotQ[]));

  // Only our team's slots.
  const ourSlots = slots.filter((s) => {
    const info = matchupInfo.get(s.matchup_id);
    return info && s.team_side === info.side;
  });

  // year -> player -> aggregate. `rostered` counts any appearance (incl. bench)
  // so the whole roster shows; `points`/`weeks` count only started games.
  const byYearMap = new Map<
    number,
    Map<
      string,
      { points: number; weeks: number; rostered: number; posCounts: Map<string, number> }
    >
  >();
  const totalByPlayer = new Map<string, number>();

  for (const s of ourSlots) {
    const info = matchupInfo.get(s.matchup_id)!;
    let yearMap = byYearMap.get(info.year);
    if (!yearMap) {
      yearMap = new Map();
      byYearMap.set(info.year, yearMap);
    }
    let p = yearMap.get(s.player_name);
    if (!p) {
      p = { points: 0, weeks: 0, rostered: 0, posCounts: new Map() };
      yearMap.set(s.player_name, p);
    }
    p.rostered += 1;
    if (s.position) p.posCounts.set(s.position, (p.posCounts.get(s.position) ?? 0) + 1);
    if (!s.is_bench) {
      const pts = Number(s.points ?? 0); // benched points didn't score for the team
      p.points += pts;
      p.weeks += 1;
      totalByPlayer.set(
        s.player_name,
        (totalByPlayer.get(s.player_name) ?? 0) + pts,
      );
    }
  }
  // Someone on the roster who hasn't been in one of its lineups yet (added
  // while the team had no game, e.g. a playoff bye) still belongs on it.
  for (const [year, names] of espnRoster) {
    const yearMap = byYearMap.get(year);
    if (!yearMap) continue;
    for (const [name, pos] of names)
      if (!yearMap.has(name))
        yearMap.set(name, {
          points: 0,
          weeks: 0,
          rostered: 0,
          posCounts: new Map(pos ? [[pos, 1]] : []),
        });
  }

  const byYear = [...byYearMap.entries()]
    .sort((a, b) => b[0] - a[0])
    .map(([year, players]) => ({
      year,
      players: [...players.entries()]
        .map(([name, agg]) => {
          let position = "";
          let best = 0;
          for (const [pos, count] of agg.posCounts) {
            if (count > best) {
              best = count;
              position = pos;
            }
          }
          return {
            name,
            position,
            points: agg.points,
            weeks: agg.weeks,
            endedOnTeam: espnRoster.get(year)?.has(name) ?? false,
          };
        })
        // Show the whole roster (everyone who appeared), scorers first.
        .sort((a, b) => b.points - a.points || a.name.localeCompare(b.name)),
    }));

  const topScorers = [...totalByPlayer.entries()]
    .map(([name, points]) => ({ name, points }))
    .filter((p) => p.points > 0)
    .sort((a, b) => b.points - a.points)
    .slice(0, 3);

  return { byYear, topScorers };
}

export type UpcomingMatch = {
  matchupId: number;
  week: number;
  isHome: boolean;
  opponent: Team | null;
  /** The week is over and this is a settled result. */
  played: boolean;
  /** Scoring right now: real points on the board, but the week isn't done, so
   *  this is shown live and left out of the record. */
  live: boolean;
  teamScore: number;
  oppScore: number;
  teamProjected: number | null;
  oppProjected: number | null;
};

export type TeamHome = {
  year: number;
  team: Team;
  record: string;
  rank: number | null;
  teamCount: number;
  upcoming: UpcomingMatch[]; // next unplayed matchups (chronological)
  lastResult: UpcomingMatch | null; // most recent played matchup
};

/**
 * Personalized homepage data for one franchise in the current (active) season:
 * their record, upcoming matchups, and last result.
 */
export const getTeamHome = cached(getTeamHomeImpl, "getTeamHome");
async function getTeamHomeImpl(espnId: number): Promise<TeamHome | null> {
  const seasons = await getSeasons(); // newest first
  const active = seasons.find((s) => s.is_active) ?? seasons[0];
  if (!active) return null;
  const year = active.year;

  const [teams, mRes] = await Promise.all([
    getTeams(year),
    supabase
      .from("matchups")
      .select(
        "id, year, week, home_team_id, away_team_id, home_score, away_score, home_projected, away_projected",
      )
      .eq("year", year)
      .order("week", { ascending: true }),
  ]);
  const team = teams.find((t) => t.espn_id === espnId);
  if (!team) return null;
  const teamById = new Map<number, Team>(teams.map((t) => [t.id, t]));

  type MRow = {
    id: number;
    year: number;
    week: number;
    home_team_id: number;
    away_team_id: number;
    home_score: number | null;
    away_score: number | null;
    home_projected: number | null;
    away_projected: number | null;
    final: boolean;
  };
  const liveFrom = firstUnfinishedWeek(active);
  const rows = ((mRes.data ?? []) as Omit<MRow, "final">[]).map((m) => ({
    ...m,
    final: m.week < liveFrom,
  }));

  const st = buildStandings(teams, rows as unknown as Matchup[]);
  const mine = st.find((s) => s.team.id === team.id) ?? null;
  const record = mine
    ? `${mine.wins}-${mine.losses}${mine.ties ? `-${mine.ties}` : ""}`
    : "0-0";

  const toUM = (m: MRow): UpcomingMatch => {
    const isHome = m.home_team_id === team.id;
    const oppId = isHome ? m.away_team_id : m.home_team_id;
    const hs = Number(m.home_score ?? 0);
    const as = Number(m.away_score ?? 0);
    const scoring = hs !== 0 || as !== 0;
    return {
      matchupId: m.id,
      week: m.week,
      isHome,
      opponent: teamById.get(oppId) ?? null,
      played: m.final && scoring,
      live: !m.final && scoring,
      teamScore: isHome ? hs : as,
      oppScore: isHome ? as : hs,
      teamProjected:
        (isHome ? m.home_projected : m.away_projected) == null
          ? null
          : Number(isHome ? m.home_projected : m.away_projected),
      oppProjected:
        (isHome ? m.away_projected : m.home_projected) == null
          ? null
          : Number(isHome ? m.away_projected : m.home_projected),
    };
  };

  const myMatchups = rows
    .filter((m) => m.home_team_id === team.id || m.away_team_id === team.id)
    .map(toUM);
  const upcoming = myMatchups.filter((m) => !m.played).slice(0, 3);
  // (a live week sorts into `upcoming` — it has no settled result yet)
  const played = myMatchups.filter((m) => m.played);
  const lastResult = played.length ? played[played.length - 1] : null;

  return {
    year,
    team,
    record,
    rank: mine && gamesPlayed(mine) > 0 ? mine.rank : null,
    teamCount: teams.length,
    upcoming,
    lastResult,
  };
}

// ---------------------------------------------------------------------------
// Trades: synced daily from ESPN's activity feed (current season only).
// ---------------------------------------------------------------------------

export type TradePlayer = {
  name: string;
  position: string | null;
  proTeam: string | null;
  /** Finished weeks since the trade that the receiving team rostered him. */
  weeks: number;
  /** Points he scored for the receiving team in its starting lineup. */
  startedPts: number;
  /** Points he scored for the receiving team, bench included. */
  totalPts: number;
  /** Points over replacement: each started week's points minus what the
   *  team's best healthy backup for that lineup slot scored (or, with no such
   *  backup, his position's waiver replacement level). Bench weeks count 0 —
   *  he displaced nobody. */
  value: number;
  /** Who each start was measured against, grouped; name null = waiver level. */
  vs: { name: string | null; weeks: number }[];
  /** Week-by-week starts behind `value`. */
  starts: { week: number; pts: number; vsName: string | null; vsPts: number }[];
  /** The team that gave him up. */
  fromEspnId: number;
  /** What losing him cost that team: in each week he started for his new
   *  team, his points minus the giving team's own best healthy backup for
   *  that slot (or waiver level). Positive = they missed him. */
  lost: number;
  lostVs: { name: string | null; weeks: number }[];
  lostStarts: { week: number; pts: number; vsName: string | null; vsPts: number }[];
};

export type TradeSide = {
  team: { name: string; espnId: number };
  /** Players this team received. */
  receives: TradePlayer[];
  /** Points over replacement this side got from the players it received. */
  gainedPts: number;
  /** What losing the players it sent away cost it, over its own backups. */
  gavePts: number;
  /** gainedPts − gavePts: how much the trade has helped (+) or hurt (−). */
  net: number;
  /** The same net in raw starter points, with no replacement adjustment. */
  rawNet: number;
};

export type Trade = {
  id: string;
  tradedAt: string;
  /** First fantasy week the trade could affect. */
  firstWeek: number;
  /** Finished weeks played since the trade; 0 means it's too early to judge. */
  weeksSince: number;
  sides: TradeSide[];
};

export type TradeScore = {
  team: { name: string; espnId: number };
  trades: number;
  gainedPts: number;
  gavePts: number;
  net: number;
  rawNet: number;
};

export type TradesData = {
  trades: Trade[];
  /** Every team that traded, by net trade points, best first. */
  scoreboard: TradeScore[];
  /** Replacement level (points per game) by position. */
  replacement: Record<string, number>;
};

const round1 = (n: number) => Math.round(n * 10) / 10;

/** How many of the best free agents at a position define its replacement level. */
const REPLACEMENT_POOL = 3;

/** Finished weeks a free agent must have played in, counting back from the
 *  latest, to count as a healthy pickup. Three so a bye week doesn't hide one. */
const RECENT_FA_WEEKS = 3;

/** Replacement level per position: what a team could realistically pick up
 *  instead. It's the average season points per game (every NFL game he played,
 *  rostered or not) of the REPLACEMENT_POOL best players at the position who
 *  are on no fantasy roster now and have played as a free agent in the last
 *  few finished weeks. Two filters keep the bar honest:
 *  - He needs about half the weeks played, so one big game can't set it.
 *  - He has to be playing, so an injured star who got dropped doesn't count.
 *
 *  This used to average only the weeks each player spent on waivers. Players
 *  tend to get picked up right after a big week, so those averages ran high:
 *  in 2026 week 12 a waiver QB rated 20.7 and a kicker 13.3, better than most
 *  starters. */
async function replacementLevels(
  year: number,
  lastFinalWeek: number,
): Promise<Record<string, number>> {
  if (lastFinalWeek < 1) return {};
  const minGames = Math.max(1, Math.ceil(lastFinalWeek / 2));
  const recentWeeks = Array.from(
    { length: Math.min(RECENT_FA_WEEKS, lastFinalWeek) },
    (_, i) => lastFinalWeek - i,
  );
  const [rosteredRes, seasonRes, ...recent] = await Promise.all([
    supabase.from("rosters").select("player_name").eq("year", year),
    supabase
      .from("player_season")
      .select("player_name, position, total_points, games")
      .eq("year", year)
      .gte("games", minGames),
    // One request per week keeps each response under the 1000-row cap.
    ...recentWeeks.map((w) =>
      supabase
        .from("free_agent_week")
        .select("player_name")
        .eq("year", year)
        .eq("week", w),
    ),
  ]);
  const rostered = new Set(
    ((rosteredRes.data ?? []) as { player_name: string }[]).map((r) => r.player_name),
  );
  // Without roster data every player would look available.
  if (rostered.size === 0) return {};
  const playing = new Set(
    recent.flatMap(({ data }) =>
      ((data ?? []) as { player_name: string }[]).map((r) => r.player_name),
    ),
  );

  const ppgByPos = new Map<string, number[]>();
  for (const r of (seasonRes.data ?? []) as {
    player_name: string;
    position: string | null;
    total_points: number | null;
    games: number;
  }[]) {
    if (!r.position || rostered.has(r.player_name) || !playing.has(r.player_name)) continue;
    const arr = ppgByPos.get(r.position) ?? [];
    arr.push(Number(r.total_points ?? 0) / r.games);
    ppgByPos.set(r.position, arr);
  }
  const out: Record<string, number> = {};
  for (const [pos, ppgs] of ppgByPos) {
    const top = ppgs.sort((a, b) => b - a).slice(0, REPLACEMENT_POOL);
    out[pos] = round1(top.reduce((a, b) => a + b, 0) / top.length);
  }
  return out;
}

/** A season's trades, newest first, each split into what every team received
 *  and scored on how much it has helped or hurt each side so far.
 *
 *  A player counts for the team that received him only in finished weeks from
 *  the trade on, only while that team actually rostered him (box-score data, so
 *  a later drop or re-trade ends his run), and only until his next trade.
 *
 *  The headline measure is points over replacement: for each week he started,
 *  his points minus what the team would otherwise have started there — its
 *  highest-scoring bench player eligible for that lineup slot, skipping
 *  players on bye, injured, on IR or who didn't play, and skipping anyone the
 *  team got in the same trade (they wouldn't be there without it). Each backup
 *  can stand in for only one starter a week. With no such backup the
 *  position's waiver replacement level is used (see replacementLevels).
 *
 *  The giving side is measured the same way against its own bench: in each
 *  week a traded-away player started for his new team, the giver lost his
 *  points minus its best healthy backup for that slot that week (players it
 *  got back in the same trade don't count — they're its gain). Because each
 *  side is measured against its own depth, one side's gain isn't the other's
 *  loss. A side's net is what it gained minus what it lost; raw starter points
 *  (zero-sum) are kept alongside for reference. */
export const getTrades = cached(getTradesImpl, "getTrades-v6");
async function getTradesImpl(year: number): Promise<TradesData> {
  const [{ data }, teams, matchups] = await Promise.all([
    supabase
      .from("trade_players")
      .select(
        "trade_id, traded_at, player_name, position, pro_team, from_espn_id, to_espn_id",
      )
      .eq("year", year)
      .order("traded_at", { ascending: false }),
    getTeams(year),
    getMatchups(year),
  ]);
  type Row = {
    trade_id: string;
    traded_at: string;
    player_name: string;
    position: string | null;
    pro_team: string | null;
    from_espn_id: number;
    to_espn_id: number;
  };
  const rows = (data ?? []) as Row[];
  const nameByEspn = new Map(teams.map((t) => [t.espn_id, t.name.trim()]));
  const espnByTeamId = new Map(teams.map((t) => [t.id, t.espn_id]));
  const teamRef = (espnId: number) => ({
    espnId,
    name: nameByEspn.get(espnId) ?? `Team ${espnId}`,
  });

  // Finished weeks only — the live week's points are partial.
  const finals = matchups.filter((m) => m.final);
  const lastFinalWeek = finals.reduce((a, m) => Math.max(a, m.week), 0);
  const matchupById = new Map(finals.map((m) => [m.id, m]));

  // Each traded player's box-score lines in finished weeks, keyed by
  // player → team (espn_id) → week.
  type Line = { pts: number; started: boolean; slot: string };
  const lines = new Map<string, Map<number, Map<number, Line>>>();
  const names = [...new Set(rows.map((r) => r.player_name))];
  let replacement: Record<string, number> = {};
  if (names.length > 0 && finals.length > 0) {
    const [{ data: slots }, repl] = await Promise.all([
      supabase
        .from("player_slots")
        .select("matchup_id, team_side, player_name, points, is_bench, slot")
        .in("player_name", names)
        .in("matchup_id", finals.map((m) => m.id)),
      replacementLevels(year, lastFinalWeek),
    ]);
    replacement = repl;
    for (const s of (slots ?? []) as {
      matchup_id: number;
      team_side: "home" | "away";
      player_name: string;
      points: number | null;
      is_bench: boolean | null;
      slot: string;
    }[]) {
      const m = matchupById.get(s.matchup_id);
      if (!m) continue;
      const espnId = espnByTeamId.get(
        s.team_side === "home" ? m.home_team_id : m.away_team_id,
      );
      if (espnId == null) continue;
      let byTeam = lines.get(s.player_name);
      if (!byTeam) lines.set(s.player_name, (byTeam = new Map()));
      let byWeek = byTeam.get(espnId);
      if (!byWeek) byTeam.set(espnId, (byWeek = new Map()));
      byWeek.set(m.week, {
        pts: Number(s.points ?? 0),
        started: !s.is_bench,
        slot: s.slot,
      });
    }
  }

  // A player's run with his new team ends at his next trade, if any.
  const tradeWeeksByPlayer = new Map<string, number[]>();
  for (const r of rows) {
    const arr = tradeWeeksByPlayer.get(r.player_name) ?? [];
    arr.push(firstWeekAfter(r.traded_at, year));
    tradeWeeksByPlayer.set(r.player_name, arr);
  }

  // Each trade row's run with its new team: the finished weeks it counts for.
  const stintWeeks = rows.map((r) => {
    const firstWeek = firstWeekAfter(r.traded_at, year);
    const endWeek =
      (tradeWeeksByPlayer.get(r.player_name) ?? [])
        .filter((w) => w > firstWeek)
        .sort((a, b) => a - b)[0] ?? Number.POSITIVE_INFINITY;
    return [...(lines.get(r.player_name)?.get(r.to_espn_id) ?? [])]
      .filter(([week]) => week >= firstWeek && week < endWeek)
      .sort((a, b) => a[0] - b[0]);
  });

  // Players each team got in each trade — never a backup for each other.
  const receivedIn = new Map<string, Set<string>>(); // `${trade}:${espn}`
  for (const r of rows) {
    const k = `${r.trade_id}:${r.to_espn_id}`;
    const set = receivedIn.get(k) ?? new Set<string>();
    set.add(r.player_name);
    receivedIn.set(k, set);
  }

  // Every start by a traded player, grouped by team-week so backups can be
  // shared out (one backup covers one starter).
  type Start = {
    week: number;
    line: Line;
    position: string | null;
    exclude: Set<string>;
    vsName: string | null;
    vsPts: number;
  };
  // The same starts again from the giving team's side: the hole his
  // departure left in its lineup, filled from its own bench.
  const startsByRow: Start[][] = rows.map(() => []);
  const lostByRow: Start[][] = rows.map(() => []);
  const startsByTeamWeek = new Map<string, Start[]>(); // `${espn}:${week}`
  const lostByTeamWeek = new Map<string, Start[]>();
  const add = (m: Map<string, Start[]>, k: string, st: Start) =>
    m.set(k, [...(m.get(k) ?? []), st]);
  rows.forEach((r, i) => {
    for (const [week, line] of stintWeeks[i]) {
      if (!line.started) continue;
      const base = { week, line, position: r.position, vsName: null, vsPts: 0 };
      const st: Start = {
        ...base,
        exclude: receivedIn.get(`${r.trade_id}:${r.to_espn_id}`) ?? new Set(),
      };
      const lost: Start = {
        ...base,
        exclude: receivedIn.get(`${r.trade_id}:${r.from_espn_id}`) ?? new Set(),
      };
      startsByRow[i].push(st);
      lostByRow[i].push(lost);
      add(startsByTeamWeek, `${r.to_espn_id}:${week}`, st);
      add(lostByTeamWeek, `${r.from_espn_id}:${week}`, lost);
    }
  });
  const needsBench = (k: string) =>
    startsByTeamWeek.has(k) || lostByTeamWeek.has(k);

  // Healthy bench players for those team-weeks.
  type Backup = { name: string; pts: number; eligible: string[] };
  const benchByTeamWeek = new Map<string, Backup[]>();
  const neededIds = finals
    .filter((m) =>
      [m.home_team_id, m.away_team_id].some((id) =>
        needsBench(`${espnByTeamId.get(id)}:${m.week}`),
      ),
    )
    .map((m) => m.id);
  const CHUNK = 20;
  const benchResults = await Promise.all(
    Array.from({ length: Math.ceil(neededIds.length / CHUNK) }, (_, i) =>
      supabase
        .from("player_slots")
        .select(
          "matchup_id, team_side, player_name, points, slot, is_bye, is_injured, eligible_slots, stats",
        )
        .eq("is_bench", true)
        .in("matchup_id", neededIds.slice(i * CHUNK, (i + 1) * CHUNK)),
    ),
  );
  for (const { data: bench } of benchResults)
    for (const b of (bench ?? []) as {
      matchup_id: number;
      team_side: "home" | "away";
      player_name: string;
      points: number | null;
      slot: string;
      is_bye: boolean | null;
      is_injured: boolean | null;
      eligible_slots: string[] | null;
      stats: Record<string, unknown> | null;
    }[]) {
      const pts = Number(b.points ?? 0);
      // 0 points and an empty stat line: he was inactive, not just quiet.
      const didNotPlay = pts === 0 && Object.keys(b.stats ?? {}).length === 0;
      if (b.slot === "IR" || b.is_bye || b.is_injured || didNotPlay) continue;
      const m = matchupById.get(b.matchup_id);
      if (!m) continue;
      const espnId = espnByTeamId.get(
        b.team_side === "home" ? m.home_team_id : m.away_team_id,
      );
      const k = `${espnId}:${m.week}`;
      if (!needsBench(k)) continue;
      benchByTeamWeek.set(k, [
        ...(benchByTeamWeek.get(k) ?? []),
        { name: b.player_name, pts, eligible: b.eligible_slots ?? [] },
      ]);
    }

  // Hand each start its best available backup; the most constrained starts
  // pick first so a flex-eligible backup isn't spent where another would do.
  // Gains and losses are separate what-ifs, so each gets the whole bench.
  for (const [k, starts] of [...startsByTeamWeek, ...lostByTeamWeek]) {
    const bench = (benchByTeamWeek.get(k) ?? []).sort((a, b) => b.pts - a.pts);
    const used = new Set<string>();
    const options = (st: Start) =>
      bench.filter(
        (b) =>
          !used.has(b.name) &&
          !st.exclude.has(b.name) &&
          b.eligible.includes(st.line.slot),
      );
    for (const st of [...starts].sort(
      (a, b) => options(a).length - options(b).length,
    )) {
      const best = options(st)[0];
      if (best) {
        used.add(best.name);
        st.vsName = best.name;
        st.vsPts = best.pts;
      } else {
        st.vsPts = (st.position && replacement[st.position]) || 0;
      }
    }
  }

  const byTrade = new Map<string, Trade>();
  // What each player produced for his receiver in this trade — value over
  // replacement and raw starter points — keyed by the team that gave him up,
  // so the giving side's "gave" totals can be filled in afterwards.
  type Tally = { value: number; raw: number };
  const tally = (m: Map<number, Tally>, espnId: number) => {
    let t = m.get(espnId);
    if (!t) m.set(espnId, (t = { value: 0, raw: 0 }));
    return t;
  };
  const gotBy = new Map<string, Map<number, Tally>>(); // trade → to espn
  const sentBy = new Map<string, Map<number, Tally>>(); // trade → from espn
  const emptySide = (espnId: number): TradeSide => ({
    team: teamRef(espnId),
    receives: [],
    gainedPts: 0,
    gavePts: 0,
    net: 0,
    rawNet: 0,
  });
  rows.forEach((r, i) => {
    const firstWeek = firstWeekAfter(r.traded_at, year);
    let trade = byTrade.get(r.trade_id);
    if (!trade) {
      trade = {
        id: r.trade_id,
        tradedAt: r.traded_at,
        firstWeek,
        weeksSince: Math.max(0, lastFinalWeek - firstWeek + 1),
        sides: [],
      };
      byTrade.set(r.trade_id, trade);
      gotBy.set(r.trade_id, new Map());
      sentBy.set(r.trade_id, new Map());
    }
    let side = trade.sides.find((s) => s.team.espnId === r.to_espn_id);
    if (!side) {
      side = emptySide(r.to_espn_id);
      trade.sides.push(side);
    }

    const weeks = stintWeeks[i].length;
    const totalPts = stintWeeks[i].reduce((a, [, l]) => a + l.pts, 0);
    const starts = startsByRow[i];
    const startedPts = starts.reduce((a, st) => a + st.line.pts, 0);
    const value = starts.reduce((a, st) => a + st.line.pts - st.vsPts, 0);
    const lostStarts = lostByRow[i];
    const lost = lostStarts.reduce((a, st) => a + st.line.pts - st.vsPts, 0);
    const group = (xs: Start[]) => {
      const out: TradePlayer["vs"] = [];
      for (const st of xs) {
        const g = out.find((v) => v.name === st.vsName);
        if (g) g.weeks++;
        else out.push({ name: st.vsName, weeks: 1 });
      }
      return out;
    };
    const detail = (xs: Start[]) =>
      xs.map((st) => ({
        week: st.week,
        pts: round1(st.line.pts),
        vsName: st.vsName,
        vsPts: round1(st.vsPts),
      }));
    side.receives.push({
      name: r.player_name,
      position: r.position,
      proTeam: r.pro_team,
      weeks,
      startedPts: round1(startedPts),
      totalPts: round1(totalPts),
      value: round1(value),
      vs: group(starts),
      starts: detail(starts),
      fromEspnId: r.from_espn_id,
      lost: round1(lost),
      lostVs: group(lostStarts),
      lostStarts: detail(lostStarts),
    });
    const got = tally(gotBy.get(r.trade_id)!, r.to_espn_id);
    got.value += value;
    got.raw += startedPts;
    const sent = tally(sentBy.get(r.trade_id)!, r.from_espn_id);
    sent.value += lost;
    sent.raw += startedPts;
  });

  const trades = [...byTrade.values()];
  const score = new Map<number, TradeScore>();
  for (const t of trades) {
    const got = gotBy.get(t.id)!;
    const sent = sentBy.get(t.id)!;
    // A team that only gave players away still has a side in the result.
    for (const espnId of sent.keys())
      if (!t.sides.some((s) => s.team.espnId === espnId))
        t.sides.push(emptySide(espnId));
    for (const s of t.sides) {
      const g = got.get(s.team.espnId) ?? { value: 0, raw: 0 };
      const v = sent.get(s.team.espnId) ?? { value: 0, raw: 0 };
      s.gainedPts = round1(g.value);
      s.gavePts = round1(v.value);
      s.net = round1(g.value - v.value);
      s.rawNet = round1(g.raw - v.raw);

      let sc = score.get(s.team.espnId);
      if (!sc)
        score.set(
          s.team.espnId,
          (sc = {
            team: s.team,
            trades: 0,
            gainedPts: 0,
            gavePts: 0,
            net: 0,
            rawNet: 0,
          }),
        );
      sc.trades++;
      sc.gainedPts = round1(sc.gainedPts + s.gainedPts);
      sc.gavePts = round1(sc.gavePts + s.gavePts);
      sc.net = round1(sc.gainedPts - sc.gavePts);
      sc.rawNet = round1(sc.rawNet + s.rawNet);
    }
  }

  // Map keeps insertion order, and rows arrive newest first.
  return {
    trades,
    scoreboard: [...score.values()].sort((a, b) => b.net - a.net),
    replacement,
  };
}

// ---------------------------------------------------------------------------
// Trade calculator: everything the in-browser evaluator needs, in one payload.
// The evaluation itself (lineups, byes, win odds) runs client-side in
// src/lib/trade-calc.ts so trying out trades costs no server renders.
// ---------------------------------------------------------------------------

export type CalcPlayer = {
  name: string;
  position: string;
  proTeam: string | null;
  /** Lineup slots he can fill (ESPN eligible_slots, e.g. "RB", "RB/WR/TE"). */
  eligible: string[];
  /** Expected points per game for the rest of the season. */
  value: number;
  /** Season points per game in games he played, and how many games. */
  ppg: number | null;
  games: number;
  /** ESPN's projection for the current week (null on a bye or when out). */
  projected: number | null;
  byeWeek: number | null;
  injuryStatus: string | null;
};

export type CalcTeam = {
  espnId: number;
  name: string;
  players: CalcPlayer[];
};

export type TradeCalcData = {
  year: number;
  currentWeek: number;
  /** Rest-of-season weeks the calculator plays out (regular season only). */
  weeks: number[];
  /** Starting lineup slots, e.g. ["QB","RB","RB","WR","WR","TE","RB/WR/TE","D/ST","K"]. */
  lineup: string[];
  /** Max players outside IR (starters + bench). */
  rosterSize: number;
  teams: CalcTeam[];
  /** Remaining regular-season games, by franchise espn_id. */
  schedule: { week: number; home: number; away: number }[];
  /** Waiver-level points per game by position — the floor for any empty slot. */
  waiver: Record<string, number>;
  /** Standard deviation of a single team's weekly score this season. */
  scoreSd: number;
};

/** How many games ESPN's current projection is worth when blended with season
 *  points per game: a player with 3 games played is weighted half his own
 *  average, half the projection. */
const PROJECTION_WEIGHT_GAMES = 3;

const LINEUP_ORDER = ["QB", "RB", "WR", "TE", "RB/WR/TE", "D/ST", "K"];

export const getTradeCalcData = cached(getTradeCalcDataImpl, "getTradeCalcData-v2");
async function getTradeCalcDataImpl(): Promise<TradeCalcData | null> {
  const seasons = await getSeasons();
  const season = seasons.find((s) => s.is_active);
  if (!season) return null;
  const year = season.year;
  const currentWeek = season.current_week;

  const [teams, matchups, byesRes] = await Promise.all([
    getTeams(year),
    getMatchups(year),
    supabase.from("pro_team_byes").select("pro_team, bye_week").eq("year", year),
  ]);
  const espnByTeamId = new Map(teams.map((t) => [t.id, t.espn_id]));
  const byeByPro = new Map(
    ((byesRes.data ?? []) as { pro_team: string; bye_week: number }[]).map(
      (b) => [b.pro_team, b.bye_week],
    ),
  );

  // Rosters as of now: the current week's box scores.
  const current = matchups.filter((m) => m.week === currentWeek);
  if (current.length === 0) return null;
  const { data: rosterRows } = await supabase
    .from("player_slots")
    .select(
      "matchup_id, team_side, player_name, position, pro_team, slot, eligible_slots, projected, injury_status, is_bye",
    )
    .in("matchup_id", current.map((m) => m.id));
  type RosterRow = {
    matchup_id: number;
    team_side: "home" | "away";
    player_name: string;
    position: string | null;
    pro_team: string | null;
    slot: string;
    eligible_slots: string[] | null;
    projected: number | null;
    injury_status: string | null;
    is_bye: boolean | null;
  };
  const roster = (rosterRows ?? []) as RosterRow[];
  const matchupById = new Map(matchups.map((m) => [m.id, m]));
  const espnOf = (matchupId: number, side: "home" | "away") => {
    const m = matchupById.get(matchupId);
    if (!m) return undefined;
    return espnByTeamId.get(side === "home" ? m.home_team_id : m.away_team_id);
  };

  // Lineup shape and roster size, read off one team's current box score.
  const firstTeam = roster.filter(
    (r) => r.matchup_id === current[0].id && r.team_side === "home",
  );
  const lineup = firstTeam
    .filter((r) => r.slot !== "BE" && r.slot !== "IR")
    .map((r) => r.slot)
    .sort((a, b) => LINEUP_ORDER.indexOf(a) - LINEUP_ORDER.indexOf(b));
  const rosterSize = firstTeam.filter((r) => r.slot !== "IR").length;

  // Season points per game in games actually played, from rostered weeks
  // (player_slots) and waiver weeks (free_agent_week).
  const finals = matchups.filter((m) => m.final);
  const lastFinalWeek = finals.reduce((a, m) => Math.max(a, m.week), 0);
  const names = new Set(roster.map((r) => r.player_name));
  const finalWeeks = Array.from({ length: lastFinalWeek }, (_, i) => i + 1);
  const [slotWeeks, faWeeks, waiver] = await Promise.all([
    Promise.all(
      finalWeeks.map((w) =>
        supabase
          .from("player_slots")
          .select("player_name, points, is_bye, stats")
          .in(
            "matchup_id",
            finals.filter((m) => m.week === w).map((m) => m.id),
          ),
      ),
    ),
    Promise.all(
      finalWeeks.map((w) =>
        supabase
          .from("free_agent_week")
          .select("player_name, points")
          .eq("year", year)
          .eq("week", w),
      ),
    ),
    replacementLevels(year, lastFinalWeek),
  ]);
  const games = new Map<string, number[]>();
  const addGame = (name: string, pts: number) => {
    if (!names.has(name)) return;
    games.set(name, [...(games.get(name) ?? []), pts]);
  };
  for (const { data } of slotWeeks)
    for (const r of (data ?? []) as {
      player_name: string;
      points: number | null;
      is_bye: boolean | null;
      stats: Record<string, unknown> | null;
    }[]) {
      const pts = Number(r.points ?? 0);
      if (r.is_bye) continue;
      // 0 points and an empty stat line: inactive that week, not a real game.
      if (pts === 0 && Object.keys(r.stats ?? {}).length === 0) continue;
      addGame(r.player_name, pts);
    }
  for (const { data } of faWeeks)
    for (const r of (data ?? []) as { player_name: string; points: number | null }[])
      addGame(r.player_name, Number(r.points ?? 0));

  const teamsOut: CalcTeam[] = teams
    .map((t) => ({ espnId: t.espn_id, name: t.name.trim(), players: [] as CalcPlayer[] }))
    .sort((a, b) => a.name.localeCompare(b.name));
  const teamByEspn = new Map(teamsOut.map((t) => [t.espnId, t]));
  for (const r of roster) {
    const espnId = espnOf(r.matchup_id, r.team_side);
    const team = espnId == null ? undefined : teamByEspn.get(espnId);
    if (!team || !r.position) continue;
    const g = games.get(r.player_name) ?? [];
    const ppg = g.length ? g.reduce((a, b) => a + b, 0) / g.length : null;
    // A 0 projection on a bye or for an injured player says nothing about the
    // weeks ahead, so only a real projection takes part in the blend.
    const proj =
      r.projected != null && Number(r.projected) > 0 && !r.is_bye
        ? Number(r.projected)
        : null;
    const value =
      ppg == null
        ? (proj ?? 0)
        : proj == null
          ? ppg
          : (g.length * ppg + PROJECTION_WEIGHT_GAMES * proj) /
            (g.length + PROJECTION_WEIGHT_GAMES);
    team.players.push({
      name: r.player_name,
      position: r.position,
      proTeam: r.pro_team && r.pro_team !== "None" ? r.pro_team : null,
      eligible: (r.eligible_slots ?? []).filter((s) => lineup.includes(s)),
      value: round1(value),
      ppg: ppg == null ? null : round1(ppg),
      games: g.length,
      projected: proj == null ? null : round1(proj),
      byeWeek: (r.pro_team && byeByPro.get(r.pro_team)) || null,
      // A player parked in the IR slot is out, whatever his listed status.
      injuryStatus: r.slot === "IR" ? "INJURY_RESERVE" : r.injury_status,
    });
  }
  for (const t of teamsOut)
    t.players.sort(
      (a, b) =>
        LINEUP_ORDER.indexOf(a.position) - LINEUP_ORDER.indexOf(b.position) ||
        b.value - a.value,
    );

  // The rest of the regular season, from the first week whose games haven't
  // started yet.
  const lastRegWeek = playoffStartWeek(year) - 1;
  const startWeek = Math.max(nextKickoffWeek(new Date(), year), currentWeek);
  const weeks: number[] = [];
  for (let w = startWeek; w <= lastRegWeek; w++) weeks.push(w);

  const schedule = matchups
    .filter((m) => weeks.includes(m.week))
    .map((m) => ({
      week: m.week,
      home: espnByTeamId.get(m.home_team_id)!,
      away: espnByTeamId.get(m.away_team_id)!,
    }));

  const scores = finals.flatMap((m) => [
    Number(m.home_score ?? 0),
    Number(m.away_score ?? 0),
  ]);
  const mean = scores.reduce((a, b) => a + b, 0) / (scores.length || 1);
  const scoreSd = scores.length
    ? Math.sqrt(scores.reduce((a, b) => a + (b - mean) ** 2, 0) / scores.length)
    : 25;

  return {
    year,
    currentWeek,
    weeks,
    lineup,
    rosterSize,
    teams: teamsOut,
    schedule,
    waiver,
    scoreSd: round1(scoreSd),
  };
}

// --- Trading block ---------------------------------------------------------

export type BlockPlayer = {
  name: string;
  position: string | null;
  proTeam: string | null;
  /** Season fantasy points and NFL games played (player_season). */
  points: number;
  games: number;
};

export type BlockTeam = {
  espnId: number;
  name: string;
  onBlock: BlockPlayer[];
  untouchable: BlockPlayer[];
};

export type TradeBlock = {
  year: number;
  /** Every team this season, ones with players listed first. */
  teams: BlockTeam[];
};

const BLOCK_POS_ORDER = ["QB", "RB", "WR", "TE", "K", "D/ST"];

/** Each team's ESPN trading block as of the last sync: who its owner has
 *  marked available ("on the block") or untouchable, with season points for
 *  context. ESPN only exposes the current state, so there's one season — the
 *  active one, or the latest if none is active. */
export const getTradeBlock = cached(getTradeBlockImpl, "getTradeBlock");
async function getTradeBlockImpl(): Promise<TradeBlock | null> {
  const seasons = await getSeasons();
  const season = seasons.find((s) => s.is_active) ?? seasons[0];
  if (!season) return null;
  const year = season.year;

  const [{ data }, teams] = await Promise.all([
    supabase
      .from("trade_block")
      .select("espn_id, player_name, position, pro_team, status")
      .eq("year", year),
    getTeams(year),
  ]);
  type Row = {
    espn_id: number;
    player_name: string;
    position: string | null;
    pro_team: string | null;
    status: "ON_THE_BLOCK" | "UNTOUCHABLE";
  };
  const rows = (data ?? []) as Row[];

  const seasonLines = new Map<string, { points: number; games: number }>();
  if (rows.length > 0) {
    const { data: ps } = await supabase
      .from("player_season")
      .select("player_name, total_points, games")
      .eq("year", year)
      .in(
        "player_name",
        rows.map((r) => r.player_name),
      );
    for (const p of (ps ?? []) as {
      player_name: string;
      total_points: number | null;
      games: number | null;
    }[])
      seasonLines.set(p.player_name, {
        points: round1(Number(p.total_points ?? 0)),
        games: Number(p.games ?? 0),
      });
  }

  const posRank = (p: string | null) => {
    const i = BLOCK_POS_ORDER.indexOf(p ?? "");
    return i === -1 ? BLOCK_POS_ORDER.length : i;
  };
  const byPosThenPoints = (a: BlockPlayer, b: BlockPlayer) =>
    posRank(a.position) - posRank(b.position) || b.points - a.points;

  const out: BlockTeam[] = teams.map((t) => {
    const mine = rows.filter((r) => r.espn_id === t.espn_id);
    const toPlayer = (r: Row): BlockPlayer => ({
      name: r.player_name,
      position: r.position,
      proTeam: r.pro_team,
      ...(seasonLines.get(r.player_name) ?? { points: 0, games: 0 }),
    });
    return {
      espnId: t.espn_id,
      name: t.name.trim(),
      onBlock: mine
        .filter((r) => r.status === "ON_THE_BLOCK")
        .map(toPlayer)
        .sort(byPosThenPoints),
      untouchable: mine
        .filter((r) => r.status === "UNTOUCHABLE")
        .map(toPlayer)
        .sort(byPosThenPoints),
    };
  });
  const listed = (t: BlockTeam) => t.onBlock.length + t.untouchable.length;
  out.sort(
    (a, b) =>
      b.onBlock.length - a.onBlock.length ||
      listed(b) - listed(a) ||
      a.name.localeCompare(b.name),
  );
  return { year, teams: out };
}
