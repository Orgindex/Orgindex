/* Orgindex: local suggestions, rendered without extra database requests. */
(function (root) {
 'use strict';
 // Examples from the existing SCB register snapshot, exact SNI and post town,
 // checked 11 December 2026. These are examples, not rankings or endorsements.
 const examples = {
  "43223|göteborg": [
    [
      "5562606482",
      "EB Kylservice i Väst AB"
    ],
    [
      "5568447972",
      "Jakobs Kylservice AB"
    ],
    [
      "5566698451",
      "Kyl-Effekt AB"
    ],
    [
      "5567901557",
      "Francks Kylindustri i Göteborg AB"
    ],
    [
      "5562262419",
      "Carrier Refrigeration Sweden AB"
    ],
    [
      "5592512056",
      "KVM Göteborg AB"
    ]
  ],
  "43320|lerum": [
    [
      "5568519754",
      "Joakim Äärlaht snickeri AB"
    ],
    [
      "5569430720",
      "Lerum Bygg och Snickerier AB"
    ],
    [
      "5569592099",
      "F Wennbergs Bygg & Snickeri AB"
    ],
    [
      "5569901803",
      "Dergården Byggteknik AB"
    ],
    [
      "5569296469",
      "Lerum Byggservice AB"
    ],
    [
      "5564279395",
      "Almekärrs Byggnads AB"
    ]
  ],
  "43210|göteborg": [
    [
      "5562138775",
      "ELEKTRA ELTEKNIK I GÖTEBORG AKTIEBOLAG"
    ],
    [
      "5562090851",
      "EL-TEAM JOHANSSON OCH BJURSTRÖM AKTIEBOLAG"
    ],
    [
      "5563005734",
      "Westman El i Göteborg AB"
    ],
    [
      "5561056986",
      "LUNDBY EL AKTIEBOLAG"
    ],
    [
      "5560493263",
      "Emil Lundgren AB"
    ],
    [
      "5561106799",
      "EX-TE EL AKTIEBOLAG"
    ]
  ]
};
 // Narrow secondary activity previously verified in the official SCB record.
 // Keep it separate from the primary SNI and the website's self-description.
 const secondary = {
  '5566733472': { code: '43223', primary: '43221', label: 'Kyl- och frysinstallationsarbeten' },
 };
 const personSafeOrgnr = /^[0-9]{2}[2-9][0-9]{7}$/;
 const safeCity = /^[\p{L}\p{M}][\p{L}\p{M} .'-]{0,59}$/u;
 const catchAll = /(?:^|[^\p{L}])(?:övrig\p{L}*|annan|annat|diverse|ospecificerad\p{L}*)(?=$|[^\p{L}])/iu;
 const groupSize = 5; // Four suggestions even if the current company is on the shortlist.
 const indexPath = '/related-index/v1/';
 function normalizeCity(value) {
  return typeof value === 'string' ? value.normalize('NFC').trim().replace(/ +/g, ' ').toLocaleLowerCase('sv-SE') : '';
 }
 function normalizeCode(value) {
  return typeof value === 'string' ? value.trim().replace('.', '') : '';
 }
 function isUsefulIndustry(label) {
  return typeof label === 'string' && Boolean(label.trim()) && !catchAll.test(label);
 }
 function shardFor(key) {
  let hash = 2166136261;
  for (let i = 0; i < key.length; i++) hash = Math.imul(hash ^ key.charCodeAt(i), 16777619);
  return (hash & 255).toString(16).padStart(2, '0');
 }
 function selectPeers(group, ownId) {
  const seen = new Set([ownId]);
  const peers = [];
  for (const candidate of Array.isArray(group) ? group : []) {
   if (!Array.isArray(candidate)) continue;
   const [id, name, canonical] = candidate;
   if (typeof id !== 'string' || !personSafeOrgnr.test(id) || seen.has(id) ||
       typeof name !== 'string' || !name.trim()) continue;
   seen.add(id);
   peers.push({ id, name, href: canonical === 1 ? '/bolag/' + id : '/foretag.html?orgnr=' + id });
   if (peers.length === groupSize - 1) break;
  }
  return peers;
 }
 function getRelated(company, displayCity, groups = examples) {
  const orgnr = company?.orgnr;
  const primary = normalizeCode(company?.sni);
  const city = typeof displayCity === 'string' ? displayCity.normalize('NFC').trim().replace(/ +/g, ' ') : '';
  if (typeof orgnr !== 'string' || !personSafeOrgnr.test(orgnr) || !/^[0-9]{5}$/.test(primary) ||
      primary === '00000' || !safeCity.test(city)) return null;
  const override = Object.hasOwn(secondary, orgnr) && secondary[orgnr].primary === primary ? secondary[orgnr] : null;
  const label = override?.label || (typeof company.industryName === 'string' ? company.industryName.trim() : '');
  if (!isUsefulIndustry(label)) return null;
  const code = override?.code || primary;
  const key = code + '|' + normalizeCity(city);
  const group = Object.hasOwn(groups, key) ? groups[key] : [];
  const params = new URLSearchParams({ bransch: code, ort: city, liknande: orgnr });
  return { key, city, label, peers: selectPeers(group, orgnr), href: '/?' + params + '#sok', secondary: Boolean(override) };
 }
 function basis(related) {
  return (related.secondary ? 'Sekundär registrerad bransch: ' : 'Registrerad bransch: ') +
   related.label + '. Bransch och postort kommer från SCB. Kontrollera vilka tjänster som erbjuds hos företagen.';
 }
 const moreLabel = peers => peers.length ? 'Sök fler företag i branschen' : 'Sök företag i branschen på samma ort';

 async function render(company, displayCity, document, load = globalThis.fetch) {
  const section = document.getElementById('related-companies');
  if (!section || document.documentElement.classList.contains('embedded')) return;
  const related = getRelated(company, displayCity);
  if (!related) return;
  section.querySelector('h2').textContent = 'Liknande företag i ' + related.city;
  section.querySelector('p').textContent = basis(related);
  const list = section.querySelector('ul');
  const more = section.querySelector('.related-search');
  more.href = related.href;
  function show(peers) {
   const items = peers.map(({ id, name }) => {
    const item = document.createElement('li');
    const link = document.createElement('a');
    // In the full profile, keep users in the full profile experience.
    // The static SEO renderer still consumes getRelated() canonical links.
    link.href = '/foretag.html?orgnr=' + encodeURIComponent(id);
    link.textContent = name;
    item.append(link);
    return item;
   });
   list.replaceChildren(...items);
   list.hidden = !items.length;
   more.textContent = moreLabel(peers);
  }
  show(related.peers);
  section.hidden = false;
  try {
   // One small cacheable CDN asset shared by many company pages. Never query the database here.
   const response = await load(indexPath + shardFor(related.key) + '.json', { signal: AbortSignal.timeout(3500) });
   if (!response.ok) return;
   const payload = await response.json();
   if (!payload || payload.version !== 1 || !payload.groups || typeof payload.groups !== 'object') return;
   // An authoritative snapshot replaces pilot suggestions, including empty groups.
   show(getRelated(company, displayCity, payload.groups).peers);
  } catch {
   // A missing or unavailable snapshot must not affect the rest of the company page.
  }
 }
 if (typeof module !== 'undefined') module.exports = {
  basis, getRelated, groupSize, indexPath, isUsefulIndustry, moreLabel, normalizeCity, normalizeCode, render, shardFor,
 };
 else root.orgindexRelated = { render };
})(typeof window !== 'undefined' ? window : null);
