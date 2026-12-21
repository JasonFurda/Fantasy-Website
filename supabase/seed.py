"""
Load static JSON exports into Supabase.

Expects `data-2024.json` and `data-2025.json` at the project root (parent of `supabase/`).

Prerequisites:
  pip install -r requirements.txt

Run from repo root:
  python supabase/seed.py

Apply this SQL in the Supabase SQL editor before first run:

  create table if not exists public.seasons (
    year int primary key,
    current_week int not null default 1,
    is_active boolean not null default false,
    updated_at timestamptz not null default now()
  );

  create table if not exists public.teams (
    id uuid primary key default gen_random_uuid(),
    espn_id int not null,
    year int not null references public.seasons(year) on delete cascade,
    name text not null,
    owner text not null,
    unique (espn_id, year)
  );

  create table if not exists public.matchups (
    id uuid primary key default gen_random_uuid(),
    year int not null references public.seasons(year) on delete cascade,
    week int not null,
    away_team_id uuid not null references public.teams(id) on delete cascade,
    home_team_id uuid not null references public.teams(id) on delete cascade,
    away_score numeric not null,
    home_score numeric not null,
    away_projected numeric not null,
    home_projected numeric not null,
    unique (year, week, away_team_id, home_team_id)
  );

  create index if not exists matchups_season_week_idx on public.matchups (year, week);

  create table if not exists public.player_slots (
    id bigserial primary key,
    matchup_id uuid not null references public.matchups(id) on delete cascade,
    team_side text not null check (team_side in ('away', 'home')),
    sort_idx int not null,
    slot text not null,
    player_name text not null,
    pro_team text not null default '',
    opponent text not null default '',
    points numeric not null,
    projected numeric not null,
    game_played int not null default 0,
    is_bye boolean not null default false,
    injury_status text not null default '',
    is_injured boolean not null default false,
    is_bench boolean not null default false
  );

  create index if not exists player_slots_matchup_idx on public.player_slots (matchup_id);
"""

from __future__ import annotations

import json
import os
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from dotenv import load_dotenv
from supabase import Client, create_client


def _project_root() -> Path:
    return Path(__file__).resolve().parent.parent


def load_env() -> None:
    load_dotenv(_project_root() / ".env")


def create_supabase_client() -> Client:
    load_env()
    url = os.environ.get("SUPABASE_URL")
    key = os.environ.get("SUPABASE_SERVICE_KEY")
    if not url or not key:
        raise RuntimeError("SUPABASE_URL and SUPABASE_SERVICE_KEY must be set in .env")
    return create_client(url, key)


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def _collect_teams_from_weeks(weeks: dict[str, Any]) -> dict[int, dict[str, str]]:
    """espn_id -> {name, owner} (last write wins if duplicates disagree)."""
    teams: dict[int, dict[str, str]] = {}
    for games in weeks.values():
        if not isinstance(games, list):
            continue
        for m in games:
            for side in ("away", "home"):
                t = m.get(side) or {}
                tid = int(t.get("id", 0))
                if tid == 0:
                    continue
                teams[tid] = {"name": str(t.get("name", "Unknown")), "owner": str(t.get("owner", "Unknown"))}
    return teams


