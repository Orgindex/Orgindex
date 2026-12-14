// Isolated adapter SQL. Requires a dedicated journal on a test database.
const SELECT_CANDIDATES = `
SELECT ct.orgnr,c.name,d.city,d.address,d.company_status,ct.phone,ct.phone_origin,
 ct.website_url,ct.website_origin,ct.website_source_url,ct.phone_marketing_block_type
FROM orgindex_company_contacts ct JOIN orgindex_companies c USING(orgnr)
LEFT JOIN orgindex_company_details d USING(orgnr)
WHERE ct.orgnr > $1 AND ct.orgnr ~ '^[0-9]{2}[2-9][0-9]{7}
 AND ((ct.phone IS NULL AND ct.website_url IS NOT NULL)
   OR (ct.website_url IS NULL AND ct.phone IS NOT NULL))
 AND d.company_status IS DISTINCT FROM 9
 AND NOT EXISTS (SELECT 1 FROM orgindex_profile_queue_journal j
  WHERE j.orgnr=ct.orgnr AND (j.status IN ('saved','verified') OR j.next_attempt_at>now()))
 AND EXISTS (SELECT 1 FROM orgindex_annual_accounts a WHERE a.orgnr=ct.orgnr
 AND a.reporting_scope='company' AND a.currency='SEK' AND a.source='Bolagsverket'
 AND a.net_revenue>1000000 AND a.net_profit IS NOT NULL
 AND EXTRACT(YEAR FROM a.period_end)>=
 (SELECT EXTRACT(YEAR FROM max(b.period_end))-9 FROM orgindex_annual_accounts b
 WHERE b.orgnr=ct.orgnr AND b.reporting_scope='company' AND b.currency='SEK'))
ORDER BY ct.orgnr LIMIT 10`;
const SAVE = `
WITH changed AS (
 UPDATE orgindex_company_contacts ct SET
 phone=CASE WHEN $7 THEN $2 ELSE ct.phone END,
 phone_uri=CASE WHEN $7 THEN $3 ELSE ct.phone_uri END,
 phone_origin=CASE WHEN $7 THEN 'verified_site' ELSE ct.phone_origin END,
 phone_source_name=CASE WHEN $7 THEN 'Företagets officiella webbplats' ELSE ct.phone_source_name END,
 phone_source_url=CASE WHEN $7 THEN $5 ELSE ct.phone_source_url END,
 phone_verified_at=CASE WHEN $7 THEN now() ELSE ct.phone_verified_at END,
 website_url=CASE WHEN $8 THEN $4 ELSE ct.website_url END,
 website_origin=CASE WHEN $8 THEN 'verified_site' ELSE ct.website_origin END,
 website_source_name=CASE WHEN $8 THEN 'Företagets officiella webbplats' ELSE ct.website_source_name END,
 website_source_url=CASE WHEN $8 THEN $5 ELSE ct.website_source_url END,
 website_verified_at=CASE WHEN $8 THEN now() ELSE ct.website_verified_at END,
 updated_at=now()
 WHERE ct.orgnr=$1 AND ct.phone_marketing_block_type=1
 AND ct.phone IS NOT DISTINCT FROM $6 AND ct.phone_origin IS NOT DISTINCT FROM $9
 AND ct.website_url IS NOT DISTINCT FROM $10
 AND (NOT $7 OR ct.phone IS NULL OR ct.phone_origin='registry')
 AND (NOT $8 OR ct.website_url IS NULL)
 AND ($7 OR $8)
 AND NOT EXISTS (SELECT 1 FROM orgindex_profile_queue_journal j WHERE j.orgnr=ct.orgnr AND j.status IN ('saved','verified'))
 AND NOT EXISTS (SELECT 1 FROM orgindex_company_details d WHERE d.orgnr=ct.orgnr AND d.company_status=9)
 RETURNING ct.orgnr,ct.phone,ct.website_url
), journal AS (
 INSERT INTO orgindex_profile_queue_journal(orgnr,status,expected_phone,expected_website,source_url,saved_at)
 SELECT orgnr,'saved',phone,website_url,$5,now() FROM changed
 ON CONFLICT(orgnr) DO UPDATE SET status='saved',expected_phone=excluded.expected_phone,
 expected_website=excluded.expected_website,source_url=excluded.source_url,saved_at=excluded.saved_at,next_attempt_at=NULL
 WHERE orgindex_profile_queue_journal.status='held'
 RETURNING orgnr
)
SELECT orgnr FROM journal`;
const HOLD = `INSERT INTO orgindex_profile_queue_journal(orgnr,status,next_attempt_at)
 VALUES($1,'held',now()+interval '7 days') ON CONFLICT(orgnr) DO UPDATE
 SET next_attempt_at=excluded.next_attempt_at WHERE orgindex_profile_queue_journal.status='held'`;
const VERIFY = `UPDATE orgindex_profile_queue_journal SET status='verified',verified_at=now(),next_attempt_at=NULL
 WHERE orgnr=$1 AND status='saved' AND expected_phone=$2 AND expected_website=$3 RETURNING orgnr`;
