"use client";

import { useActionState, useState } from "react";
import { teamColor } from "@/lib/teams-config";
import { submitPicks, type PickSubmitState } from "@/app/pickems/actions";

export type PickTeam = { espnId: number; name: string; record: string };

export type PickGame = {
  matchupId: number;
  away: PickTeam;
  home: PickTeam;
  /** Read-only extras, filled in once picks are locked. */
  awayScore?: number | null;
  homeScore?: number | null;
  /** Scores on the board but the week isn't final yet. */
  live?: boolean;
  /** Winning franchise once final ("tie" for a dead heat), else null. */
  winner?: number | "tie" | null;
  /** How the league picked this game (other teams included). */
  split?: { away: number; home: number } | null;
};

const INITIAL: PickSubmitState = { ok: false, message: "" };

/** One side of a matchup. A radio (styled as a button) when editable. */
function TeamOption({
  game,
  team,
  score,
  picked,
  editable,
  onPick,
  splitCount,
  splitTotal,
}: {
  game: PickGame;
  team: PickTeam;
  score: number | null | undefined;
  picked: boolean;
  editable: boolean;
  onPick?: () => void;
  splitCount?: number;
  splitTotal?: number;
}) {
  const won = game.winner != null && game.winner === team.espnId;
  const lost =
    game.winner != null && game.winner !== "tie" && game.winner !== team.espnId;

  const tone = picked
    ? won
      ? "border-accent bg-accent/15"
      : lost
        ? "border-red-400/70 bg-red-400/10"
        : "border-accent bg-accent/10"
    : "border-border bg-surface-2/40";

  const body = (
    <>
      <span className="flex min-w-0 items-start gap-2">
        <span
          className="mt-1 h-2.5 w-2.5 shrink-0 rounded-full"
          style={{ backgroundColor: teamColor(team.espnId) }}
        />
        <span className="min-w-0 break-words font-medium leading-snug">
          {team.name}
        </span>
      </span>
      <span className="mt-1 flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5 pl-[1.125rem] text-xs text-muted">
        <span className="tabular-nums">{team.record}</span>
        {score != null && (game.live || game.winner != null) && (
          <span
            className={`tabular-nums text-sm ${won ? "font-semibold text-foreground" : ""}`}
          >
            {score.toFixed(2)}
          </span>
        )}
      </span>
      {splitTotal != null && splitTotal > 0 && (
        <span className="mt-1 block pl-[1.125rem] text-[11px] text-muted">
          {splitCount} of {splitTotal} picked
        </span>
      )}
      {picked && (
        <span
          className={`mt-1.5 inline-block self-start rounded-full px-1.5 py-px text-[10px] font-semibold uppercase tracking-wide ${
            lost
              ? "bg-red-400/15 text-red-300"
              : "bg-accent/15 text-accent"
          }`}
        >
          {won ? "✓ Your pick" : lost ? "✗ Your pick" : "Your pick"}
        </span>
      )}
    </>
  );

  const cls = `flex min-w-0 flex-col rounded-lg border px-3 py-2.5 text-sm transition-colors ${tone}`;

  if (!editable) return <div className={cls}>{body}</div>;
  return (
    <label
      className={`${cls} cursor-pointer hover:border-accent/70 has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-accent/60`}
    >
      {/* Named "choice-" — the submitted value comes from the hidden
          "pick-" input PickemsForm renders from state. React resets a
          <form action> after it runs, which would uncheck these radios in
          the DOM and drop every pick from the next save. */}
      <input
        type="radio"
        name={`choice-${game.matchupId}`}
        value={team.espnId}
        checked={picked}
        onChange={onPick}
        className="sr-only"
      />
      {body}
    </label>
  );
}