def _player_slot_rows(
    matchup_id: str,
    team_side: str,
    lineup: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    rows: list[dict[str, Any]] = []
    for sort_idx, p in enumerate(lineup):
        rows.append(
            {
                "matchup_id": matchup_id,
                "team_side": team_side,
                "sort_idx": sort_idx,
                "slot": str(p.get("slot", "")),
                "position": str(p.get("position", "")),
                "eligible_slots": p.get("eligibleSlots") or [],
                "stats": p.get("stats") or {},
                "player_name": str(p.get("name", "Unknown")),
                "pro_team": str(p.get("proTeam", "")),
                "opponent": str(p.get("opp", "")),
                "points": float(p.get("points", 0) or 0),
                "projected": float(p.get("proj", 0) or 0),
                "game_played": int(p.get("gamePlayed", 0) or 0),
                "is_bye": bool(p.get("bye", False)),
                "injury_status": str(p.get("injuryStatus", "")),
                "is_injured": bool(p.get("injured", False)),
                "is_bench": bool(p.get("bench", False)),
            }
        )
    return rows


def sync_year_payload(client: Client, payload: dict[str, Any]) -> None:
    """
    Idempotent sync for one season JSON object:
    seasons -> teams (upsert on espn_id + year) -> matchups
    -> delete player_slots for each matchup -> insert fresh slots.
    """
    year = int(payload["year"])
    current_week = int(payload["current_week"])
    weeks_raw = payload.get("weeks") or {}
    # Normalize week keys to strings like exported JSON
    weeks: dict[str, Any] = {str(k): v for k, v in weeks_raw.items()}

    now = _now_iso()
    client.table("seasons").upsert(
        {"year": year, "current_week": current_week, "updated_at": now},
        on_conflict="year",
    ).execute()

    # Draft picks (one row per drafted player for the year)
    draft_rows = payload.get("draft") or []
    client.table("draft_picks").delete().eq("year", year).execute()
    seen: set[str] = set()
    rows = []
    for d in draft_rows:
        name = str(d.get("playerName", "")).strip()
        if not name or name in seen:
            continue
        seen.add(name)
        rows.append(
            {
                "year": year,
                "player_name": name,
                "round": int(d.get("round", 0) or 0),
                "pick": int(d.get("pick", 0) or 0),
                "drafted_by": d.get("draftedBy"),
            }
        )
    if rows:
        client.table("draft_picks").upsert(rows, on_conflict="year,player_name").execute()

    teams_meta = _collect_teams_from_weeks(weeks)
    if teams_meta:
        team_rows = [
            {"espn_id": eid, "year": year, "name": meta["name"], "owner": meta["owner"]}
            for eid, meta in sorted(teams_meta.items())
        ]
        client.table("teams").upsert(team_rows, on_conflict="espn_id,year").execute()

    team_map_res = client.table("teams").select("id, espn_id").eq("year", year).execute()
    id_by_espn: dict[int, str] = {int(r["espn_id"]): r["id"] for r in (team_map_res.data or [])}

    matchup_rows: list[dict[str, Any]] = []
    ordered_matchups: list[tuple[int, dict[str, Any]]] = []
    for wk_str in sorted(weeks.keys(), key=lambda x: int(x)):
        wk = int(wk_str)
        games = weeks.get(wk_str) or []
        if not isinstance(games, list):
            continue
        for m in games:
            away = m.get("away") or {}
            home = m.get("home") or {}
            aid = int(away.get("id", 0))
            hid = int(home.get("id", 0))
            if aid == 0 or hid == 0:
                continue
            if aid not in id_by_espn or hid not in id_by_espn:
                continue
            row = {
                "year": year,
                "week": wk,
                "away_team_id": id_by_espn[aid],
                "home_team_id": id_by_espn[hid],
                "away_score": float(away.get("score", 0) or 0),
                "home_score": float(home.get("score", 0) or 0),
                "away_projected": float(away.get("projected", 0) or 0),
                "home_projected": float(home.get("projected", 0) or 0),
            }
            # Only live ESPN pulls carry the bracket. Old data-{year}.json files
            # don't, and re-seeding from one mustn't wipe the stored value.
            if "playoffTier" in m:
                row["playoff_tier"] = m.get("playoffTier") or "NONE"
            matchup_rows.append(row)
            ordered_matchups.append((wk, m))

    if matchup_rows:
        client.table("matchups").upsert(
            matchup_rows,
            on_conflict="year,week,away_team_id,home_team_id",
        ).execute()

    mid_res = (
        client.table("matchups")
        .select("id, week, away_team_id, home_team_id")
        .eq("year", year)
        .execute()
    )
    matchup_key_to_id: dict[tuple[int, str, str], str] = {}
    for r in mid_res.data or []:
        matchup_key_to_id[(int(r["week"]), r["away_team_id"], r["home_team_id"])] = r["id"]

    for (wk, m) in ordered_matchups:
        away = m.get("away") or {}
        home = m.get("home") or {}
        aid = id_by_espn.get(int(away.get("id", 0)))
        hid = id_by_espn.get(int(home.get("id", 0)))
        if not aid or not hid:
            continue
        mid = matchup_key_to_id.get((wk, aid, hid))
        if not mid:
            continue
        client.table("player_slots").delete().eq("matchup_id", mid).execute()
        slot_rows: list[dict[str, Any]] = []
        slot_rows.extend(_player_slot_rows(mid, team_side="away", lineup=away.get("lineup") or []))
        slot_rows.extend(_player_slot_rows(mid, team_side="home", lineup=home.get("lineup") or []))
        if slot_rows:
            client.table("player_slots").insert(slot_rows).execute()


def sync_player_season(client: Client, year: int, rows_in: list[dict[str, Any]]) -> None:
    """Replace full-season player stat lines for a year (rostered + free agents)."""
    client.table("player_season").delete().eq("year", year).execute()
    seen: set[str] = set()
    rows = []
    for f in rows_in:
        name = str(f.get("playerName", "")).strip()
        if not name or name in seen:
            continue
        seen.add(name)
        rows.append(
            {
                "year": year,
                "player_name": name,
                "position": str(f.get("position", "")),
                "pro_team": str(f.get("proTeam", "")),
                "total_points": float(f.get("points", 0) or 0),
                "games": int(f.get("games", 0) or 0),
                "stats": f.get("stats") or {},
            }
        )
    # insert in batches
    for i in range(0, len(rows), 500):
        client.table("player_season").upsert(
            rows[i : i + 500], on_conflict="year,player_name"
        ).execute()


def sync_free_agents(client: Client, year: int, fa_list: list[dict[str, Any]]) -> None:
    """Replace the free-agent stat lines for a year."""
    client.table("free_agents").delete().eq("year", year).execute()
    seen: set[str] = set()
    rows = []
    for f in fa_list:
        name = str(f.get("playerName", "")).strip()
        if not name or name in seen:
            continue
        seen.add(name)
        rows.append(
            {
                "year": year,
                "player_name": name,
                "position": str(f.get("position", "")),
                "pro_team": str(f.get("proTeam", "")),
                "total_points": float(f.get("points", 0) or 0),
                "stats": f.get("stats") or {},
            }
        )
    if rows:
        client.table("free_agents").upsert(rows, on_conflict="year,player_name").execute()


def sync_schedule(
    client: Client,
    year: int,
    schedule: list[dict[str, Any]],
    min_week: int,
) -> None:
    """Upsert skeleton (0-score) matchup rows for future weeks so the full
    schedule is visible before games are played. Only weeks strictly greater
    than `min_week` are upserted, so played/current data is never overwritten;
    the stale-row cleanup below also covers `min_week` itself.
    """
    if not schedule:
        return
    team_res = client.table("teams").select("id, espn_id").eq("year", year).execute()
    id_by_espn: dict[int, str] = {
        int(r["espn_id"]): r["id"] for r in (team_res.data or [])
    }
    rows = []
    for g in schedule:
        wk = int(g.get("week", 0) or 0)
        if wk <= min_week:
            continue
        hid = id_by_espn.get(int(g.get("homeEspnId", 0) or 0))
        aid = id_by_espn.get(int(g.get("awayEspnId", 0) or 0))
        if not hid or not aid:
            continue
        rows.append(
            {
                "year": year,
                "week": wk,
                "home_team_id": hid,
                "away_team_id": aid,
                "home_score": 0,
                "away_score": 0,
                "home_projected": 0,
                "away_projected": 0,
                "playoff_tier": g.get("playoffTier") or "NONE",
            }
        )
    if rows:
        client.table("matchups").upsert(
            rows, on_conflict="year,week,away_team_id,home_team_id"
        ).execute()

    # Drop skeleton rows ESPN no longer has (the schedule was regenerated after
    # a change to the season length, or ESPN re-paired a playoff week once the
    # bracket was set), so no week ends up with stale extra games. The current
    # week is included: its consolation games can be re-paired the day it
    # starts, after its old skeleton rows were written. Only unplayed (0-0) rows
    # are removed, and only ones the schedule doesn't list, so a real game
    # that hasn't kicked off is kept.
    keep: set[tuple[int, Any, Any]] = set()
    for g in schedule:
        wk = int(g.get("week", 0) or 0)
        hid = id_by_espn.get(int(g.get("homeEspnId", 0) or 0))
        aid = id_by_espn.get(int(g.get("awayEspnId", 0) or 0))
        if wk >= min_week and hid and aid:
            keep.add((wk, hid, aid))
    existing = (
        client.table("matchups")
        .select("id, week, home_team_id, away_team_id, home_score, away_score")
        .eq("year", year)
        .gte("week", min_week)
        .execute()
    )
    stale = [
        r["id"]
        for r in (existing.data or [])
        if (r["week"], r["home_team_id"], r["away_team_id"]) not in keep
        and float(r["home_score"] or 0) == 0
        and float(r["away_score"] or 0) == 0
    ]
    if stale:
        client.table("matchups").delete().in_("id", stale).execute()
        print(f"  Removed {len(stale)} stale unplayed matchup row(s).")


def sync_pro_byes(client: Client, year: int, rows_in: list[dict[str, Any]]) -> None:
    """Upsert each NFL team's bye week for the season."""
    rows = [
        {"year": year, "pro_team": r["proTeam"], "bye_week": int(r["byeWeek"])}
        for r in rows_in
    ]
    if rows:
        client.table("pro_team_byes").upsert(
            rows, on_conflict="year,pro_team"
        ).execute()


def _manual_trades(year: int) -> list[dict[str, Any]]:
    """Trades ESPN's feed is missing (e.g. players moved by hand after a broken
    trade), kept in supabase/manual_trades.json in the same shape as the feed."""
    path = Path(__file__).resolve().parent / "manual_trades.json"
    if not path.exists():
        return []
    return list(json.loads(path.read_text()).get(str(year), []))


def sync_trades(client: Client, year: int, rows_in: list[dict[str, Any]]) -> None:
    """Replace a year's trades. ESPN's feed is the full season every time, so
    a vetoed or reversed trade simply drops out on the next sync. Manual trades
    from manual_trades.json are added on top."""
    seen: set[tuple[str, int]] = set()
    rows = []
    for t in [*rows_in, *_manual_trades(year)]:
        key = (str(t["tradeId"]), int(t["playerId"]))
        if key in seen or not t.get("date"):
            continue
        seen.add(key)
        rows.append(
            {
                "year": year,
                "trade_id": key[0],
                "traded_at": datetime.fromtimestamp(
                    int(t["date"]) / 1000, tz=timezone.utc
                ).isoformat(),
                "player_id": key[1],
                "player_name": str(t["playerName"]).strip(),
                "position": t.get("position") or None,
                "pro_team": t.get("proTeam") or None,
                "from_espn_id": int(t["fromTeam"]),
                "to_espn_id": int(t["toTeam"]),
            }
        )
    client.table("trade_players").delete().eq("year", year).execute()
    if rows:
        client.table("trade_players").insert(rows).execute()


def sync_trade_block(client: Client, year: int, rows_in: list[dict[str, Any]]) -> None:
    """Replace a year's trading block with ESPN's current one. ESPN only knows
    the present state, so whatever isn't flagged now is removed."""
    rows = [
        {
            "year": year,
            "player_id": int(r["playerId"]),
            "espn_id": int(r["teamId"]),
            "player_name": str(r["playerName"]).strip(),
            "position": r.get("position") or None,
            "pro_team": r.get("proTeam") or None,
            "status": r["status"],
        }
        for r in rows_in
    ]
    client.table("trade_block").delete().eq("year", year).execute()
    if rows:
        client.table("trade_block").insert(rows).execute()


def sync_rosters(client: Client, year: int, rows_in: list[dict[str, Any]]) -> None:
    """Make a year's rosters match ESPN's. Upserts first and only then deletes
    the players who left, so a page read mid-sync never sees an empty table
    (which would show every player as a free agent)."""
    rows = [
        {
            "year": year,
            "player_id": int(r["playerId"]),
            "espn_id": int(r["teamId"]),
            "player_name": str(r["playerName"]).strip(),
            "position": r.get("position") or None,
            "pro_team": r.get("proTeam") or None,
            "lineup_slot": r.get("lineupSlot") or None,
            "acquisition_type": r.get("acquisitionType") or None,
        }
        for r in rows_in
    ]
    if not rows:
        # An empty roster list means a bad ESPN response, not a league where
        # nobody has a player. Keep what's there.
        print(f"  Rosters: ESPN returned none for {year}; left as is")
        return
    client.table("rosters").upsert(rows, on_conflict="year,player_id").execute()
    keep = [r["player_id"] for r in rows]
    client.table("rosters").delete().eq("year", year).not_.in_("player_id", keep).execute()


def sync_free_agent_weeks(client: Client, year: int, rows_in: list[dict[str, Any]]) -> None:
    """Replace per-week free-agent stat lines for a year."""
    client.table("free_agent_week").delete().eq("year", year).execute()
    seen: set[tuple[int, str]] = set()
    rows = []
    for f in rows_in:
        name = str(f.get("playerName", "")).strip()
        week = int(f.get("week", 0) or 0)
        key = (week, name)
        if not name or week <= 0 or key in seen:
            continue
        seen.add(key)
        rows.append(
            {
                "year": year,
                "week": week,
                "player_name": name,
                "position": str(f.get("position", "")),
                "pro_team": str(f.get("proTeam", "")),
                "points": float(f.get("points", 0) or 0),
                "eligible_slots": f.get("eligibleSlots") or [],
            }
        )
    for i in range(0, len(rows), 500):
        client.table("free_agent_week").upsert(
            rows[i : i + 500], on_conflict="year,week,player_name"
        ).execute()


def _read_year_json(root: Path, year: int) -> dict[str, Any]:
    path = root / f"data-{year}.json"
    if not path.is_file():
        raise FileNotFoundError(f"Missing {path.name} at project root")
    with path.open(encoding="utf-8") as f:
        return json.load(f)


def main() -> None:
    root = _project_root()
    client = create_supabase_client()
    for year in (2024, 2025):
        print(f"Seeding {year}…")
        payload = _read_year_json(root, year)
        sync_year_payload(client, payload)
        print(f"Done {year}.")
    print("Seed complete.")


if __name__ == "__main__":
    main()
