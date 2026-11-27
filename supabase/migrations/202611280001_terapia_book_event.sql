begin;

create or replace function public.terapia_book_event(p_event_id text, p_user_id bigint, p_seats text[])
returns text
language plpgsql
set search_path = ''
as $booking$
declare
  event jsonb;
  event_date date;
  starts_at timestamptz;
  ends_at timestamptz;
  explicit_end timestamptz;
  duration_minutes numeric;
  mode text;
begin
  if p_event_id is null or p_user_id is null
     or coalesce(cardinality(p_seats), 0) not between 1 and 8
     or exists (
       select 1 from unnest(p_seats) as selected(seat)
       where seat is null or seat !~ '^[0-9]{1,2}[A-Z]$'
     ) then
    return 'invalid_seats';
  end if;

  -- Serialize updates for the same event, and hold the content row until the booking commits.
  perform pg_advisory_xact_lock(hashtextextended('terapia:booking:' || p_event_id, 0));
  select item into event
  from public.terapia_content content
  cross join lateral jsonb_array_elements(
    case when jsonb_typeof(content.data::jsonb) = 'array' then content.data::jsonb else '[]'::jsonb end
  ) as items(item)
  where content.key = 'events' and item->>'id' = p_event_id
  for share of content;

  if event is null or event->>'hidden' = 'true' then return 'not_found'; end if;
  mode := coalesce(nullif(event->>'booking', ''),
                   case when coalesce(event->>'kind', '') = '' then 'app' end);
  if mode is distinct from 'app' or coalesce(event->>'kind', '') not in ('', 'music') then
    return 'direct_only';
  end if;

  if coalesce(event->>'date', '') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' then return 'not_found'; end if;
  begin
    event_date := (event->>'date')::date;
    if event->>'time' ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$' then
      starts_at := (event_date + (event->>'time')::time) at time zone 'Europe/Minsk';
    end if;
    if event->>'endTime' ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$' then
      explicit_end := (coalesce(nullif(event->>'endDate', '')::date, event_date)
                      + (event->>'endTime')::time) at time zone 'Europe/Minsk';
    end if;
    if event->>'durationMinutes' ~ '^[0-9]+(\.[0-9]+)?$' then
      duration_minutes := (event->>'durationMinutes')::numeric;
    end if;

    ends_at := case
      when explicit_end > coalesce(starts_at, event_date::timestamp at time zone 'Europe/Minsk') then explicit_end
      when starts_at is not null and duration_minutes > 0 then starts_at + duration_minutes * interval '1 minute'
      else (event_date + 1)::timestamp at time zone 'Europe/Minsk'
    end;
  exception when datetime_field_overflow or invalid_datetime_format or numeric_value_out_of_range then
    return 'not_found';
  end;
  if clock_timestamp() >= ends_at then return 'ended'; end if;

  if event->>'occ' = 'all' then return 'full'; end if;
  if jsonb_typeof(event->'occ') = 'array' and (event->'occ') ?| p_seats then return 'taken'; end if;

  -- If a seat was taken, the whole block is rolled back, including the deletion.
  begin
    delete from public.terapia_bookings where event_id = p_event_id and user_id = p_user_id;
    insert into public.terapia_bookings (event_id, user_id, seat)
      select p_event_id, p_user_id, seat from unnest(p_seats) as selected(seat);
  exception when unique_violation then
    return 'taken';
  end;

  return 'ok';
end;
$booking$;

revoke execute on function public.terapia_book_event(text, bigint, text[]) from public, anon, authenticated;
grant execute on function public.terapia_book_event(text, bigint, text[]) to service_role;

commit;
