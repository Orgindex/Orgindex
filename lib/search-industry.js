const { industries } = require('../data/sni-2025.json');

const MAX_FOLDED_CODES = 20;
const MIN_TYPO_LENGTH = 6;
const MAX_TYPO_LENGTH = 24;
const NO_CODES = Object.freeze([]);

const normalize = text => text.toLowerCase().normalize('NFD')
  .replace(/[\u0300-\u036f]/g, '').trim().replace(/[\s-]+/g, ' ');

const catalog = Object.entries(industries).map(([code, name]) => ({
  code, literal: name.toLocaleLowerCase('sv-SE'), folded: normalize(name),
}));

// The middle column is the existing exact alias list. New terms are fallbacks:
// an existing alias, SNI prefix or literal SNI label always wins.
const groups = [
  [['43210'], ['elektriker'], ['elinstallatör', 'elfirma', 'elfirmor']],
  [['43320'], ['snickare', 'snikare'], ['snickeri', 'byggsnickare', 'snickarfirma', 'snickarfirmor']],
  [['41000'], ['byggfirma'], ['byggfirmor', 'byggföretag']],
  [['43221', '43222', '43223'], ['vvs'], ['vvs-firma', 'vvs-företag']],
  [['43221', '43223'], ['värmepumpar'], ['värmepump', 'värmepumpsinstallatör', 'bergvärme']],
  [['43341'], ['målare'], ['målerifirma']],
  [['68201', '68202', '68203', '68209'], ['fastighetsbolag'], ['fastighetsföretag']],
  [['95311', '95312'], ['bilverkstad'], ['bilverkstäder', 'bilmekaniker', 'bilservice']],
  [['69201'], ['redovisning'], ['redovisningsbyrå', 'bokföringsbyrå']],
  [['81210'], ['städning'], ['städfirma', 'städfirmor', 'städföretag', 'hemstädning']],
  [['49420'], ['flyttfirma'], ['flyttfirmor', 'flyttföretag']],
  [['96210'], ['frisör'], ['frisörsalong', 'barberare']],
  [['56110', '56120'], ['restaurang'], ['restauranger']],
  [['86230'], ['tandläkare'], ['tandläkarmottagning', 'tandklinik']],
  [['81300'], ['trädgård'], ['trädgårdsskötsel', 'trädgårdsfirma']],
  [['49410'], ['transport'], ['åkeri', 'åkerier']],
  [['27510', '27520'], ['vitvaror', 'vitvaruindustri'], []],
  [['43221'], [], ['rörmokare', 'rörläggare']],
  [['43223'], [], ['kylservice', 'kyltekniker', 'kylfirma']],
  [['43222'], [], ['ventilationsfirma', 'ventilationsföretag']],
  [['43411', '43412'], [], ['takläggare', 'takfirma']],
  [['43330'], [], ['golvläggare']],
  [['43342'], [], ['glasmästare']],
  [['43910'], [], ['murare']],
  [['43120'], [], ['markentreprenör', 'markfirma']],
  [['95313'], [], ['däckverkstad', 'däckfirma', 'däckservice']],
  [['68310'], [], ['fastighetsmäklare', 'mäklarbyrå']],
  [['62201'], [], ['it-konsult', 'itkonsult', 'datakonsult']],
  [['10710'], [], ['bageri', 'bagare']],
  [['56110'], [], ['pizzeria', 'kafé', 'café']],
  [['47111', '47112'], [], ['mataffär', 'matbutik']],
  [['75000'], [], ['djurklinik']],
  [['86950'], [], ['sjukgymnast', 'fysioterapeut']],
];

const exactAliases = new Map();
const foldedAliases = new Map();
for (const [codes, existing, variants] of groups) {
  Object.freeze(codes);
  for (const word of existing) exactAliases.set(word, codes);
  for (const word of [...existing, ...variants]) {
    const key = normalize(word);
    if (!foldedAliases.has(key)) foldedAliases.set(key, codes);
    else if (foldedAliases.get(key) !== codes) foldedAliases.set(key, null);
  }
}

