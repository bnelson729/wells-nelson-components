-- The hours in the last day when report_client_error's cap of 300 an hour was reached
-- (psql -v schema=<schema>): reports after that were dropped, so the digest undercounts them.
select to_char(date_trunc('hour', created_at), 'YYYY-MM-DD HH24:00 UTC')
from :"schema".client_errors
where created_at > now() - interval '24 hours'
group by date_trunc('hour', created_at)
having count(*) >= 300
order by 1;
