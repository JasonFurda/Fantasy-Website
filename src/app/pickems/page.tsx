import Link from "next/link";
import type { Metadata } from "next";
import { getMyTeamEspnId } from "@/lib/my-team-server";
import { buildStandings, getSeasons, type Team } from "@/lib/queries";
import {
  getPickemSeason,
  getPickemSeasonData,
  gradePick,
  matchupWinner,
  PICKEMS_FIRST_YEAR,
  type PickemSeasonData,
  type PickResult,
} from "@/lib/pickems";
import { pickemWindow, formatEastern } from "@/lib/pickem-window";
import { countedGamesNote } from "@/lib/league-config";
import { teamColor } from "@/lib/teams-config";
import { mineProps } from "@/lib/my-team-highlight";
import BetaBadge from "@/components/BetaBadge";
import PickemsForm, {
  MatchupPick,
  type PickGame,
  type PickTeam,
} from "@/components/PickemsForm";

// Per-visitor: the picker is whoever the my-team cookie says, so this page
// reads cookies() and must never be CDN-cached (it isn't in next.config.ts's
// CDN_CACHED_PAGES). Kept out of search results — crawler renders cost CPU.
export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Pick'ems (Beta)",
  robots: { index: false, follow: false },
};

type View = "week" | "standings" | "history";

const tabCls = (active: boolean) =>
  `rounded-md px-2.5 py-1.5 text-sm font-medium transition-colors sm:px-3 ${
    active
      ? "bg-accent text-background"
      : "text-muted hover:bg-surface-2 hover:text-foreground"
  }`;

function Heading() {
  return (
    <h1 className="flex items-center gap-2 text-2xl font-bold tracking-tight">
      Pick&apos;ems <BetaBadge />
    </h1>
  );
}

function Dot({ espnId }: { espnId: number }) {
  return (
    <span
      className="inline-block h-2.5 w-2.5 shrink-0 rounded-full"
      style={{ backgroundColor: teamColor(espnId) }}
    />
  );
}

function Notice({ children }: { children: React.ReactNode }) {
  return (
    <div className="rounded-xl border border-border bg-surface px-4 py-3 text-sm">
      {children}
    </div>
  );
}

function ordinal(n: number): string {
  const s = ["th", "st", "nd", "rd"];
  const v = n % 100;
  return n + (s[(v - 20) % 10] || s[v] || s[0]);
}

const recordStr = (c: number, i: number) => `${c}–${i}`;