// Index only known single-word aliases by length. Requests never grow the index.
const typoTermsByLength = new Map();
for (const [word, codes] of foldedAliases) {
  if (!codes || !/^[a-z]+$/.test(word) || word.length < MIN_TYPO_LENGTH ||
      word.length > MAX_TYPO_LENGTH) continue;
  if (!typoTermsByLength.has(word.length)) typoTermsByLength.set(word.length, []);
  typoTermsByLength.get(word.length).push([word, codes]);
}

function oneEditAway(left, right) {
  if (left.length > right.length) [left, right] = [right, left];
  let at = 0;
  while (at < left.length && left[at] === right[at]) at++;
  if (left.length < right.length) {
    return right.length === left.length + 1 && left.slice(at) === right.slice(at + 1);
  }
  if (at === left.length) return false;
  return left.slice(at + 1) === right.slice(at + 1) ||
    (left[at] === right[at + 1] && left[at + 1] === right[at] &&
     left.slice(at + 2) === right.slice(at + 2));
}

function resolveIndustryCodes(industry) {
  if (!industry || industry === '.') return NO_CODES;
  const exact = exactAliases.get(industry);
  if (exact) return exact;

  // Preserve the old dotted numeric prefix and literal label matching.
  // Empty prefixes are not valid codes: '.' previously selected the whole catalog.
  const prefix = industry.replace('.', '');
  const isPrefix = /^\d+$/.test(prefix);
  const literal = [];
  for (const row of catalog) {
    if ((isPrefix && row.code.startsWith(prefix)) || row.literal.includes(industry)) {
      literal.push(row.code);
    }
  }
  if (literal.length) return literal;

  const normalized = normalize(industry);
  if (!/^[a-z]+(?: [a-z]+)*$/.test(normalized)) return NO_CODES;
  if (foldedAliases.has(normalized)) return foldedAliases.get(normalized) || NO_CODES;

  // Accent/space folding is a fallback. Reject broad new matches without
  // truncating the results of any existing, literal search.
  if (normalized.length >= 4) {
    const folded = [];
    for (const row of catalog) {
      if (row.folded.includes(normalized)) {
        folded.push(row.code);
        if (folded.length > MAX_FOLDED_CODES) return NO_CODES;
      }
    }
    if (folded.length) return folded;
  }

  return resolveAliasTypo(normalized);
}

// A free-text name search must not treat a catalog substring as an industry.
function resolveFreeTextIndustryCodes(query) {
  const normalized = normalize(query);
  if (foldedAliases.has(normalized)) return foldedAliases.get(normalized) || NO_CODES;
  return resolveAliasTypo(normalized);
}

function resolveAliasTypo(normalized) {
  if (!/^[a-z]+$/.test(normalized) || normalized.length < MIN_TYPO_LENGTH ||
      normalized.length > MAX_TYPO_LENGTH) return NO_CODES;
  let match;
  for (const length of [normalized.length - 1, normalized.length, normalized.length + 1]) {
    for (const [word, codes] of typoTermsByLength.get(length) || []) {
      if (!oneEditAway(normalized, word)) continue;
      if (match && match !== codes) return NO_CODES;
      match = codes;
    }
  }
  return match || NO_CODES;
}

// Interpret only a known industry with an explicitly selected city, or the
// natural form "<known industry> i <city>". City data is matched exactly in SQL.
function resolveFreeTextIndustryQuery(query, selectedCity) {
  const match = /^(.{2,48}?) i ([\p{L}\p{M}][\p{L}\p{M} -]{1,39})$/iu.exec(query);
  if (match && selectedCity &&
      match[2].toLocaleLowerCase('sv-SE') !== selectedCity.toLocaleLowerCase('sv-SE')) return null;
  const term = match ? match[1] : query;
  const city = selectedCity || match?.[2];
  if (!city) return null;
  const codes = resolveFreeTextIndustryCodes(term);
  return codes.length ? {term,city,codes} : null;
}

module.exports = { resolveIndustryCodes, resolveFreeTextIndustryQuery };
