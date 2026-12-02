-- Pick'ems (beta): each franchise predicts the winner of every matchup in the
-- upcoming week. One row per (season, week, picker, matchup); resubmitting
-- inside the Tue 5 AM → Thu 5 PM ET window upserts on that key, so a changed
-- pick replaces the old one.
--
-- Teams are franchise espn_ids (teams.espn_id), not teams.id: the picker is the
-- team chosen in the site's "pick your team" cookie, and the picked winner is
-- one of the matchup's two franchises. Grading happens at read time against
-- the matchup's final scores, so nothing here needs updating when games end.
--
-- matchup_id cascades: the sync only deletes a matchup when ESPN drops a future,
-- unplayed game from the schedule, and a pick on a game that no longer exists
-- should go with it (a restrict FK would make that sync step fail instead).
create table if not exists public.pickems (
  id bigint generated always as identity primary key,
  year integer not null,
  week integer not null,
  picker_espn_id integer not null,
  matchup_id integer not null references public.matchups(id) on delete cascade,
  picked_espn_id integer not null,
  submitted_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (year, week, picker_espn_id, matchup_id)
);

create index if not exists pickems_matchup_idx on public.pickems (matchup_id);

alter table public.pickems enable row level security;

-- Public read (anon key), like every other table. No write policies: picks are
-- written only by the site's server action with the service role, which
-- enforces the submission window.
drop policy if exists "pickems_public_read" on public.pickems;
create policy "pickems_public_read"
  on public.pickems for select
  using (true);