export default async function PickemsPage({
  searchParams,
}: {
  searchParams: Promise<{ view?: string; year?: string }>;
}) {
  const myEspnId = await getMyTeamEspnId();

  // Only for visitors who've picked a team: picks are made as that team.
  if (myEspnId == null) {
    return (
      <main className="mx-auto max-w-3xl px-5 py-10">
        <Heading />
        <div className="mt-5">
          <Notice>
            Pick&apos;ems is played as your team.{" "}
            <Link href="/" className="font-medium text-accent hover:underline">
              Pick your team on the homepage
            </Link>{" "}
            to start making weekly picks.
          </Notice>
        </div>
      </main>
    );
  }

  const sp = await searchParams;
  const view: View =
    sp.view === "standings" || sp.view === "history" ? sp.view : "week";

  const [season, seasons] = await Promise.all([getPickemSeason(), getSeasons()]);
  if (!season) {
    return (
      <main className="mx-auto max-w-3xl px-5 py-10 text-muted">
        No seasons found yet.
      </main>
    );
  }

  // Past seasons stay browsable in Standings / History.
  const years = seasons
    .map((s) => s.year)
    .filter((y) => y >= PICKEMS_FIRST_YEAR);
  const year =
    view !== "week" && sp.year && years.includes(Number(sp.year))
      ? Number(sp.year)
      : season.year;

  const data = await getPickemSeasonData(year);
  const me = data.teams.find((t) => t.espn_id === myEspnId) ?? null;
  const myStanding = data.standings.find((s) => s.team.espn_id === myEspnId);

  const href = (v: View, y = year) => {
    const q = new URLSearchParams();
    if (v !== "week") q.set("view", v);
    if (v !== "week" && y !== season.year) q.set("year", String(y));
    const s = q.toString();
    return s ? `/pickems?${s}` : "/pickems";
  };

  return (
    <main className="mx-auto max-w-3xl px-5 py-10">
      <div className="mb-5 flex flex-wrap items-end justify-between gap-x-4 gap-y-3">
        <div className="min-w-0">
          <Heading />
          {me ? (
            <p className="mt-1 flex flex-wrap items-center gap-x-1.5 text-sm text-muted">
              Picking as
              <span className="inline-flex min-w-0 items-center gap-1.5 font-medium text-foreground">
                <Dot espnId={me.espn_id} />
                <span className="break-words">{me.name.trim()}</span>
              </span>
              {myStanding && myStanding.rank != null && (
                <span>
                  · {recordStr(myStanding.correct, myStanding.incorrect)} ·{" "}
                  {ordinal(myStanding.rank)} of {data.teams.length}
                </span>
              )}
            </p>
          ) : null}
        </div>
        {view !== "week" && years.length > 1 && (
          <nav className="flex gap-1 rounded-lg border border-border bg-surface p-1">
            {years.map((y) => (
              <Link
                key={y}
                href={href(view, y)}
                prefetch={false}
                className={tabCls(y === year)}
              >
                {y}
              </Link>
            ))}
          </nav>
        )}
      </div>

      <nav className="mb-6 inline-flex flex-wrap gap-1 rounded-lg border border-border bg-surface p-1">
        <Link href={href("week")} prefetch={false} className={tabCls(view === "week")}>
          This Week
        </Link>
        <Link
          href={href("standings")}
          prefetch={false}
          className={tabCls(view === "standings")}
        >
          Standings
        </Link>
        <Link
          href={href("history")}
          prefetch={false}
          className={tabCls(view === "history")}
        >
          My Picks
        </Link>
      </nav>

      {!me ? (
        <Notice>
          Your selected team isn&apos;t part of the {year} league, so there are
          no picks to make as it.
        </Notice>
      ) : view === "week" ? (
        <ThisWeek
          data={data}
          myEspnId={myEspnId}
          seasonActive={season.is_active}
        />
      ) : view === "standings" ? (
        <Standings data={data} myEspnId={myEspnId} />
      ) : (
        <History data={data} myEspnId={myEspnId} />
      )}
    </main>
  );
}

// ---------------------------------------------------------------------------
// This week
// ---------------------------------------------------------------------------

