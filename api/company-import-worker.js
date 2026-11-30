const { QueueClient } = require('@vercel/queue');

const queue = new QueueClient();
const topic = 'orgindex-company-imports';
const sources = {
  accounts: { path: 'bolagsverket-import', timeout: 310000 },
  phones: { path: 'contact-import', timeout: 70000 },
};
const idleDelay = 300;
const activeDelay = 10;

async function importCompanies({ kind }, metadata) {
  if (!Object.hasOwn(sources, kind)) throw new Error('Unknown company import kind');
  const { path, timeout } = sources[kind];
  if (!process.env.CRON_SECRET) throw new Error('Import authorization missing');
  const response = await fetch('https://www.orgindex.se/api/' + path, {
    method: 'POST',
    redirect: 'error',
    headers: { Authorization: 'Bearer ' + process.env.CRON_SECRET },
    signal: AbortSignal.timeout(timeout),
  });
  const result = await response.json();
  const state = result.state ?? result.status;
  if (!response.ok && state !== 'retry_scheduled') {
    throw new Error('Company import returned HTTP ' + response.status);
  }
  const hasWork = ['completed', 'review_completed', 'continued'].includes(state);
  await queue.send(topic, { kind }, {
    idempotencyKey: kind + ':' + metadata.messageId,
    delaySeconds: hasWork ? activeDelay : idleDelay,
  });
  console.info(JSON.stringify({ kind, state, nextCheckSeconds: hasWork ? activeDelay : idleDelay }));
}

module.exports = queue.handleNodeCallback(importCompanies, { visibilityTimeoutSeconds: 400 });
