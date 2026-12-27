// Isolated adapter SQL. Requires a dedicated journal on a test database.
const SELECT_CANDIDATES = `
SELECT ct.orgnr,c.name,d.city,d.address,d.company_status,ct.phone,ct.phone_origin,
 ct.website_url,ct.website_origin,ct.website_source_url,ct.phone_marketing_block_type
FROM orgindex_company_contacts ct JOIN orgindex_companies c USING(orgnr)
LEFT JOIN orgindex_company_details d USING(orgnr)
WHERE ct.orgnr > $1 AND ct.orgnr ~ '^[0-9]{2}[2-9][0-9]{7}$' AND ct.phone_marketing_block_type=1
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
// Rank by tier first, then restore stable orgnr order for the worker cursor.
const SELECT_RANKED = `
SELECT * FROM (
 SELECT ct.orgnr,c.name,d.city,d.address,d.company_status,ct.phone,ct.phone_origin,
  ct.website_url,ct.website_origin,ct.website_source_url,ct.phone_marketing_block_type,
  CASE WHEN finance.preferred THEN 'preferred' ELSE 'fallback' END AS tier
 FROM orgindex_company_contacts ct
 JOIN orgindex_companies c USING(orgnr)
 LEFT JOIN orgindex_company_details d USING(orgnr)
 LEFT JOIN orgindex_profile_queue_journal j USING(orgnr)
 JOIN LATERAL (
  SELECT bool_or(a.net_revenue>1000000) AS preferred,
   bool_or(a.net_revenue BETWEEN 0 AND 1000000 AND a.period_end>=current_date-interval '4 years') AS fallback
  FROM orgindex_annual_accounts a
  WHERE a.orgnr=ct.orgnr AND a.reporting_scope='company' AND a.currency='SEK'
   AND a.source='Bolagsverket' AND a.net_profit IS NOT NULL AND a.net_revenue IS NOT NULL
   AND EXTRACT(YEAR FROM a.period_end)>=(SELECT EXTRACT(YEAR FROM max(b.period_end))-9
    FROM orgindex_annual_accounts b WHERE b.orgnr=ct.orgnr AND b.reporting_scope='company' AND b.currency='SEK')
 ) finance ON (finance.preferred IS TRUE OR (finance.fallback IS TRUE AND j.orgnr IS NULL))
 WHERE ct.orgnr>$1 AND ct.orgnr ~ '^[0-9]{2}[2-9][0-9]{7}$'
  AND ct.phone IS NULL AND ct.phone_marketing_block_type=1
  AND ct.website_origin='verified_site' AND ct.website_url IS NOT NULL
  AND d.company_status IS DISTINCT FROM 9
  AND (j.orgnr IS NULL OR (j.status='held' AND (j.next_attempt_at IS NULL OR j.next_attempt_at<=now())))
 ORDER BY finance.preferred DESC NULLS LAST,ct.orgnr LIMIT 10
) picked ORDER BY orgnr`;
async function loadCandidates(client,cursor){
 if(!/^\d{10}$/.test(cursor))throw Error('bad queue cursor');
 const rows=(await client.query(SELECT_RANKED,[cursor])).rows;
 const preferred=rows.filter(row=>row.tier==='preferred').length;
 return {rows,preferred,fallback:rows.length-preferred};
}
const SELECT_PUBLISHED = `
SELECT ct.orgnr,c.name,d.city,d.address,d.company_status,ct.phone,ct.phone_origin,
 ct.website_url,ct.website_origin,ct.website_source_url,ct.phone_marketing_block_type
FROM unnest($1::text[]) AS ids(orgnr)
JOIN orgindex_company_contacts ct USING(orgnr)
JOIN orgindex_companies c USING(orgnr)
LEFT JOIN orgindex_company_details d USING(orgnr)
LEFT JOIN orgindex_profile_queue_journal j USING(orgnr)
WHERE ct.phone_marketing_block_type=1 AND d.company_status IS DISTINCT FROM 9
 AND (ct.website_url IS NULL OR ct.phone IS NULL OR ct.phone_origin='registry')
 AND (j.orgnr IS NULL OR (j.status='held' AND (j.next_attempt_at IS NULL OR j.next_attempt_at<=now())))
 AND $2::boolean = EXISTS (
  SELECT 1 FROM orgindex_annual_accounts a
  WHERE a.orgnr=ct.orgnr AND a.reporting_scope='company' AND a.currency='SEK'
   AND a.source='Bolagsverket' AND a.net_revenue>1000000 AND a.net_profit IS NOT NULL
   AND a.period_end>=current_date-interval '4 years'
 )
