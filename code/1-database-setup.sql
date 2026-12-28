-- OPEN BRAIN: database setup
--
-- Use this in a brand-new Supabase project:
--   SQL Editor > New query > paste this whole file > Run
-- It is safe to run more than once. It never removes anything.
-- When it works, the last line of the results says: Open Brain database is ready

-- 1. Features the brain needs ------------------------------------------------

create extension if not exists vector with schema extensions;    -- search by meaning
create extension if not exists pgcrypto with schema extensions;  -- random keys
create extension if not exists pg_net with schema extensions;    -- lets the database call the daily job
create extension if not exists pg_cron;                          -- schedules

-- 2. Tables ------------------------------------------------------------------

-- Short, standalone notes. This is the heart of the brain.
create table if not exists public.thoughts (
  id uuid primary key default gen_random_uuid(),
  content text not null,
  embedding extensions.vector(1536),
  metadata jsonb default '{}'::jsonb,
  created_at timestamptz default now(),
  updated_at timestamptz default now(),
  tsv tsvector generated always as (to_tsvector('english'::regconfig, content)) stored,
  version integer not null default 1
);

-- Old versions of changed or deleted thoughts, so nothing is lost by accident.
create table if not exists public.thoughts_history (
  id uuid primary key default gen_random_uuid(),
  thought_id uuid not null,
  content text not null,
  embedding extensions.vector(1536),
  metadata jsonb default '{}'::jsonb,
  version integer not null,
  operation text not null check (operation in ('update', 'delete')),
  archived_at timestamptz default now(),
  original_created_at timestamptz
);

-- Long documents: meeting notes, transcripts, reports.
create table if not exists public.sources (
  id uuid primary key default gen_random_uuid(),
  content text not null,
  embedding extensions.vector(1536),
  tsv tsvector generated always as (to_tsvector('english'::regconfig, content)) stored,
  source_type text not null,
  source_ref text,
  source_name text,
  source_url text,
  chunk_index integer default 0,
  metadata jsonb default '{}'::jsonb,
  source_updated_at timestamptz,
  ingested_at timestamptz default now(),
  promoted_to_thought_id uuid,
  unique (source_ref, chunk_index)
);

-- One line for every document the daily job handles.
create table if not exists public.promotion_log (
  id uuid primary key default gen_random_uuid(),
  ran_at timestamptz not null default now(),
  source_ref text,
  source_name text,
  source_type text,
  status text,
  n_extracted integer default 0,
  thought_ids uuid[] default '{}'::uuid[],
  note text
);

-- The weekly health reports.
create table if not exists public.janitor_report (
  id uuid primary key default gen_random_uuid(),
  ran_at timestamptz not null default now(),
  report_text text,
  report_json jsonb
);

-- 3. Indexes (these keep search fast) ----------------------------------------

create index if not exists thoughts_embedding_idx on public.thoughts using hnsw (embedding extensions.vector_cosine_ops);
create index if not exists thoughts_metadata_idx on public.thoughts using gin (metadata);
create index if not exists thoughts_created_at_idx on public.thoughts (created_at desc);
create index if not exists thoughts_tsv_idx on public.thoughts using gin (tsv);
create index if not exists thoughts_history_thought_id_idx on public.thoughts_history (thought_id);
create index if not exists thoughts_history_archived_at_idx on public.thoughts_history (archived_at desc);
create index if not exists sources_embedding_idx on public.sources using hnsw (embedding extensions.vector_cosine_ops);
create index if not exists sources_metadata_idx on public.sources using gin (metadata);
create index if not exists sources_tsv_idx on public.sources using gin (tsv);
create index if not exists sources_source_ref_idx on public.sources (source_ref);
create index if not exists sources_source_type_idx on public.sources (source_type);
create index if not exists sources_ingested_idx on public.sources (ingested_at desc);
create index if not exists promotion_log_ran_at_idx on public.promotion_log (ran_at desc);
create index if not exists janitor_report_ran_at_idx on public.janitor_report (ran_at desc);

-- 4. Privacy: lock every table -----------------------------------------------
-- Only your own Open Brain functions can read or write. The public cannot.