const RETRY = HOLD.replace("interval '7 days'","interval '15 minutes'");
module.exports={SELECT_CANDIDATES,SAVE,HOLD,RETRY,VERIFY};
 AND ct.phone_marketing_block_type=1
 AND ((ct.phone IS NULL AND ct.website_url IS NOT NULL)
   OR (ct.website_url IS NULL AND ct.phone IS NOT NULL))
 AND d.company_status IS DISTINCT FROM 9
 AND NOT EXISTS (SELECT 1 FROM orgindex_profile_queue_journal j
  WHERE j.orgnr=ct.orgnr AND (j.status IN ('saved','verified') OR j.next_attempt_at>now()))
 AND EXISTS (SELECT 1 FROM orgindex_annual_accounts a WHERE a.orgnr=ct.orgnr
 AND a.reporting_scope='company' AND a.currency='SEK' AND a.source='Bolagsverket'
 AND a.net_revenue>1000000 AND a.net_profit IS NOT NULL
 AND EXTRACT(YEAR FROM a.period_end)>=
 (SELECT EXTRACT(YEAR FROM max(b.period_end))-9 FROM orgindex_annual_accounts b
 WHERE b.orgnr=ct.orgnr AND b.reporting_scope='company' AND b.currency='SEK'))
ORDER BY ct.orgnr LIMIT 10`;
const SAVE = `
WITH changed AS (
 UPDATE orgindex_company_contacts ct SET
 phone=CASE WHEN $7 THEN $2 ELSE ct.phone END,
 phone_uri=CASE WHEN $7 THEN $3 ELSE ct.phone_uri END,
 phone_origin=CASE WHEN $7 THEN 'verified_site' ELSE ct.phone_origin END,
 phone_source_name=CASE WHEN $7 THEN 'Företagets officiella webbplats' ELSE ct.phone_source_name END,
 phone_source_url=CASE WHEN $7 THEN $5 ELSE ct.phone_source_url END,
 phone_verified_at=CASE WHEN $7 THEN now() ELSE ct.phone_verified_at END,
 website_url=CASE WHEN $8 THEN $4 ELSE ct.website_url END,
 website_origin=CASE WHEN $8 THEN 'verified_site' ELSE ct.website_origin END,
 website_source_name=CASE WHEN $8 THEN 'Företagets officiella webbplats' ELSE ct.website_source_name END,
 website_source_url=CASE WHEN $8 THEN $5 ELSE ct.website_source_url END,
 website_verified_at=CASE WHEN $8 THEN now() ELSE ct.website_verified_at END,
 updated_at=now()
 WHERE ct.orgnr=$1 AND ct.phone_marketing_block_type=1
 AND ct.phone IS NOT DISTINCT FROM $6 AND ct.phone_origin IS NOT DISTINCT FROM $9
 AND ct.website_url IS NOT DISTINCT FROM $10
 AND (NOT $7 OR ct.phone IS NULL OR ct.phone_origin='registry')
 AND (NOT $8 OR ct.website_url IS NULL)
 AND ($7 OR $8)
 AND NOT EXISTS (SELECT 1 FROM orgindex_profile_queue_journal j WHERE j.orgnr=ct.orgnr AND j.status IN ('saved','verified'))
 AND NOT EXISTS (SELECT 1 FROM orgindex_company_details d WHERE d.orgnr=ct.orgnr AND d.company_status=9)
 RETURNING ct.orgnr,ct.phone,ct.website_url
), journal AS (
 INSERT INTO orgindex_profile_queue_journal(orgnr,status,expected_phone,expected_website,source_url,saved_at)
 SELECT orgnr,'saved',phone,website_url,$5,now() FROM changed
 ON CONFLICT(orgnr) DO UPDATE SET status='saved',expected_phone=excluded.expected_phone,
 expected_website=excluded.expected_website,source_url=excluded.source_url,saved_at=excluded.saved_at,next_attempt_at=NULL
 WHERE orgindex_profile_queue_journal.status='held'
 RETURNING orgnr
)
SELECT orgnr FROM journal`;
const HOLD = `INSERT INTO orgindex_profile_queue_journal(orgnr,status,next_attempt_at)
 VALUES($1,'held',now()+interval '7 days') ON CONFLICT(orgnr) DO UPDATE
 SET next_attempt_at=excluded.next_attempt_at WHERE orgindex_profile_queue_journal.status='held'`;
const VERIFY = `UPDATE orgindex_profile_queue_journal SET status='verified',verified_at=now(),next_attempt_at=NULL
 WHERE orgnr=$1 AND status='saved' AND expected_phone=$2 AND expected_website=$3 RETURNING orgnr`;
const RETRY = HOLD.replace("interval '7 days'","interval '15 minutes'");
module.exports={SELECT_CANDIDATES,SAVE,HOLD,RETRY,VERIFY};
