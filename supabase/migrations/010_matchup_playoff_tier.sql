-- ESPN's bracket for each game (schedule[].playoffTierType), so the site can
-- tell the playoff games that matter from the consolation games:
--   NONE                        regular season
--   WINNERS_BRACKET             the championship bracket (round 1, semis, final)
--   WINNERS_CONSOLATION_LADDER  placement games between teams knocked out of it
--                               (the 5th-place game, the 3rd-place game)
--   LOSERS_CONSOLATION_LADDER   the teams that missed the playoffs
-- Null = not synced yet. Written by the daily sync (box scores for played and
-- current weeks, the mMatchupScore schedule for future weeks).
alter table public.matchups add column if not exists playoff_tier text;