alter table public.thoughts enable row level security;
alter table public.thoughts_history enable row level security;
alter table public.sources enable row level security;
alter table public.promotion_log enable row level security;
alter table public.janitor_report enable row level security;

revoke all on public.thoughts, public.thoughts_history, public.sources,
  public.promotion_log, public.janitor_report from anon, authenticated;
grant usage on schema public to service_role;
grant select, insert, update, delete on public.thoughts, public.thoughts_history,
  public.sources, public.promotion_log, public.janitor_report to service_role;

-- 5. Keep "last updated" correct ---------------------------------------------

create or replace function public.update_updated_at()
returns trigger
language plpgsql
set search_path = ''
as $function$
begin
  new.updated_at = now();
  return new;
end;
$function$;

create or replace trigger thoughts_updated_at
  before update on public.thoughts
  for each row execute function public.update_updated_at();

-- 6. Search ------------------------------------------------------------------
-- Looks in both thoughts and documents. Combines meaning and exact words, then
-- favors fresher notes. [SYSTEM] and [IDENTITY] notes never fade.

create or replace function public.unified_brain_search(
  query_embedding extensions.vector,
  query_text text,
  match_count integer default 10,
  match_threshold double precision default 0.3,
  rrf_k integer default 60,
  vector_weight double precision default 0.7,
  text_weight double precision default 0.3,
  source_demotion double precision default 0.6
)
returns table (id uuid, content text, metadata jsonb, similarity double precision, created_at timestamptz, result_type text)
language plpgsql
set search_path = public, extensions
as $function$
begin
  return query

  -- Thoughts: by meaning
  with thought_vector as (
    select t.id as t_id, t.content as t_content, t.metadata as t_metadata,
      t.created_at as t_created_at,
      row_number() over (order by t.embedding <=> query_embedding) as rank
    from thoughts t
    where 1 - (t.embedding <=> query_embedding) > match_threshold
    order by t.embedding <=> query_embedding
    limit match_count * 2
  ),

  -- Thoughts: by words
  thought_text as (
    select t.id as t_id, t.content as t_content, t.metadata as t_metadata,
      t.created_at as t_created_at,
      row_number() over (order by ts_rank_cd(t.tsv, websearch_to_tsquery('english', query_text)) desc) as rank
    from thoughts t
    where t.tsv @@ websearch_to_tsquery('english', query_text)
    limit match_count * 2
  ),

  -- Thoughts: combined, with fading by label
  thought_combined as (
    select
      coalesce(tv.t_id, tt.t_id) as combined_id,
      coalesce(tv.t_content, tt.t_content) as combined_content,
      coalesce(tv.t_metadata, tt.t_metadata) as combined_metadata,
      coalesce(tv.t_created_at, tt.t_created_at) as combined_created_at,
      (
        (coalesce(vector_weight / (rrf_k + tv.rank), 0.0) +
         coalesce(text_weight / (rrf_k + tt.rank), 0.0))
        * (1.0 / (1.0 + (
          case
            when coalesce(tv.t_content, tt.t_content) like '[IDENTITY]%' then 0.0
            when coalesce(tv.t_content, tt.t_content) like '[SYSTEM]%' then 0.0
            when coalesce(tv.t_content, tt.t_content) like '[ACTIVE]%' then 0.01
            when coalesce(tv.t_content, tt.t_content) like '[REFERENCE]%' then 0.001
            else 0.003
          end
        ) * extract(epoch from (now() - coalesce(tv.t_created_at, tt.t_created_at))) / 86400.0))
      )::float as score,
      'thought'::text as combined_result_type
    from thought_vector tv
    full outer join thought_text tt on tv.t_id = tt.t_id
  ),

  -- Documents: by meaning
  source_vector as (
    select s.id as s_id, s.content as s_content, s.metadata as s_metadata,
      s.ingested_at as s_created_at,
      row_number() over (order by s.embedding <=> query_embedding) as rank
    from sources s
    where 1 - (s.embedding <=> query_embedding) > match_threshold
    order by s.embedding <=> query_embedding
    limit match_count * 2
  ),

  -- Documents: by words
  source_text as (
    select s.id as s_id, s.content as s_content, s.metadata as s_metadata,
      s.ingested_at as s_created_at,
      row_number() over (order by ts_rank_cd(s.tsv, websearch_to_tsquery('english', query_text)) desc) as rank
    from sources s
    where s.tsv @@ websearch_to_tsquery('english', query_text)
    limit match_count * 2
  ),

  -- Documents: combined, ranked a little below thoughts
  source_combined as (
    select
      coalesce(sv.s_id, st.s_id) as combined_id,
      coalesce(sv.s_content, st.s_content) as combined_content,
      coalesce(sv.s_metadata, st.s_metadata) as combined_metadata,
      coalesce(sv.s_created_at, st.s_created_at) as combined_created_at,
      (
        (coalesce(vector_weight / (rrf_k + sv.rank), 0.0) +
         coalesce(text_weight / (rrf_k + st.rank), 0.0))
        * source_demotion
        * (1.0 / (1.0 + 0.002 * extract(epoch from (now() - coalesce(sv.s_created_at, st.s_created_at))) / 86400.0))
      )::float as score,
      'source'::text as combined_result_type
    from source_vector sv
    full outer join source_text st on sv.s_id = st.s_id
  ),

  all_results as (
    select combined_id, combined_content, combined_metadata, score, combined_created_at, combined_result_type
    from thought_combined
    union all
    select combined_id, combined_content, combined_metadata, score, combined_created_at, combined_result_type
    from source_combined
  )

  select r.combined_id, r.combined_content, r.combined_metadata, r.score, r.combined_created_at, r.combined_result_type
  from all_results r
  order by r.score desc
  limit match_count;