ORDER BY ct.orgnr LIMIT $3`;
const KNOWN_CONTACT_JOINS = `
JOIN orgindex_companies c USING(orgnr)
LEFT JOIN orgindex_company_details d USING(orgnr)
LEFT JOIN orgindex_profile_queue_journal j USING(orgnr)
`;

// Keep the bridge's ordered scan on contacts and fetch at most one matching
// row per company from each supporting table. The general joins can make
// PostgreSQL materialize those tables before returning a small batch.
const CONTACTBOT_JOINS = `
JOIN LATERAL (
 SELECT name FROM orgindex_companies WHERE orgnr=ct.orgnr LIMIT 1
) c ON true
LEFT JOIN LATERAL (
 SELECT city,address,company_status FROM orgindex_company_details WHERE orgnr=ct.orgnr LIMIT 1
) d ON true
LEFT JOIN LATERAL (
 SELECT orgnr,status FROM orgindex_profile_queue_journal WHERE orgnr=ct.orgnr LIMIT 1
) j ON true
`;

function knownContactsSql(heldFilter, joins = KNOWN_CONTACT_JOINS) {
 return `
SELECT ct.orgnr,c.name,d.city,d.address,d.company_status,ct.phone,ct.phone_origin,
 ct.website_url,ct.website_origin,ct.website_source_url,ct.phone_marketing_block_type
FROM orgindex_company_contacts ct
${joins}
WHERE ct.orgnr > $1
 AND ct.website_url LIKE 'https://%' AND ct.website_origin IN ('registry','verified_site')
 AND ct.phone_marketing_block_type=1 AND d.company_status IS DISTINCT FROM 9
 AND (ct.phone IS NULL OR ct.phone_origin='registry')
 AND (j.orgnr IS NULL OR (j.status='held'${heldFilter}))
 AND $2::boolean = EXISTS (
  SELECT 1 FROM orgindex_annual_accounts a
  WHERE a.orgnr=ct.orgnr AND a.reporting_scope='company' AND a.currency='SEK'
   AND a.source='Bolagsverket' AND a.net_revenue>1000000 AND a.net_profit IS NOT NULL
   AND a.period_end>=current_date-interval '4 years'
 )
ORDER BY ct.orgnr LIMIT $3
`;
}
const SELECT_KNOWN_CONTACTS = knownContactsSql(" AND (j.next_attempt_at IS NULL OR j.next_attempt_at<=now())");
const SELECT_CONTACTBOT_CANDIDATES = knownContactsSql('', CONTACTBOT_JOINS);
// Same minimum financial evidence as the public API/complete() contract.
// The newest relevant company/SEK row anchors the ten-year window.
const PROFILE_ACCOUNT_GATE=`
 AND COALESCE((
  SELECT EXTRACT(YEAR FROM max(period_end) FILTER (
    WHERE net_revenue IS NOT NULL AND net_profit IS NOT NULL
  )) >= EXTRACT(YEAR FROM max(period_end))-9
  FROM orgindex_annual_accounts
  WHERE orgnr=ct.orgnr AND reporting_scope='company' AND currency='SEK'
    AND (net_revenue IS NOT NULL OR net_profit IS NOT NULL
      OR profit_after_financial_items IS NOT NULL OR total_assets IS NOT NULL OR equity IS NOT NULL)
 ), false)
`;
function withProfileAccounts(query) {
 const tail='ORDER BY ct.orgnr LIMIT $3';
 if(!query.includes(tail))throw Error('missing_profile_account_gate_anchor');
 return query.replace(tail,PROFILE_ACCOUNT_GATE+tail);
}
// Keep each lookup driven by the caller's bounded page of published IDs.
const PUBLISHED_CONTACT_PAGE = `
FROM unnest($1::text[]) AS ids(orgnr)
JOIN LATERAL (
 SELECT * FROM orgindex_company_contacts WHERE orgnr=ids.orgnr LIMIT 1
) ct ON true`;
const PUBLISHED_SUPPORTING_ROWS = CONTACTBOT_JOINS.replace(
 'SELECT orgnr,status FROM', 'SELECT orgnr,status,next_attempt_at FROM'
);
const PUBLISHED_FINANCIAL_QUERY = withProfileAccounts(SELECT_PUBLISHED)
 .replace(`FROM unnest($1::text[]) AS ids(orgnr)
