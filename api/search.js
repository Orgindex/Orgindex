const { Pool } = require('pg');
const { industries } = require('../data/sni-2025.json');
const aliases = {
  elektriker:['43210'], snickare:['43320'], snikare:['43320'], byggfirma:['41000'], vvs:['43221','43222','43223'],
  värmepumpar:['43221','43223'], målare:['43341'], fastighetsbolag:['68201','68202','68203','68209'],
  bilverkstad:['95311','95312'], redovisning:['69201'], städning:['81210'],
  flyttfirma:['49420'], frisör:['96210'], restaurang:['56110','56120'], tandläkare:['86230'],
  trädgård:['81300'], transport:['49410'], vitvaror:['27510','27520'], vitvaruindustri:['27510','27520']
};
const sizeRanges = {
  'revenue-1-10': ['revenue', 1000000, 10000000],
  'revenue-10-25': ['revenue', 10000000, 25000000],
  'revenue-25-100': ['revenue', 25000000, 100000000],
  'revenue-100-plus': ['revenue', 100000000, null],
  'employees-0': ['employees', 0, 0],
  'employees-1-5': ['employees', 1, 5],
  'employees-5-20': ['employees', 5, 20],
  'employees-20-50': ['employees', 20, 50],
  'employees-50-plus': ['employees', 50, null],
};
let pool;
const getPool = () => pool || (pool = new Pool({connectionString:process.env.DATABASE_URL,max:2,connectionTimeoutMillis:5000,idleTimeoutMillis:10000,statement_timeout:8000}));
module.exports = async (req,res) => {
  res.setHeader('Cache-Control','no-store');
  if(req.method !== 'GET') return res.status(405).end();
  const q=typeof req.query.q==='string'?req.query.q.trim().replace(/\s+/g,' '):'';
  const industry=typeof req.query.industry==='string'?req.query.industry.trim().toLowerCase():'';
  const city=typeof req.query.city==='string'?req.query.city.trim():'';
  const suggest=req.query.suggest==='1';
  const size = req.query.size ?? '';
  if (typeof size !== 'string' || size.length > 200) {
    return res.status(400).json({error:'Välj en giltig bolagsstorlek'});
  }
  const selected = size ? [...new Set(size.split(','))] : [];
  if (selected.some(key => !Object.hasOwn(sizeRanges, key))) {
    return res.status(400).json({error:'Välj en giltig bolagsstorlek'});
  }
  const ranges = selected.map(key => {
    const [metric, minimum, maximum] = sizeRanges[key];
    return {metric, minimum, maximum};
  });
  const filtersRevenue = ranges.some(range => range.metric === 'revenue');
  const filtersEmployees = ranges.some(range => range.metric === 'employees');
  const sizeOnly = ranges.length > 0 && !industry && !city && !q && !suggest;
  if((((!industry&&!city&&!sizeOnly)||suggest)&&q.length<2)||q.length>100||industry.length>100||city.length>100) return res.status(400).json({error:'Ange minst två tecken i företagsnamnet'});
  try {
    const p=getPool();
    const digits=q.replace(/-/g,'');
    const numeric=/^\d{2,10}$/.test(digits)&&/^[\d-]+$/.test(q);
    const limit=suggest?8:100;
    if (sizeOnly) {
      const values = [];
      function rangeFilter(metric, column, upperBound) {
        const conditions = ranges.filter(range => range.metric === metric).map(range => {
          const minimum = '$' + values.push(range.minimum);
          if (range.maximum === null) return `${column} >= ${minimum}`;
          const maximum = '$' + values.push(range.maximum);
          return `(${column} >= ${minimum} AND ${column} ${upperBound} ${maximum})`;
        });
        return conditions.length ? '(' + conditions.join(' OR ') + ')' : 'true';
      }
      const revenueFilter = rangeFilter('revenue', 'net_revenue', '<');
      const employeeFilter = rangeFilter('employees', 'employees', '<=');
      const {rows} = await p.query(`
        WITH metrics AS (
          SELECT orgnr,
            (array_agg(net_revenue ORDER BY period_end DESC, period_start DESC)
              FILTER (WHERE currency='SEK' AND net_revenue IS NOT NULL))[1] AS net_revenue,
            (array_agg(employees ORDER BY period_end DESC, period_start DESC))[1] AS employees
          FROM orgindex_annual_accounts
          WHERE reporting_scope='company' AND orgnr ~ '^[0-9]{2}[2-9][0-9]{7}$'
          GROUP BY orgnr
        ), top_companies AS MATERIALIZED (
          SELECT orgnr, net_revenue FROM metrics
          WHERE ${revenueFilter} AND ${employeeFilter}
            AND EXISTS (SELECT 1 FROM orgindex_companies c WHERE c.orgnr=metrics.orgnr)
          ORDER BY net_revenue DESC NULLS LAST, orgnr LIMIT 100
        )
        SELECT c.orgnr,c.name,c.source,d.sni
        FROM top_companies t JOIN orgindex_companies c USING (orgnr)
        LEFT JOIN orgindex_company_details d USING (orgnr)
        ORDER BY t.net_revenue DESC NULLS LAST, c.orgnr`, values);
      return res.json({companies:rows.map(({sni,...c})=>({...c,industry:industries[(sni||'').replace('.','')]})),suggested:false,coverage:'Vald bolagsstorlek'});
    }
    if (!suggest && (industry || city || ranges.length)) {
      const codes = !industry ? [] : Object.hasOwn(aliases,industry) ? aliases[industry] : Object.entries(industries)
        .filter(([code,name]) => code.startsWith(industry.replace('.', '')) || name.toLocaleLowerCase('sv-SE').includes(industry))
        .map(([code]) => code);
      const rankByRevenue = Boolean(industry && !q);
      const needsRevenue = rankByRevenue || filtersRevenue;
      const revenueFilter = filtersRevenue ? `AND EXISTS (
        SELECT 1 FROM jsonb_to_recordset($7::jsonb) AS band(metric text, minimum numeric, maximum numeric)
        WHERE metric='revenue' AND latest.net_revenue >= minimum
          AND (maximum IS NULL OR latest.net_revenue < maximum)
      )` : '';
      const employeeFilter = filtersEmployees ? `AND EXISTS (
        SELECT 1 FROM jsonb_to_recordset($7::jsonb) AS band(metric text, minimum numeric, maximum numeric)
        WHERE metric='employees' AND staff.employees >= minimum
          AND (maximum IS NULL OR staff.employees <= maximum)
      )` : '';
      const values = [codes,q,digits,city,!industry,limit];
      if (ranges.length) values.push(JSON.stringify(ranges));
      const {rows} = (!industry || codes.length) ? await p.query(
        `SELECT c.orgnr,c.name,c.source,d.sni FROM orgindex_companies c LEFT JOIN orgindex_company_details d USING(orgnr)
         ${needsRevenue ? `LEFT JOIN LATERAL (
           SELECT net_revenue FROM orgindex_annual_accounts
           WHERE orgnr=c.orgnr AND reporting_scope='company' AND currency='SEK' AND net_revenue IS NOT NULL
           ORDER BY period_end DESC, period_start DESC
           LIMIT 1
         ) latest ON true` : ''}
         ${filtersEmployees ? `LEFT JOIN LATERAL (
           SELECT employees FROM orgindex_annual_accounts
           WHERE orgnr=c.orgnr AND reporting_scope='company'
           ORDER BY period_end DESC, period_start DESC, imported_at DESC
           LIMIT 1
         ) staff ON true` : ''}
         WHERE ($4='' OR lower(trim(d.city))=lower($4)) AND ($5 OR replace(d.sni,'.','')=ANY($1::text[])) AND c.orgnr ~ '^[0-9]{2}[2-9][0-9]{7}$'
         AND (strpos(lower(c.name),lower($2))>0 OR c.orgnr=$3)
         ${revenueFilter}
         ${employeeFilter}
         ORDER BY ${rankByRevenue ? 'latest.net_revenue DESC NULLS LAST, ' : ''}c.orgnr LIMIT $6`, values) : {rows:[]};
      return res.json({companies:rows.map(({sni,...c})=>({...c,industry:industries[(sni||'').replace('.','')]})),suggested:false,coverage:[industry,city].filter(Boolean).join(' · ')});
    }
    const query=numeric?
      "SELECT orgnr,name,source FROM orgindex_companies WHERE orgnr LIKE $1 || '%' AND orgnr ~ '^[0-9]{2}[2-9][0-9]{7}$' ORDER BY orgnr LIMIT $2":
      "SELECT orgnr,name,source FROM orgindex_companies WHERE lower(name) LIKE '%' || replace(replace(replace(lower($1),'!','!!'),'%','!%'),'_','!_') || '%' ESCAPE '!' AND orgnr ~ '^[0-9]{2}[2-9][0-9]{7}$' ORDER BY CASE WHEN lower(name)=lower($1) THEN 0 WHEN strpos(lower(name),lower($1))=1 THEN 1 ELSE 2 END,length(name),name,orgnr LIMIT $2";
    let result=await p.query(query,[numeric?digits:q,limit]);
    if (!numeric && !result.rows.some(row => row.name.toLowerCase() === q.toLowerCase())) {
      const withoutPeriods = q.replace(/\./g, '');
      if (withoutPeriods.length >= 3) {
        const normalized = await p.query(
          "SELECT orgnr,name,source FROM orgindex_companies WHERE replace(lower(name), '.', '') LIKE $1 || '%' ESCAPE '!' AND orgnr ~ '^[0-9]{2}[2-9][0-9]{7}$' ORDER BY length(name),name,orgnr LIMIT $2",
          [withoutPeriods.toLowerCase().replace(/[!%_]/g, character => `!${character}`), limit]
        );
        const matches = new Map();
        for (const row of [...normalized.rows, ...result.rows]) matches.set(row.orgnr, row);
        result.rows = [...matches.values()].slice(0, limit);
      }
    }
    let suggested=false;
    if(!numeric && q.length>=4 && result.rows.length===0){
      result=await p.query("SELECT orgnr,name,source FROM orgindex_companies WHERE lower(name) %> lower($1) AND orgnr ~ '^[0-9]{2}[2-9][0-9]{7}$' ORDER BY word_similarity(lower($1),lower(name)) DESC,length(name),name,orgnr LIMIT $2",[q,limit]);
      suggested=result.rows.length>0;
    }
    return res.json({companies:result.rows.map(c=>({...c,industry:c.orgnr==='5560094178'?'Vitvaruindustri – hushållsapparater':null})),suggested,coverage:'Företagsregister – namn och organisationsnummer'});
  } catch(e) {
    console.error('Company search failed',e.code||e.name);
    return res.status(503).json({error:'Namnsökningen är tillfälligt otillgänglig'});
  }
};