end;
$function$;

-- 7. Weekly health check -----------------------------------------------------
-- Writes a report. It only suggests; it never changes or removes a thought.

create or replace function public.run_janitor()
returns uuid
language plpgsql
security definer
set search_path = public, extensions
as $function$
declare
  v_dups jsonb; v_stale jsonb; v_oversized jsonb; v_undef jsonb;
  v_unpromoted int; v_old_sources int; v_identity_due boolean; v_identity jsonb;
  v_total int; v_tasks int; v_week int; v_sources int; v_active int;
  v_text text; v_id uuid;
begin
  select coalesce(jsonb_agg(row_to_json(d)), '[]'::jsonb) into v_dups from (
    select a.id as id_a, b.id as id_b,
           round((1 - (a.embedding <=> b.embedding))::numeric, 4) as cosine,
           left(a.content, 80) as preview_a, left(b.content, 80) as preview_b,
           case when length(a.content) >= length(b.content) then a.id else b.id end as suggested_keeper
    from thoughts a
    join thoughts b on a.id < b.id and (1 - (a.embedding <=> b.embedding)) > 0.92
    order by cosine desc limit 40
  ) d;

  select coalesce(jsonb_agg(row_to_json(s)), '[]'::jsonb) into v_stale from (
    select id, left(content, 90) as preview,
           (now()::date - greatest(updated_at, created_at)::date) as days_stale
    from thoughts
    where content ~ '^\s*\[ACTIVE\]' and greatest(updated_at, created_at) < now() - interval '21 days'
    order by greatest(updated_at, created_at) asc
  ) s;

  select coalesce(jsonb_agg(row_to_json(o)), '[]'::jsonb) into v_oversized from (
    select id, length(content) as len, left(content, 80) as preview
    from thoughts where length(content) > 2000
      and content !~ '^\s*\[(SYSTEM|IDENTITY|REFERENCE)\]'
    order by length(content) desc
  ) o;

  select coalesce(jsonb_agg(row_to_json(u)), '[]'::jsonb) into v_undef from (
    select id, substring(content from '^\s*(\[[A-Za-z]+\])') as prefix, left(content, 80) as preview
    from thoughts
    where content ~ '^\s*\[[A-Za-z]+\]'
      and content !~ '^\s*\[(SYSTEM|IDENTITY|ACTIVE|REFERENCE)\]'
  ) u;

  select count(*) into v_unpromoted from sources
  where promoted_to_thought_id is null and (metadata->>'promotion_status') is null;

  select count(*) into v_old_sources from sources
  where ingested_at < now() - interval '12 months'
    and (promoted_to_thought_id is not null or (metadata->>'promotion_status') is not null);

  select count(*) into v_total from thoughts;
  select count(*) into v_tasks from thoughts where metadata->>'type' = 'task';
  select count(*) into v_week from thoughts where created_at > now() - interval '7 days';
  select count(*) into v_sources from sources;
  select count(*) into v_active from thoughts where content ~ '^\s*\[ACTIVE\]';

  v_identity_due := (extract(doy from now()) <= 7);
  if v_identity_due then
    select coalesce(jsonb_agg(row_to_json(i)), '[]'::jsonb) into v_identity from (
      select id, left(content, 90) as preview from thoughts where content ~ '^\s*\[IDENTITY\]' order by created_at
    ) i;
  else
    v_identity := '[]'::jsonb;
  end if;

  v_text :=
    'OPEN BRAIN WEEKLY HEALTH CHECK (suggestions only; nothing was changed)' || E'\n' ||
    'Vitals: ' || v_total || ' thoughts | ' || v_active || ' [ACTIVE] | ' || v_tasks ||
      ' tasks | ' || v_week || ' captured this week | ' || v_sources || ' document pieces (' ||
      v_unpromoted || ' waiting for the daily job)' || E'\n' ||
    '- Near-duplicate pairs: ' || jsonb_array_length(v_dups) || E'\n' ||
    '- [ACTIVE] notes not touched for 21+ days: ' || jsonb_array_length(v_stale) || E'\n' ||
    '- Thoughts over 2000 characters (expect 0): ' || jsonb_array_length(v_oversized) || E'\n' ||
    '- Labels that do not exist: ' || jsonb_array_length(v_undef) || E'\n' ||
    '- Handled documents older than 12 months: ' || v_old_sources || E'\n' ||
    case when v_identity_due then '- YEARLY: check all [IDENTITY] notes for outdated facts ('
      || jsonb_array_length(v_identity) || ')' || E'\n' else '' end ||
    'To act on this, paste it into your AI together with the details column.';

  insert into public.janitor_report (report_text, report_json)
  values (v_text, jsonb_build_object(
    'vitals', jsonb_build_object('thoughts', v_total, 'active', v_active, 'tasks', v_tasks,
              'captured_this_week', v_week, 'sources', v_sources, 'unpromoted', v_unpromoted),
    'near_duplicates', v_dups, 'stale_active', v_stale, 'oversized', v_oversized,
    'undefined_prefixes', v_undef, 'retention_old_sources', v_old_sources,
    'identity_review_due', v_identity_due, 'identity_thoughts', v_identity
  ))
  returning id into v_id;
  return v_id;
