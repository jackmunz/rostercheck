// Manually closes and reveals the open Vampire Vote round, for when not
// everyone votes. Normally a round reveals itself automatically the moment
// every issued token is used - this is only for forcing it early.

const fs = require('fs');
const path = require('path');

const CONFIG_PATH = path.join(__dirname, '..', 'config.json');

function loadConfig() {
  const config = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  if (!config.supabaseUrl || config.supabaseUrl.startsWith('REPLACE')) {
    throw new Error('config.json "supabaseUrl" is not set - see README for Supabase setup.');
  }
  return config;
}

async function supabaseRequest(config, method, table, { query = '', body } = {}) {
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!serviceKey) throw new Error('SUPABASE_SERVICE_ROLE_KEY secret is not set.');
  const res = await fetch(`${config.supabaseUrl}/rest/v1/${table}${query}`, {
    method,
    headers: {
      apikey: serviceKey,
      Authorization: `Bearer ${serviceKey}`,
      'Content-Type': 'application/json',
      Prefer: 'return=representation',
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Supabase ${method} ${table} failed: ${res.status} ${text}`);
  }
  const text = await res.text();
  return text ? JSON.parse(text) : null;
}

async function main() {
  const config = loadConfig();
  console.log('Looking for an open vote round...');
  const openRounds = await supabaseRequest(config, 'GET', 'vote_rounds', { query: '?status=eq.open&select=id,season' });
  if (!openRounds || openRounds.length === 0) {
    console.log('No open round found - nothing to close.');
    return;
  }
  for (const round of openRounds) {
    console.log(`Closing round ${round.id} (season ${round.season})...`);
    await supabaseRequest(config, 'PATCH', 'vote_rounds', {
      query: `?id=eq.${round.id}`,
      body: { status: 'revealed', revealed_at: new Date().toISOString() },
    });
    console.log('  Done. Results are now visible on the Vampire Vote tab.');
  }
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
