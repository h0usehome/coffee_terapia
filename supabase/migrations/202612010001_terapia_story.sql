begin;

alter table public.terapia_visits add column if not exists voided_at timestamptz;
create index if not exists terapia_valid_visits_user_date
  on public.terapia_visits (user_id, created_at) where voided_at is null;

create table public.terapia_story_guests (
  user_id bigint primary key,
  imported_at timestamptz not null default now()
);
create table public.terapia_achievements (
  user_id bigint not null,
  achievement text not null,
  earned_at timestamptz not null,
  historical boolean not null,
  seen_at timestamptz,
  primary key (user_id, achievement)
);
create table public.terapia_word_games (
  user_id bigint not null,
  day date not null,
  attempts jsonb not null default '[]'::jsonb,
  won boolean not null default false,
  primary key (user_id, day)
);
create table public.terapia_words_of_day (
  day date primary key,
  answer text not null check (char_length(answer) = 5)
);
create table public.terapia_season_dates (
  achievement text not null check (achievement in ('christmas', 'anniversary')),
  start_day date not null,
  end_day date not null check (end_day >= start_day),
  primary key (achievement, start_day)
);
create table public.terapia_event_qr_codes (
  code text primary key,
  event_id text not null,
  expires_at timestamptz not null
);
create table public.terapia_event_attendance (
  event_id text not null,
  user_id bigint not null,
  kind text not null,
  checked_at timestamptz not null,
  primary key (event_id, user_id)
);
create index on public.terapia_event_attendance (user_id);
alter table public.terapia_event_qr_codes enable row level security;
alter table public.terapia_event_attendance enable row level security;
revoke all on public.terapia_event_qr_codes, public.terapia_event_attendance from anon, authenticated;
alter table public.terapia_words_of_day enable row level security;
alter table public.terapia_season_dates enable row level security;
revoke all on public.terapia_words_of_day, public.terapia_season_dates from anon, authenticated;
alter table public.terapia_story_guests enable row level security;
alter table public.terapia_achievements enable row level security;
alter table public.terapia_word_games enable row level security;
revoke all on public.terapia_story_guests, public.terapia_achievements, public.terapia_word_games from anon, authenticated;
grant select, insert, update, delete on
  public.terapia_story_guests, public.terapia_achievements, public.terapia_word_games,
  public.terapia_words_of_day, public.terapia_season_dates, public.terapia_event_qr_codes,
  public.terapia_event_attendance to service_role;

-- Preserve the existing QR rules, but consume the code and record the visit in one transaction.
create function public.terapia_redeem_cup(p_user_id bigint, p_code text)
returns text language plpgsql set search_path = '' as $redeem$
declare
  stamp public.terapia_codes%rowtype;
  signed_at timestamptz;
begin
  perform pg_advisory_xact_lock(hashtextextended('terapia:guest:' || p_user_id, 0));
  select * into stamp from public.terapia_codes where code = p_code for update;
  if not found then return 'missing'; end if;
  signed_at := clock_timestamp();
  if not coalesce(stamp.reusable, false) then
    if stamp.used_at is not null then return 'used'; end if;
    if stamp.expires_at < signed_at then return 'expired'; end if;
    if exists (select 1 from public.terapia_visits where user_id = p_user_id
      and code like 'TR-%' and created_at > signed_at - interval '5 minutes' and voided_at is null)
    then return 'cooldown'; end if;
    update public.terapia_codes set used_by = p_user_id, used_at = signed_at where code = p_code;
  end if;
  insert into public.terapia_visits (user_id, code, created_at) values (p_user_id, p_code, signed_at);
  return 'ok';
end;
$redeem$;

-- Read the same local schedule used by the Mini App. Check-in opens an hour before a timed event.
create function public.terapia_checkin_kind(p_event_id text, p_now timestamptz)
returns text language plpgsql set search_path = '' as $window$
declare
  event jsonb;
  local_day date;
  start_time timestamptz;
  end_time timestamptz;
  explicit_end timestamptz;
  duration_minutes numeric;