JOIN orgindex_company_contacts ct USING(orgnr)`, PUBLISHED_CONTACT_PAGE)
 .replace(KNOWN_CONTACT_JOINS.trim(), PUBLISHED_SUPPORTING_ROWS.trim())
 .replace("AND a.period_end>=current_date-interval '4 years'", "AND a.period_end>=current_date-interval '4 years' OFFSET 0");
// V10 may take one early retry after a newer explicitly sourced SCB phone
// observation, when the company still needs a website. Do not shorten every
// seven-day hold or retry merely on a generic contact update. A new HOLD
// advances next_attempt_at, so the same observation cannot qualify again.
const FRESH_SCB_PHONE_AFTER_HOLD = `
 OR (j.status='held'
  AND j.next_attempt_at>now()+interval '1 day'
  AND j.next_attempt_at<=now()+interval '7 days'
  AND ct.website_url IS NULL
  AND ct.phone_origin='registry' AND ct.phone_source_name='SCB'
  AND ct.phone_source_url='https://www.scb.se/vara-tjanster/bestall-data-och-statistik/foretagsregistret/avgiftsfria-uppgifter-i-foretagsregistret/'
  AND ct.phone IS NOT NULL AND ct.phone_uri LIKE 'tel:+46%'
  AND ct.phone_verified_at>=current_date-interval '30 days'
  AND ct.phone_verified_at<=now()
  AND ct.phone_verified_at>j.next_attempt_at-interval '7 days')
`;
const HELD_ELIGIBILITY = "(j.orgnr IS NULL OR (j.status='held' AND (j.next_attempt_at IS NULL OR j.next_attempt_at<=now())))";
if(!PUBLISHED_FINANCIAL_QUERY.includes(HELD_ELIGIBILITY))throw Error('missing_profile_held_gate_anchor');
const SELECT_PUBLISHED_WITH_ACCOUNTS = PUBLISHED_FINANCIAL_QUERY.replace(
 HELD_ELIGIBILITY, HELD_ELIGIBILITY.slice(0,-1)+FRESH_SCB_PHONE_AFTER_HOLD+')'
);
const SELECT_KNOWN_CONTACTS_WITH_ACCOUNTS = PUBLISHED_FINANCIAL_QUERY.replace(
 "AND (ct.website_url IS NULL OR ct.phone IS NULL OR ct.phone_origin='registry')",
 `AND ct.website_url LIKE 'https://%' AND ct.website_origin IN ('registry','verified_site')
 AND (ct.phone IS NULL OR ct.phone_origin='registry')`
);
function preverifiedContactsSql(orgnrFilter, allowScbPhone=false) {
 // Both origins are already accepted by the public company API. A recent,
 // explicitly sourced SCB registry phone does not need to be relabelled as
 // verified_site to qualify beside an independently verified website.
 const phoneOrigin=allowScbPhone?`(ct.phone_origin='verified_site' OR (
  ct.phone_origin='registry' AND ct.phone_source_name='SCB'
  AND ct.phone_source_url='https://www.scb.se/vara-tjanster/bestall-data-och-statistik/foretagsregistret/avgiftsfria-uppgifter-i-foretagsregistret/'
  AND ct.phone_verified_at>=current_date-interval '30 days'
  AND ct.website_verified_at>=current_date-interval '90 days'
  AND ct.phone_uri LIKE 'tel:+46%' AND NULLIF(btrim(ct.website_source_name),'') IS NOT NULL
 ))`:"ct.phone_origin='verified_site'";
 return `
SELECT ct.orgnr,ct.phone AS expected_phone,ct.website_url AS expected_website,
 ct.phone_source_url AS source_url
FROM orgindex_company_contacts ct
WHERE ${orgnrFilter}
 AND ${phoneOrigin} AND ct.website_origin='verified_site'
 AND ct.phone_marketing_block_type=1 AND ct.phone IS NOT NULL AND ct.website_url LIKE 'https://%'
 AND ct.phone_source_url LIKE 'https://%' AND ct.website_source_url LIKE 'https://%'
 AND ct.phone_verified_at IS NOT NULL AND ct.website_verified_at IS NOT NULL
 AND NOT EXISTS (SELECT 1 FROM orgindex_company_details d WHERE d.orgnr=ct.orgnr AND d.company_status=9)
 AND NOT EXISTS (SELECT 1 FROM orgindex_profile_queue_journal j WHERE j.orgnr=ct.orgnr AND j.status<>'held')
 AND EXISTS (
  SELECT 1 FROM orgindex_annual_accounts a
  WHERE a.orgnr=ct.orgnr AND a.reporting_scope='company' AND a.currency='SEK'
   AND a.source='Bolagsverket' AND a.net_revenue IS NOT NULL AND a.net_profit IS NOT NULL
   AND a.period_end>=current_date-interval '4 years'
 )