end;
$function$;

-- 8. Private password between the database and the daily job ------------------
-- Created automatically and kept in Supabase Vault. You never need to see it.

select vault.create_secret(encode(extensions.gen_random_bytes(32), 'hex'), 'promote_trigger_token')
where not exists (select 1 from vault.secrets where name = 'promote_trigger_token');

create or replace function public.verify_promote_token(candidate text)
returns boolean
language sql
security definer
set search_path = ''
as $function$
  select exists (
    select 1 from vault.decrypted_secrets
    where name = 'promote_trigger_token'
      and decrypted_secret = candidate
  );
$function$;

-- 9. Only your own functions may use these -----------------------------------

revoke execute on function public.unified_brain_search(extensions.vector, text, integer, double precision, integer, double precision, double precision, double precision) from public, anon, authenticated;
revoke execute on function public.run_janitor() from public, anon, authenticated;
revoke execute on function public.verify_promote_token(text) from public, anon, authenticated;
revoke execute on function public.update_updated_at() from public, anon, authenticated;
grant execute on function public.unified_brain_search(extensions.vector, text, integer, double precision, integer, double precision, double precision, double precision) to service_role;
grant execute on function public.run_janitor() to service_role;
grant execute on function public.verify_promote_token(text) to service_role;

-- 10. Weekly schedule: Mondays at 08:00 UTC ----------------------------------

select cron.schedule('janitor-weekly', '0 8 * * 1', 'select public.run_janitor();');

-- Done -----------------------------------------------------------------------

select 'Open Brain database is ready' as result;