begin
  select item into event
  from public.terapia_content c
  cross join lateral jsonb_array_elements(case when jsonb_typeof(c.data::jsonb) = 'array' then c.data::jsonb else '[]'::jsonb end) item
  where c.key = 'events' and item->>'id' = p_event_id
    and coalesce(item->>'hidden', 'false') <> 'true'
  limit 1;
  if event is null or coalesce(event->>'date', '') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' then return null; end if;
  local_day := (event->>'date')::date;
  if event->>'time' ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$' then
    start_time := (local_day + (event->>'time')::time) at time zone 'Europe/Minsk';
  end if;
  if event->>'endTime' ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$' then
    explicit_end := (coalesce(nullif(event->>'endDate', ''), event->>'date')::date
      + (event->>'endTime')::time) at time zone 'Europe/Minsk';
  end if;
  if event->>'durationMinutes' ~ '^[0-9]+(\.[0-9]+)?$' then
    duration_minutes := (event->>'durationMinutes')::numeric;
  end if;
  end_time := case
    when explicit_end > coalesce(start_time, local_day::timestamp at time zone 'Europe/Minsk') then explicit_end
    when start_time is not null and duration_minutes > 0 then start_time + duration_minutes * interval '1 minute'
    else (local_day + 1)::timestamp at time zone 'Europe/Minsk' end;
  if p_now < coalesce(start_time - interval '1 hour', local_day::timestamp at time zone 'Europe/Minsk')
    or p_now >= end_time then return null; end if;
  return coalesce(nullif(event->>'kind', ''), case when coalesce(event->>'booking', 'app') = 'app' then 'music' else 'other' end);
exception when invalid_datetime_format or datetime_field_overflow or numeric_value_out_of_range then
  return null;
end;
$window$;

create function public.terapia_issue_event_qr(p_event_id text, p_code text)
returns timestamptz language plpgsql set search_path = '' as $issue$
declare
  issued_at timestamptz := clock_timestamp();
  expiry timestamptz := issued_at + interval '2 minutes';
begin
  if public.terapia_checkin_kind(p_event_id, issued_at) is null then return null; end if;
  delete from public.terapia_event_qr_codes where expires_at <= issued_at;
  insert into public.terapia_event_qr_codes (code, event_id, expires_at) values (p_code, p_event_id, expiry);
  return expiry;
end;
$issue$;

create function public.terapia_confirm_attendance(p_user_id bigint, p_event_id text, p_code text)
returns text language plpgsql set search_path = '' as $checkin$
declare
  checked timestamptz := clock_timestamp();
  event_kind text := public.terapia_checkin_kind(p_event_id, checked);
begin
  if event_kind is null then return 'closed'; end if;
  if not exists (select from public.terapia_event_qr_codes
    where code = p_code and event_id = p_event_id and expires_at > checked)
  then return 'invalid'; end if;
  insert into public.terapia_event_attendance (event_id, user_id, kind, checked_at)
    values (p_event_id, p_user_id, event_kind, checked) on conflict do nothing;
  return case when found then 'ok' else 'already' end;
end;
$checkin$;

-- The answer comes from the private Edge Function. Direct calls are restricted to service_role.
create function public.terapia_story_state(
  p_user_id bigint, p_day date, p_answer text,
  p_ack text[] default array[]::text[], p_guess text default null, p_turn integer default null
)
returns jsonb language plpgsql set search_path = '' as $story$
declare
  today date;
  answer_word text;
  clock_now timestamptz;
  first_import boolean;
  eligible boolean;
  game public.terapia_word_games%rowtype;
  won_count integer;
  first_tries integer;
  played_count integer;
  previous_games jsonb;
  music_count bigint;
  workshop_count bigint;
  event_count bigint;
  counts jsonb;
  cards jsonb;
  historical_pending boolean;
  mistake text;
  marks text[];
  remaining text[];
  i integer;
  j integer;
