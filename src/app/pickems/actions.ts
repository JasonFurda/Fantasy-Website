"use server";

import { updateTag } from "next/cache";
import { getMyTeamEspnId } from "@/lib/my-team-server";
import { getMatchups, getTeams } from "@/lib/queries";
import { pickemWindow, formatEastern } from "@/lib/pickem-window";
import {
  getPickemSeason,
  isPickable,
  savePicks,
  PICKEMS_TAG,
} from "@/lib/pickems";

export type PickSubmitState = {
  ok: boolean;
  message: string;
  savedAt?: string;
};

/** Save the visitor's picks for the open week.
 *
 *  Reachable by direct POST, so nothing from the form is trusted: the picker
 *  comes from the my-team cookie, the window is re-derived from the server
 *  clock, and every pick must be one of the two teams in a matchup of that
 *  week. Picks outside Tue 5 AM → Thu 5 PM ET are refused here, not just
 *  hidden in the UI. */
export async function submitPicks(
  _prev: PickSubmitState,
  formData: FormData,
): Promise<PickSubmitState> {
  const picker = await getMyTeamEspnId();
  if (picker == null) {
    return { ok: false, message: "Pick your team on the homepage first." };
  }

  const season = await getPickemSeason();
  if (!season || !season.is_active) {
    return { ok: false, message: "There's no season in progress to pick." };
  }
  const year = season.year;

  const win = pickemWindow(year);
  if (win.status !== "open") {
    return {
      ok: false,
      message: `Picks are locked. Picking for week ${win.nextWeek} opens ${formatEastern(win.nextOpensAt)}.`,
    };
  }
  // The form names the week it was rendered for; if the window has moved on
  // since (left open past the lock, or into the next week), refuse instead of
  // saving the old form's picks against a different week.
  if (Number(formData.get("week")) !== win.week) {
    return {
      ok: false,
      message: "This form is out of date — reload the page to pick this week.",
    };
  }
  // A week already being scored can't be picked, whatever the clock says.
  if (win.week < season.current_week) {
    return { ok: false, message: `Week ${win.week} is already underway.` };
  }

  const [teams, matchups] = await Promise.all([
    getTeams(year),
    getMatchups(year),
  ]);
  if (!teams.some((t) => t.espn_id === picker)) {
    return { ok: false, message: "Your team isn't in this season's league." };
  }
  const espnByTeamId = new Map(teams.map((t) => [t.id, t.espn_id]));
  // Playoff games that don't count (consolation games) can't be picked.
  const weekGames = matchups.filter((m) => m.week === win.week && isPickable(m));
  if (weekGames.length === 0) {
    return { ok: false, message: `Week ${win.week}'s matchups aren't set yet.` };
  }

  const picks: { matchupId: number; pickedEspnId: number }[] = [];
  for (const m of weekGames) {
    const raw = formData.get(`pick-${m.id}`);
    if (raw == null || raw === "") continue; // not picked (yet)
    const picked = Number(raw);
    const home = espnByTeamId.get(m.home_team_id);
    const away = espnByTeamId.get(m.away_team_id);
    if (picked !== home && picked !== away) {
      return { ok: false, message: "One of the picks isn't in that matchup." };
    }
    picks.push({ matchupId: m.id, pickedEspnId: picked });
  }
  if (picks.length === 0) {
    return { ok: false, message: "Pick at least one winner before saving." };
  }

  try {
    await savePicks(year, win.week, picker, picks);
  } catch (e) {
    return {
      ok: false,
      message: e instanceof Error ? `Save failed: ${e.message}` : "Save failed.",
    };
  }

  // Read-your-own-writes: drop the cached pick rows so the refreshed page
  // shows what was just saved.
  updateTag(PICKEMS_TAG);

  const left = weekGames.length - picks.length;
  return {
    ok: true,
    message:
      left > 0
        ? `Saved ${picks.length} of ${weekGames.length} picks.`
        : "Picks saved.",
    savedAt: new Date().toISOString(),
  };
}