`;
}
const SELECT_PREVERIFIED_CONTACTS = preverifiedContactsSql('ct.orgnr > $1') + ' ORDER BY ct.orgnr LIMIT $2';
const SELECT_READY_CONTACTS = preverifiedContactsSql('true',true)
 .replace('FROM orgindex_company_contacts ct', PUBLISHED_CONTACT_PAGE)
 .replace("d.company_status=9)", "d.company_status=9 OFFSET 0)")
 .replace("j.status<>'held')", "j.status<>'held' OFFSET 0)")
 .replace("AND a.period_end>=current_date-interval '4 years'", "AND a.period_end>=current_date-interval '4 years' OFFSET 0")
 + ' ORDER BY ct.orgnr LIMIT $2';
function enqueuePreverifiedContactsSql(allowScbPhone=false) {
 return `
INSERT INTO orgindex_profile_queue_journal(orgnr,status,expected_phone,expected_website,source_url,saved_at)
SELECT orgnr,'saved',expected_phone,expected_website,source_url,now()
FROM (${preverifiedContactsSql('ct.orgnr = ANY($1::text[])',allowScbPhone)}) eligible
ON CONFLICT(orgnr) DO UPDATE SET status='saved',expected_phone=excluded.expected_phone,
 expected_website=excluded.expected_website,source_url=excluded.source_url,
 saved_at=excluded.saved_at,next_attempt_at=NULL
WHERE orgindex_profile_queue_journal.status='held'
RETURNING orgnr`;
}
const ENQUEUE_PREVERIFIED_CONTACTS = enqueuePreverifiedContactsSql();
const ENQUEUE_READY_CONTACTS = enqueuePreverifiedContactsSql(true);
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
// One statement per batch: keep the original expected-value and status guards.
// No success is counted unless PostgreSQL returns the changed row.
const VERIFY_BATCH = `
WITH input AS (
 SELECT * FROM unnest($1::text[], $2::text[], $3::text[], $4::boolean[])
 AS v(orgnr,expected_phone,expected_website,ok)
)
UPDATE orgindex_profile_queue_journal j
SET status=CASE WHEN v.ok THEN 'verified' ELSE j.status END,
 verified_at=CASE WHEN v.ok THEN now() ELSE j.verified_at END,
 next_attempt_at=CASE WHEN v.ok THEN NULL ELSE now()+interval '15 minutes' END
FROM input v
WHERE j.orgnr=v.orgnr AND j.status='saved'
 AND j.expected_phone=v.expected_phone AND j.expected_website=v.expected_website
RETURNING j.orgnr,j.status`;
// Held/invalid and retry share the same journal status, but keep their distinct
// original retry delays; never overwrite saved or verified rows.
const HOLD_RETRY_BATCH = `
INSERT INTO orgindex_profile_queue_journal(orgnr,status,next_attempt_at)
SELECT v.orgnr,'held',
 CASE WHEN v.retry THEN now()+interval '15 minutes' ELSE now()+interval '7 days' END
FROM unnest($1::text[],$2::boolean[]) AS v(orgnr,retry)
ON CONFLICT(orgnr) DO UPDATE SET next_attempt_at=excluded.next_attempt_at
WHERE orgindex_profile_queue_journal.status='held'
RETURNING orgnr`;

module.exports={SELECT_CANDIDATES,SELECT_RANKED,SELECT_PUBLISHED,SELECT_KNOWN_CONTACTS,SELECT_CONTACTBOT_CANDIDATES,
 SELECT_PUBLISHED_WITH_ACCOUNTS,SELECT_KNOWN_CONTACTS_WITH_ACCOUNTS,
 SELECT_PREVERIFIED_CONTACTS,ENQUEUE_PREVERIFIED_CONTACTS,SELECT_READY_CONTACTS,ENQUEUE_READY_CONTACTS,loadCandidates,SAVE,HOLD,RETRY,VERIFY,VERIFY_BATCH,HOLD_RETRY_BATCH};