begin
  perform pg_advisory_xact_lock(hashtextextended('terapia:guest:' || p_user_id, 0));
  clock_now := clock_timestamp();
  today := (clock_now at time zone 'Europe/Minsk')::date;
  if today <> p_day then return jsonb_build_object('retry', true); end if;

  insert into public.terapia_story_guests (user_id) values (p_user_id) on conflict do nothing;
  first_import := found;
  select exists (
    select 1 from public.terapia_visits where user_id = p_user_id and voided_at is null
      and created_at >= today::timestamp at time zone 'Europe/Minsk'
      and created_at < (today + 1)::timestamp at time zone 'Europe/Minsk'
  ) into eligible;
  select * into game from public.terapia_word_games where user_id = p_user_id and day = today;
  select answer into answer_word from public.terapia_words_of_day where day = today;
  if not found then
    insert into public.terapia_words_of_day (day, answer) values (today, p_answer) on conflict do nothing;
    select answer into answer_word from public.terapia_words_of_day where day = today;
  end if;

  if p_guess is not null then
    if not eligible then
      mistake := 'Сначала добавьте подтверждённую кружку за сегодня';
    elsif coalesce(game.won, false) or coalesce(jsonb_array_length(game.attempts), 0) >= 6 then
      mistake := 'Игра на сегодня уже завершена';
    elsif p_turn is distinct from coalesce(jsonb_array_length(game.attempts),0) then
      mistake := 'Попытки обновились. Проверьте игровое поле';
    elsif char_length(p_guess) <> 5 or char_length(answer_word) <> 5 then
      mistake := 'Введите слово из пяти букв';
    else
      marks := array_fill('absent'::text, array[5]);
      remaining := array_fill(null::text, array[5]);
      for i in 1..5 loop
        if substr(p_guess,i,1) = substr(answer_word,i,1) then marks[i] := 'exact';
        else remaining[i] := substr(answer_word,i,1);
        end if;
      end loop;
      for i in 1..5 loop
        if marks[i] = 'exact' then continue; end if;
        j := array_position(remaining, substr(p_guess,i,1));
        if j is not null then
          marks[i] := 'near';
          remaining[j] := null;
        end if;
      end loop;
      insert into public.terapia_word_games as g (user_id, day, attempts, won)
      values (p_user_id, today, jsonb_build_array(jsonb_build_object('guess', p_guess, 'marks', marks)), p_guess = answer_word)
      on conflict (user_id, day) do update set attempts = g.attempts || excluded.attempts, won = excluded.won
      returning * into game;
    end if;
  end if;

  select count(*), count(*) filter (where won), count(*) filter (where won and jsonb_array_length(attempts) = 1)
    into played_count, won_count, first_tries
    from public.terapia_word_games where user_id = p_user_id;

  select count(*), count(*) filter (where kind = 'music'), count(*) filter (where kind = 'workshop')
    into event_count, music_count, workshop_count
    from public.terapia_event_attendance where user_id = p_user_id;

  select coalesce(jsonb_agg(to_jsonb(previous) order by previous.day desc), '[]'::jsonb) into previous_games
  from (
    select day, won, jsonb_array_length(attempts) as tries
    from public.terapia_word_games
    where user_id = p_user_id and day < today
    order by day desc limit 7
  ) previous;

  with visits as (
    select created_at, created_at at time zone 'Europe/Minsk' as local_time
    from public.terapia_visits where user_id = p_user_id and voided_at is null
  ), days as (
    select local_time::date as day, count(*) as cups,
      bool_or(extract(hour from local_time) >= 5 and extract(hour from local_time) < 12) as morning,
      lag(local_time::date) over (order by local_time::date) as previous
    from visits group by local_time::date
  ), winters as (
    select count(*) as days from days where extract(month from day) in (12,1,2)
    group by extract(year from day) - case when extract(month from day) < 3 then 1 else 0 end
  ), metrics as (
    select coalesce(sum(cups),0) as cups, count(*) as days, count(*) filter (where morning) as mornings,
      coalesce(max(cups),0) as double_cup, count(*) filter (where extract(isodow from day) >= 6) as weekend,
      case when bool_or(day - previous >= 30) then 1 else 0 end as returned,
      case when today >= (min(day) + interval '1 year')::date then 1 else 0 end as year,
      coalesce((select max(days) from winters),0) as winter,
      count(*) filter (where extract(month from day) between 3 and 5) as spring,
      count(*) filter (where extract(month from day) between 6 and 8) as summer,
      count(*) filter (where extract(month from day) between 9 and 11) as autumn
    from days
  ), catalog as (
    select rule.* from metrics cross join lateral (values
      ('cup-1',cups,1),('cup-5',cups,5),('cup-10',cups,10),('cup-25',cups,25),
      ('cup-50',cups,50),('cup-100',cups,100),('cup-200',cups,200),('cup-365',cups,365),
      ('mornings',mornings,5),('double',double_cup,2),('week',days,7),('weekends',weekend,5),
      ('return',returned,1),('month',days,30),('year',year,1),
      ('music-1',music_count,1),('music-3',music_count,3),('events-5',event_count,5),('workshop',workshop_count,1),
      ('word-1',won_count,1),('word-first',first_tries,1),('word-10',won_count,10),
      ('word-25',won_count,25),('word-50',won_count,50),
      ('winter-1',winter,1),('winter-5',winter,5),('spring',spring,1),('summer',summer,1),('autumn',autumn,1)
    ) as rule(id, progress, target)
    union all
    select season.achievement,
      max(case when exists (
        select 1 from days where day between season.start_day and season.end_day
      ) then 1 else 0 end)::bigint, 1
    from public.terapia_season_dates season
    group by season.achievement
  ), cleared as (
    delete from public.terapia_achievements a using catalog c
    where a.user_id = p_user_id and a.achievement = c.id and c.progress < c.target
  ), awarded as (
    insert into public.terapia_achievements (user_id, achievement, earned_at, historical)
    select p_user_id, id, clock_now, first_import and p_guess is null
    from catalog where progress >= target
    on conflict do nothing
  )
  select jsonb_object_agg(id, least(progress, target)) into counts from catalog;

  update public.terapia_achievements set seen_at = clock_now
  where user_id = p_user_id and seen_at is null
    and (achievement = any(p_ack) or (historical and 'historical' = any(p_ack)));
  select jsonb_object_agg(achievement, jsonb_build_object('date', earned_at, 'unseen', seen_at is null and not historical)),
    coalesce(bool_or(historical and seen_at is null), false) into cards, historical_pending
    from public.terapia_achievements where user_id = p_user_id;
  return jsonb_build_object(
    'revision', extract(epoch from clock_now), 'progress', counts, 'cards', coalesce(cards,'{}'::jsonb), 'historical', historical_pending,
    'game', jsonb_build_object(
      'day', today, 'eligible', eligible,
      'attempts', coalesce(game.attempts, '[]'::jsonb), 'won', coalesce(game.won,false),
      'finished', coalesce(game.won,false) or coalesce(jsonb_array_length(game.attempts),0) >= 6,
      'answer', case when coalesce(game.won,false) or coalesce(jsonb_array_length(game.attempts),0) >= 6 then answer_word end,
      'played', played_count, 'wins', won_count, 'history', previous_games, 'error', mistake
    )
  );
end;
$story$;

revoke all on function public.terapia_checkin_kind(text, timestamptz) from public, anon, authenticated;
revoke all on function public.terapia_issue_event_qr(text, text) from public, anon, authenticated;
revoke all on function public.terapia_confirm_attendance(bigint, text, text) from public, anon, authenticated;
grant execute on function public.terapia_checkin_kind(text, timestamptz) to service_role;
grant execute on function public.terapia_issue_event_qr(text, text) to service_role;
grant execute on function public.terapia_confirm_attendance(bigint, text, text) to service_role;
revoke all on function public.terapia_redeem_cup(bigint, text) from public, anon, authenticated;
revoke all on function public.terapia_story_state(bigint, date, text, text[], text, integer) from public, anon, authenticated;
grant execute on function public.terapia_redeem_cup(bigint, text) to service_role;
grant execute on function public.terapia_story_state(bigint, date, text, text[], text, integer) to service_role;

commit;
