'use strict';

const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { getRelated, shardFor } = require('../related-companies');

const indexDirectory = join(__dirname, 'related-company-index');
const cache = new Map();

function findRelated(profile, directory = indexDirectory) {
 const name = profile.city;
 const city = name && name === name.toLocaleUpperCase('sv-SE')
  ? name.toLocaleLowerCase('sv-SE').replace(/(^|[ -])\p{L}/gu, value => value.toLocaleUpperCase('sv-SE'))
  : name;
 const related = getRelated(profile, city, {});
 if (!related) return null;

 const file = join(directory, shardFor(related.key) + '.json');
 let payload = cache.get(file);
 if (!payload) {
  try {
   payload = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
   return null;
  }
  if (payload?.version !== 1 || !payload.groups) return null;
  if (cache.size >= 24) cache.delete(cache.keys().next().value);
  cache.set(file, payload);
 }
 return getRelated(profile, city, payload.groups);
}

module.exports = { findRelated };