function ThisWeek({
  data,
  myEspnId,
  seasonActive,
}: {
  data: PickemSeasonData;
  myEspnId: number;
  seasonActive: boolean;
}) {
  if (!seasonActive) {
    return (
      <Notice>
        The {data.year} season is over — Pick&apos;ems returns next season. Check{" "}
        <Link
          href="/pickems?view=standings"
          prefetch={false}
          className="font-medium text-accent hover:underline"
        >
          Standings
        </Link>{" "}
        for how everyone finished.
      </Notice>
    );
  }

  const win = pickemWindow(data.year);
  const teamById = new Map<number, Team>(data.teams.map((t) => [t.id, t]));
  const records = new Map(
    buildStandings(data.teams, data.matchups).map((s) => [
      s.team.espn_id,
      `${s.wins}-${s.losses}${s.ties ? `-${s.ties}` : ""}`,
    ]),
  );
  const pickTeam = (teamId: number): PickTeam => {
    const t = teamById.get(teamId);
    return {
      espnId: t?.espn_id ?? 0,
      name: t?.name.trim() ?? "TBD",
      record: t ? (records.get(t.espn_id) ?? "0-0") : "",
    };
  };

  const weekGames = data.matchups.filter((m) => m.week === win.week);
  const weekPicks = data.picks.filter((p) => p.week === win.week);
  const mine = weekPicks.filter((p) => p.pickerEspnId === myEspnId);
  const myPicks: Record<number, number> = {};
  for (const p of mine) myPicks[p.matchupId] = p.pickedEspnId;
  const lastSaved =
    mine.map((p) => p.updatedAt).sort().at(-1) ?? null;

  const opens = formatEastern(win.opensAt);
  const locks = formatEastern(win.locksAt);
  const nextOpens = formatEastern(win.nextOpensAt);

  const banner =
    win.status === "open" ? (
      <>
        <span className="font-medium text-accent">
          Week {win.week} picks are open.
        </span>{" "}
        Pick the winner of each matchup — picks lock{" "}
        <span className="text-foreground">{locks}</span>.
      </>
    ) : win.status === "locked" ? (
      <>
        <span className="font-medium">Week {win.week} picks are locked</span>{" "}
        <span className="text-muted">(locked {locks}).</span> Picking for week{" "}
        {win.nextWeek} opens{" "}
        <span className="text-foreground">{nextOpens}</span>.
      </>
    ) : (
      <>
        Picking for week {win.week} opens{" "}
        <span className="text-foreground">{opens}</span> and locks {locks}.
      </>
    );

  // Playoff weeks where only some games count say so (the rest aren't listed).
  const countedNote = countedGamesNote(data.year, win.week);
  const noteLine = countedNote && (
    <p className="text-sm text-muted">{countedNote}</p>
  );

  if (weekGames.length === 0) {
    return (
      <div className="space-y-4">
        <Notice>{banner}</Notice>
        {noteLine}
        <Notice>
          <span className="text-muted">
            Week {win.week}&apos;s matchups aren&apos;t set yet. They show up
            after the daily ESPN sync.
          </span>
        </Notice>
      </div>
    );
  }

  const games = weekGames.map((m): PickGame => {
    const away = pickTeam(m.away_team_id);
    const home = pickTeam(m.home_team_id);
    const base: PickGame = { matchupId: m.id, away, home };
    if (win.status !== "locked") return base;
    // Once locked: scores, result, and how the league picked it.
    const hs = m.home_score ?? 0;
    const as = m.away_score ?? 0;
    const onBoard = hs !== 0 || as !== 0;
    const ps = weekPicks.filter((p) => p.matchupId === m.id);
    return {
      ...base,
      awayScore: onBoard ? as : null,
      homeScore: onBoard ? hs : null,
      live: onBoard && !m.final,
      winner: matchupWinner(m, data.espnByTeamId),
      split: {
        away: ps.filter((p) => p.pickedEspnId === away.espnId).length,
        home: ps.filter((p) => p.pickedEspnId === home.espnId).length,
      },
    };
  });

  return (
    <div className="space-y-4">
      <Notice>{banner}</Notice>
      {noteLine}

      {win.status === "open" ? (
        <PickemsForm
          week={win.week}
          games={games}
          initialPicks={myPicks}
          lastSaved={lastSaved}
          locksLabel={locks}
        />
      ) : (
        <>
          {win.status === "locked" && mine.length === 0 && (
            <p className="text-sm text-muted">
              You didn&apos;t make any picks for week {win.week}.
            </p>
          )}
          <div className="space-y-3">
            {games.map((g) => (
              <MatchupPick
                key={g.matchupId}
                game={g}
                pickedEspnId={myPicks[g.matchupId] ?? null}
              />
            ))}
          </div>
          {win.status === "locked" && (
            <p className="text-xs text-muted">
              Picks are graded once the week is final (the Tuesday after its
              games).
            </p>
          )}
        </>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Standings
// ---------------------------------------------------------------------------

function Standings({
  data,
  myEspnId,
}: {
  data: PickemSeasonData;
  myEspnId: number;
}) {
  if (data.gradedWeeks.length === 0) {
    return (
      <Notice>
        <span className="text-muted">
          No picks have been graded for {data.year} yet. Records show up once a
          week with picks is final — the Tuesday after its games.
        </span>
      </Notice>
    );
  }

  const pct = (c: number, i: number) =>
    c + i === 0 ? "—" : (c / (c + i)).toFixed(3).replace(/^0/, "");

  return (
    <div className="space-y-8">
      <section>
        <h2 className="mb-3 text-sm font-semibold uppercase tracking-wide text-muted">
          Season record
        </h2>
        <div className="overflow-x-auto rounded-xl border border-border bg-surface">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-border text-left text-xs uppercase tracking-wide text-muted">
                <th className="w-10 px-3 py-3 font-medium sm:px-4">#</th>
                <th className="px-3 py-3 font-medium sm:px-4">Team</th>
                <th className="px-3 py-3 text-right font-medium sm:px-4">Record</th>
                <th className="px-3 py-3 text-right font-medium sm:px-4">Pct</th>
              </tr>
            </thead>
            <tbody>
              {data.standings.map((s) => (
                <tr
                  key={s.team.id}
                  {...mineProps(s.team.espn_id, "row")}
                  className="border-b border-border/60 last:border-0 hover:bg-surface-2"
                >
                  <td className="px-3 py-3 tabular-nums text-muted sm:px-4">
                    {s.rank ?? "—"}
                  </td>
                  <td className="px-3 py-3 sm:px-4">
                    <span className="flex min-w-0 items-start gap-2 font-medium">
                      <span className="mt-1.5">
                        <Dot espnId={s.team.espn_id} />
                      </span>
                      <span className="min-w-0 break-words">
                        {s.team.name.trim()}
                      </span>
                    </span>
                  </td>
                  <td className="whitespace-nowrap px-3 py-3 text-right tabular-nums sm:px-4">
                    {s.correct + s.incorrect === 0
                      ? "—"
                      : recordStr(s.correct, s.incorrect)}
                  </td>
                  <td className="px-3 py-3 text-right tabular-nums text-muted sm:px-4">
                    {pct(s.correct, s.incorrect)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="mt-2 text-xs text-muted">
          Correct–incorrect, finished weeks only. The week being played counts
          once it&apos;s final; a tied matchup counts for nobody. In the
          playoffs only the games that matter count — consolation games
          aren&apos;t picked.
        </p>
      </section>

      <section>
        <h2 className="mb-3 text-sm font-semibold uppercase tracking-wide text-muted">
          Week by week
        </h2>
        <div className="overflow-x-auto rounded-xl border border-border bg-surface">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-border text-xs uppercase tracking-wide text-muted">
                <th className="sticky left-0 z-10 bg-surface px-3 py-3 text-left font-medium sm:px-4">
                  Team
                </th>
                {data.gradedWeeks.map((w) => (
                  <th
                    key={w}
                    className="whitespace-nowrap px-2.5 py-3 text-center font-medium"
                  >
                    Wk {w}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {data.standings.map((s) => (
                <tr
                  key={s.team.id}
                  {...mineProps(s.team.espn_id, "row")}
                  className="border-b border-border/60 last:border-0"
                >
                  <td
                    className={`sticky left-0 z-10 px-3 py-2.5 sm:px-4 ${
                      // Opaque, so scrolled week cells don't show through,
                      // but tinted like the rest of your team's row.
                      s.team.espn_id === myEspnId
                        ? "bg-[color-mix(in_oklab,var(--color-accent)_10%,var(--color-surface))]"
                        : "bg-surface"
                    }`}
                  >
                    <span className="flex w-28 items-start gap-2 font-medium sm:w-44">
                      <span className="mt-1.5">
                        <Dot espnId={s.team.espn_id} />
                      </span>
                      <span className="min-w-0 break-words leading-snug">
                        {s.team.name.trim()}
                      </span>
                    </span>
                  </td>
                  {data.gradedWeeks.map((w) => {
                    const r = s.byWeek.get(w);
                    const best =
                      r != null &&
                      r.correct > 0 &&
                      r.correct === data.bestByWeek.get(w);
                    return (
                      <td
                        key={w}
                        className={`whitespace-nowrap px-2.5 py-2.5 text-center tabular-nums ${
                          r == null
                            ? "text-muted"
                            : best
                              ? "font-semibold text-accent"
                              : ""
                        }`}
                      >
                        {r == null ? "—" : recordStr(r.correct, r.incorrect)}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="mt-2 text-xs text-muted">
          <span className="font-semibold text-accent">Green</span> = best week
          in the league. — = no picks that week.
        </p>
      </section>
    </div>
  );
}

// ---------------------------------------------------------------------------
// My picks (history)
// ---------------------------------------------------------------------------

const RESULT_BADGE: Record<PickResult, { label: string; cls: string }> = {
  correct: { label: "✓ Correct", cls: "bg-accent/15 text-accent" },
  incorrect: { label: "✗ Wrong", cls: "bg-red-400/15 text-red-300" },
  push: { label: "Tie", cls: "bg-surface-2 text-muted" },
  pending: { label: "Pending", cls: "bg-surface-2 text-muted" },
};

function History({
  data,
  myEspnId,
}: {
  data: PickemSeasonData;
  myEspnId: number;
}) {
  const mine = data.picks.filter((p) => p.pickerEspnId === myEspnId);
  if (mine.length === 0) {
    return (
      <Notice>
        <span className="text-muted">
          You haven&apos;t made any picks in {data.year} yet.
        </span>
      </Notice>
    );
  }

  const teamById = new Map<number, Team>(data.teams.map((t) => [t.id, t]));
  const teamByEspn = new Map<number, Team>(
    data.teams.map((t) => [t.espn_id, t]),
  );
  const matchupById = new Map(data.matchups.map((m) => [m.id, m]));

  const weeks = [...new Set(mine.map((p) => p.week))].sort((a, b) => b - a);

  return (
    <div className="space-y-5">
      {weeks.map((w) => {
        const rows = mine
          .filter((p) => p.week === w)
          .map((p) => {
            const m = matchupById.get(p.matchupId);
            if (!m) return null;
            const result = gradePick(
              p.pickedEspnId,
              matchupWinner(m, data.espnByTeamId),
            );
            const pickedIsHome =
              data.espnByTeamId.get(m.home_team_id) === p.pickedEspnId;
            const opp = teamById.get(
              pickedIsHome ? m.away_team_id : m.home_team_id,
            );
            const hs = m.home_score ?? 0;
            const as = m.away_score ?? 0;
            const onBoard = hs !== 0 || as !== 0;
            return {
              id: m.id,
              picked: teamByEspn.get(p.pickedEspnId),
              opp,
              result,
              live: onBoard && !m.final,
              score: onBoard
                ? `${(pickedIsHome ? hs : as).toFixed(2)}–${(pickedIsHome ? as : hs).toFixed(2)}`
                : null,
            };
          })
          .filter((r) => r != null);

        const rec = data.standings
          .find((s) => s.team.espn_id === myEspnId)
          ?.byWeek.get(w);
        const status =
          rec != null
            ? recordStr(rec.correct, rec.incorrect)
            : w >= data.liveFrom
              ? rows.some((r) => r.live)
                ? "Live"
                : "Pending"
              : "—";

        return (
          <section
            key={w}
            className="overflow-hidden rounded-xl border border-border bg-surface"
          >
            <header className="flex items-baseline justify-between gap-3 border-b border-border px-4 py-2.5">
              <h2 className="text-sm font-semibold">Week {w}</h2>
              <span className="text-sm tabular-nums text-muted">{status}</span>
            </header>
            <ul className="divide-y divide-border/60">
              {rows.map((r) => (
                <li
                  key={r.id}
                  className="flex items-start justify-between gap-3 px-4 py-2.5 text-sm"
                >
                  <div className="min-w-0">
                    <div className="flex items-start gap-2 font-medium">
                      <span className="mt-1.5">
                        <Dot espnId={r.picked?.espn_id ?? 0} />
                      </span>
                      <span className="min-w-0 break-words">
                        {r.picked?.name.trim() ?? "—"}
                      </span>
                    </div>
                    <div className="mt-0.5 break-words pl-[1.125rem] text-xs text-muted">
                      over {r.opp?.name.trim() ?? "TBD"}
                      {r.score && (
                        <>
                          {" "}
                          · <span className="tabular-nums">{r.score}</span>
                          {r.live && " (live)"}
                        </>
                      )}
                    </div>
                  </div>
                  <span
                    className={`shrink-0 rounded-full px-2 py-0.5 text-xs font-medium ${RESULT_BADGE[r.result].cls}`}
                  >
                    {RESULT_BADGE[r.result].label}
                  </span>
                </li>
              ))}
            </ul>
          </section>
        );
      })}
    </div>
  );
}
