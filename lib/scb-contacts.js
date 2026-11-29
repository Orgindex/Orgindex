const SCB_SOURCE = 'https://www.scb.se/vara-tjanster/bestall-data-och-statistik/foretagsregistret/avgiftsfria-uppgifter-i-foretagsregistret/';

function normalisePhone(value) {
  if (typeof value !== 'string') return null;
  const phone = value.trim().replace(/[\s\u00a0]+/g, ' ');
  if (phone.length < 3 || phone.length > 64 || !/^[+0-9 ().-]+$/.test(phone)) return null;
  // Remove an explicitly written optional Swedish trunk zero, not an inferred digit.
  let number = phone.replace(/^(\+46|0046)\s*\(0\)/, '$1').replace(/[ ().-]/g, '');
  if (number.startsWith('00')) number = '+' + number.slice(2);
  if (/^0[1-9]\d{5,10}$/.test(number)) number = '+46' + number.slice(1);
  if (!/^\+?[0-9]{3,15}$/.test(number) || /^\+?0+$/.test(number) || number.startsWith('+0')) return null;
  return { phone, phone_uri: 'tel:' + number };
}

function mergeScbPhone(orgnr, company, existing, checkedAt = new Date().toISOString().slice(0, 10)) {
  // Only use the full response for the exact company validated by the API route.
  if (typeof orgnr !== 'string' || !/^\d{2}[2-9]\d{7}$/.test(orgnr)
      || !company || Array.isArray(company) || company.orgNr !== orgnr
      || typeof company.namn !== 'string') return existing;
  // Locally sourced contacts, including verified-site overrides, take precedence.
  if (existing.phone) return existing;

  const number = normalisePhone(company.tel ?? company.Tel);
  if (!number) return { ...existing, status: existing.website ? 'available' : 'checked' };
  return {
    ...existing,
    phone: number.phone,
    phoneUrl: number.phone_uri,
    sources: [
      ...(Array.isArray(existing.sources) ? existing.sources : []),
      { name: 'SCB', url: SCB_SOURCE, checkedAt, fields: ['phone'] },
    ],
    status: 'available',
  };
}

module.exports = { SCB_SOURCE, normalisePhone, mergeScbPhone };
