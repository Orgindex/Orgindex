const { timingSafeEqual } = require('node:crypto');
const { QueueClient } = require('@vercel/queue');
const queue = new QueueClient();

module.exports = async function startCompanyWebsiteRefresh(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') return res.status(405).json({ error: 'method_not_allowed' });
  const secret = process.env.ORGINDEX_WEBSITE_START_SECRET || process.env.CRON_SECRET;
  const provided = Buffer.from(req.headers.authorization || '');
  const expected = Buffer.from('Bearer ' + secret);
  if (!secret || provided.length !== expected.length || !timingSafeEqual(provided, expected)) {
    return res.status(401).json({ error: 'unauthorised' });
  }
  const day = new Date().toISOString().slice(0, 10);
  await queue.send('orgindex-swedish-company-websites', { day }, { idempotencyKey: 'start:' + (process.env.VERCEL_DEPLOYMENT_ID || day) });
  if (req.query?.imports === '1') {
    await Promise.all(['accounts', 'phones'].map(kind => queue.send(
      'orgindex-company-imports', { kind }, { idempotencyKey: 'start:' + day + ':' + kind },
    )));
  }
  return res.status(202).json({ state: 'queued', day });
};
