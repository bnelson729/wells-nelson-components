-- Prints one line per problem in a site's schema; no output means it passed.
--   psql "$SUPABASE_DB_URL" -v schema=<schema> -v allow_anonymous=false -f ops/sql/security-lint.sql
-- allow_anonymous=true only for a schema built for anonymous sign-in (a site with no accounts).
-- Run by the shared Database workflow (site-database.yml) every night, and by hand from the site's
-- Actions tab after applying a migration.

-- Every table has row level security.
select format('Table %I.%I has no row level security', n.nspname, c.relname)
from pg_class c
join pg_namespace n on n.oid = c.relnamespace
where n.nspname = :'schema' and c.relkind in ('r', 'p') and not c.relrowsecurity

union all

-- Signed-out callers (anon) can't touch any table.
select format('anon has %s on table %I.%I', p.privilege, n.nspname, c.relname)
from pg_class c
join pg_namespace n on n.oid = c.relnamespace
cross join unnest(array['SELECT', 'INSERT', 'UPDATE', 'DELETE']) as p(privilege)
where n.nspname = :'schema' and c.relkind in ('r', 'p', 'v') and has_table_privilege('anon', c.oid, p.privilege)

union all

-- ... nor call any function but report_client_error (trigger functions can't be called).
select format('anon can execute %s', p.oid::regprocedure)
from pg_proc p
join pg_namespace n on n.oid = p.pronamespace
where n.nspname = :'schema'
  and p.prorettype <> 'trigger'::regtype
  and p.proname <> 'report_client_error'
  and has_function_privilege('anon', p.oid, 'EXECUTE')

union all

-- Security definer functions pin their search_path.
select format('Security definer function %s has no search_path', p.oid::regprocedure)
from pg_proc p
join pg_namespace n on n.oid = p.pronamespace
where n.nspname = :'schema'
  and p.prosecdef
  and not exists (select 1 from unnest(coalesce(p.proconfig, '{}')) as c(setting) where c.setting like 'search_path=%')

union all

-- Anonymous sign-in is project-wide, and gives a visitor the authenticated role with no email. So
-- every policy that lets signed-in users in must also keep anonymous ones out: by checking a
-- confirmed email (current_email(), email_confirmed_at) or is_anonymous, itself or through a
-- function that does, or under a restrictive "no anonymous users" policy on its table.
select format('Policy "%s" on %I.%I lets anonymous users in: add the restrictive "no anonymous users" policy', p.policyname, p.schemaname, p.tablename)
from pg_policies p
where :'allow_anonymous' <> 'true'
  and p.schemaname = :'schema'
  and p.permissive = 'PERMISSIVE'
  and p.roles && array['authenticated', 'public']::name[]
  and concat_ws(' ', p.qual, p.with_check) !~* '(is_anonymous|email_confirmed_at|current_email\s*\()'
  and not exists (
    select 1
    from pg_proc f
    join pg_namespace fn on fn.oid = f.pronamespace
    where fn.nspname in (p.schemaname, 'public')
      and f.prosrc ~* '(is_anonymous|email_confirmed_at|current_email\s*\()'
      and concat_ws(' ', p.qual, p.with_check) ~* ('\m' || f.proname || '\s*\(')
  )
  and not exists (
    select 1
    from pg_policies r
    where r.schemaname = p.schemaname
      and r.tablename = p.tablename
      and r.permissive = 'RESTRICTIVE'
      and r.roles && array['authenticated', 'public']::name[]
      and r.cmd in ('ALL', p.cmd)
      and concat_ws(' ', r.qual, r.with_check) ~* 'is_anonymous'
  );