/** A matchup card: away @ home, with the visitor's pick marked. */
export function MatchupPick({
  game,
  pickedEspnId,
  editable = false,
  onPick,
}: {
  game: PickGame;
  pickedEspnId: number | null;
  editable?: boolean;
  onPick?: (espnId: number) => void;
}) {
  const total = game.split ? game.split.away + game.split.home : undefined;
  return (
    <div className="grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-stretch gap-1.5 sm:gap-2">
      <TeamOption
        game={game}
        team={game.away}
        score={game.awayScore}
        picked={pickedEspnId === game.away.espnId}
        editable={editable}
        onPick={() => onPick?.(game.away.espnId)}
        splitCount={game.split?.away}
        splitTotal={total}
      />
      <span className="self-center text-xs text-muted">@</span>
      <TeamOption
        game={game}
        team={game.home}
        score={game.homeScore}
        picked={pickedEspnId === game.home.espnId}
        editable={editable}
        onPick={() => onPick?.(game.home.espnId)}
        splitCount={game.split?.home}
        splitTotal={total}
      />
    </div>
  );
}

/** The open week's pick sheet. Saves through the submitPicks server action,
 *  which re-checks the window; until the lock, saving again replaces picks. */
export default function PickemsForm({
  week,
  games,
  initialPicks,
  lastSaved,
  locksLabel,
}: {
  week: number;
  games: PickGame[];
  initialPicks: Record<number, number>;
  lastSaved: string | null;
  locksLabel: string;
}) {
  const [picks, setPicks] = useState<Record<number, number>>(initialPicks);
  const [state, formAction, pending] = useActionState(submitPicks, INITIAL);
  const [savedPicks, setSavedPicks] = useState(initialPicks);
  const [lastState, setLastState] = useState(state);

  // After a successful save the server's copy matches what's on screen.
  if (state !== lastState) {
    setLastState(state);
    if (state.ok) setSavedPicks(picks);
  }

  const count = games.filter((g) => picks[g.matchupId] != null).length;
  const dirty = games.some(
    (g) => picks[g.matchupId] !== savedPicks[g.matchupId],
  );
  const savedTime = state.ok
    ? "just now"
    : lastSaved
      ? new Date(lastSaved).toLocaleString([], {
          weekday: "short",
          hour: "numeric",
          minute: "2-digit",
        })
      : null;

  return (
    <form action={formAction} className="space-y-3">
      <input type="hidden" name="week" value={week} />
      {games.map((g) =>
        picks[g.matchupId] != null ? (
          <input
            key={g.matchupId}
            type="hidden"
            name={`pick-${g.matchupId}`}
            value={picks[g.matchupId]}
          />
        ) : null,
      )}

      {games.map((g) => (
        <MatchupPick
          key={g.matchupId}
          game={g}
          pickedEspnId={picks[g.matchupId] ?? null}
          editable
          onPick={(espnId) =>
            setPicks((p) => ({ ...p, [g.matchupId]: espnId }))
          }
        />
      ))}

      <p className="text-xs text-muted">
        Change your picks as often as you like until {locksLabel}.
      </p>

      <div className="sticky bottom-0 -mx-1 flex flex-wrap items-center gap-x-4 gap-y-1.5 rounded-xl border border-border bg-surface/95 px-3 py-2.5 backdrop-blur sm:px-4 sm:py-3">
        <button
          type="submit"
          disabled={pending || count === 0}
          className="rounded-md bg-accent px-4 py-2 text-sm font-semibold text-background transition-colors hover:bg-accent-strong disabled:cursor-not-allowed disabled:opacity-50"
        >
          {pending ? "Saving…" : "Save picks"}
        </button>
        <span className="text-sm text-muted">
          <span className="tabular-nums text-foreground">
            {count}/{games.length}
          </span>{" "}
          picked
          {dirty ? (
            <span className="text-amber-300"> · unsaved changes</span>
          ) : savedTime ? (
            <> · saved {savedTime}</>
          ) : null}
        </span>
        {state.message && (
          <span
            role="status"
            className={`basis-full text-sm ${state.ok ? "text-accent" : "text-red-400"}`}
          >
            {state.message}
          </span>
        )}
      </div>
    </form>
  );
}
