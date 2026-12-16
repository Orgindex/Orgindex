'use strict';
const ready = require('./orgindex-ready-profiles.json');
const overlays = require('./in-place-company-profiles.json');
const pair = ['5569036923','5565792099'];
const base = '/bolag/foretag/';

function peers(id, profile) {
 if (!pair.includes(id) || profile.orgnr!==id) return [];
 const other = pair.find(x=>x!==id);
 const target = ready[other] || overlays[other];
 if (!target || target.orgnr!==other || !target.name || profile.sni!=='96220' || target.sni!==profile.sni ||
  String(profile.city).normalize('NFC').trim().toUpperCase()!=='GÖTEBORG' ||
  String(target.city).normalize('NFC').trim().toUpperCase()!=='GÖTEBORG') return [];
 return [[base+other,target.name]];
}
function validatePublished(routes) {
 if(pair.some(id=>routes.get(id)!==base+id) ||
    peers(pair[0],overlays[pair[0]]||{}).length!==1 ||
    peers(pair[1],ready[pair[1]]||{}).length!==1) throw Error('Verified pilot link pair changed or is not in the published maps');
}
module.exports={peers,validatePublished};
