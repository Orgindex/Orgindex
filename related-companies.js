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
 function getRelated(company, displayCity) {
  const orgnr = company?.orgnr;
  const primary = typeof company?.sni === 'string' ? company.sni.trim().replace('.', '') : '';
  const city = typeof displayCity === 'string' ? displayCity.trim() : '';
  if (!personSafeOrgnr.test(orgnr) || !/^[0-9]{5}$/.test(primary) ||
      primary === '00000' || !safeCity.test(city)) return null;
  const override = Object.hasOwn(secondary, orgnr) && secondary[orgnr].primary === primary ? secondary[orgnr] : null;
  const label = override?.label || (typeof company.industryName === 'string' ? company.industryName.trim() : '');
  if (!label || catchAll.test(label)) return null;
  const code = override?.code || primary;
  const group = examples[code + '|' + city.toLocaleLowerCase('sv-SE')];
  const seen = new Set([orgnr]);
  const peers = [];
  for (const [id, name] of group || []) {
   if (!personSafeOrgnr.test(id) || seen.has(id) || !name.trim()) continue;
   seen.add(id);
   peers.push({ id, name });
   if (peers.length === 4) break;
  }
  const params = new URLSearchParams({ bransch: code, ort: city, liknande: orgnr });
  return { city, label, peers, href: '/?' + params + '#sok', secondary: Boolean(override) };
 }
 function render(company, displayCity, document) {
  const section = document.getElementById('related-companies');
  if (!section || document.documentElement.classList.contains('embedded')) return;
  const related = getRelated(company, displayCity);
  if (!related) return;
  const title = section.querySelector('h2');
  title.textContent = 'Liknande företag i ' + related.city;
  const basis = section.querySelector('p');
  basis.textContent = (related.secondary ? 'Sekundär registrerad bransch: ' : 'Registrerad bransch: ') +
   related.label + '. Bransch och postort kommer från SCB. Kontrollera vilka tjänster som erbjuds hos företagen.';
  const list = section.querySelector('ul');
  list.hidden = related.peers.length === 0;
  for (const { id, name } of related.peers) {
   const item = document.createElement('li');
   const link = document.createElement('a');
   link.href = '/foretag.html?orgnr=' + encodeURIComponent(id);
   link.textContent = name;
   item.append(link);
   list.append(item);
  }
  const more = section.querySelector('.related-search');
  more.href = related.href;
  more.textContent = related.peers.length ? 'Sök fler företag i branschen' : 'Sök företag i branschen på samma ort';
  section.hidden = false;
 }
 if (typeof module !== 'undefined') module.exports = { getRelated, render };
 else root.orgindexRelated = { render };
})(typeof window !== 'undefined' ? window : null);
