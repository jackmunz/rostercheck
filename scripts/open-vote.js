// Opens a new Vampire Vote round: determines the bottom 4 rosters by record,
// creates the round + one token per roster in Supabase, and emails each member
// their code via Gmail. Run via the "Vampire Vote" GitHub Action - always do a
// dry run first (the default) to sanity-check standings before anything is sent.
//
// Emails are never written anywhere except directly into the outgoing email.
// Emails come from the VOTER_EMAILS secret at run time and never touch Supabase or any file.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.join(__dirname, '..');
const CONFIG_PATH = path.join(ROOT, 'config.json');
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // no 0/O/1/I/L - avoids transcription errors

function generateToken(len = 7) {
  const bytes = crypto.randomBytes(len);
  let out = '';
  for (let i = 0; i < len; i++) out += ALPHABET[bytes[i] % ALPHABET.length];
  return out;
}

function loadConfig() {
  const config = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  if (!config.leagueId) throw new Error('config.json is missing "leagueId".');
  if (!config.supabaseUrl || config.supabaseUrl.startsWith('REPLACE')) {
    throw new Error('config.json "supabaseUrl" is not set - see README for Supabase setup.');
  }
  return config;
}

async function sleeperApi(pathSuffix) {
  const res = await fetch(`https://api.sleeper.app/v1${pathSuffix}`);
  if (!res.ok) throw new Error(`Sleeper API error ${res.status} on ${pathSuffix}`);
  return res.json();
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

function teamNameFor(roster, usersById) {
  const u = usersById[roster.owner_id];
  if (!u) return `Team ${roster.roster_id}`;
  return (u.metadata && u.metadata.team_name) || u.display_name || `Team ${roster.roster_id}`;
}

function looksUnstarted(rosters) {
  return rosters.every(r => {
    const s = r.settings || {};
    return !s.wins && !s.losses && !s.ties && !s.fpts;
  });
}

// Sleeper rolls a league to a new league_id for the next season at the
// commissioner's discretion, so "current" may already be a fresh 0-0 season.
async function resolveStandingsLeagueId(config, overrideLeagueId) {
  if (overrideLeagueId) {
    console.log(`Using explicitly provided standings_league_id: ${overrideLeagueId}`);
    return overrideLeagueId;
  }
  const currentRosters = await sleeperApi(`/league/${config.leagueId}/rosters`);
  if (!looksUnstarted(currentRosters)) return config.leagueId;

  console.log("Current league's rosters show no games played yet (likely a fresh new season) - checking the previous season instead...");
  const currentLeague = await sleeperApi(`/league/${config.leagueId}`);
  if (!currentLeague.previous_league_id) {
    throw new Error('Current season looks unstarted and there is no previous_league_id to fall back to. Pass standings_league_id explicitly.');
  }
  console.log(`Falling back to previous_league_id: ${currentLeague.previous_league_id}`);
  return currentLeague.previous_league_id;
}

async function main() {
  const dryRun = process.env.DRY_RUN !== 'false'; // default true - must explicitly pass 'false' to execute
  const overrideLeagueId = process.env.STANDINGS_LEAGUE_ID || '';

  const config = loadConfig();
  const standingsLeagueId = await resolveStandingsLeagueId(config, overrideLeagueId);

  console.log(`Fetching standings from league ${standingsLeagueId}...`);
  const [standingsLeague, standingsRosters, standingsUsers] = await Promise.all([
    sleeperApi(`/league/${standingsLeagueId}`),
    sleeperApi(`/league/${standingsLeagueId}/rosters`),
    sleeperApi(`/league/${standingsLeagueId}/users`),
  ]);
  const standingsUsersById = {};
  for (const u of standingsUsers) standingsUsersById[u.user_id] = u;

  // Worst to best: fewest wins first, tiebreak by lowest points-for.
  const sorted = [...standingsRosters].sort((a, b) => {
    const winsA = (a.settings && a.settings.wins) || 0;
    const winsB = (b.settings && b.settings.wins) || 0;
    if (winsA !== winsB) return winsA - winsB;
    return ((a.settings && a.settings.fpts) || 0) - ((b.settings && b.settings.fpts) || 0);
  });

  console.log('\nFull standings (worst to best):');
  for (const r of sorted) {
    const s = r.settings || {};
    console.log(`  ${teamNameFor(r, standingsUsersById)} - ${s.wins || 0}W-${s.losses || 0}L, ${s.fpts || 0} pts`);
  }

  const bottomFour = sorted.slice(0, 4).map(r => ({
    roster_id: String(r.roster_id),
    team_name: teamNameFor(r, standingsUsersById),
  }));
  console.log("\nBottom four (candidates for this round's vote):");
  for (const t of bottomFour) console.log(`  - ${t.team_name} (roster ${t.roster_id})`);

  // Everyone currently in the league votes, even if standings came from a prior season.
  console.log(`\nFetching current league membership from ${config.leagueId}...`);
  const [currentRosters, currentUsers] = await Promise.all([
    sleeperApi(`/league/${config.leagueId}/rosters`),
    sleeperApi(`/league/${config.leagueId}/users`),
  ]);
  const currentUsersById = {};
  for (const u of currentUsers) currentUsersById[u.user_id] = u;

  // Emails come from the VOTER_EMAILS GitHub Actions secret (a JSON object of
  // roster_id -> email), NOT from config.json: config.json is served publicly
  // by GitHub Pages, so anything in it is readable by anyone.
  let emailMap = {};
  try {
    emailMap = JSON.parse(process.env.VOTER_EMAILS || '{}');
    for (const addr of Object.values(emailMap)) console.log(`::add-mask::${addr}`);
  } catch (e) {
    throw new Error('The VOTER_EMAILS secret is not valid JSON. Expected something like {"1":"a@x.com","2":"b@y.com"}.');
  }

  const plan = currentRosters.map(roster => {
    const rosterId = String(roster.roster_id);
    const email = emailMap[rosterId];
    return {
      rosterId,
      name: teamNameFor(roster, currentUsersById),
      email,
      hasRealEmail: !!email && !email.includes('example.com'),
    };
  });

  console.log('\nVoters and where codes would be sent:');
  for (const p of plan) {
    console.log(`  - ${p.name} (roster ${p.rosterId}): ${p.hasRealEmail ? p.email : 'NO EMAIL CONFIGURED - will be skipped'}`);
  }

  if (dryRun) {
    console.log('\n--- DRY RUN - nothing was created or sent. ---');
    console.log('If this looks right, re-run with "open (for real)". If the wrong season was used for standings, set standings_league_id.');
    return;
  }

  // A roster with no deliverable email would get a token nobody can ever use,
  // and the round only auto-reveals once EVERY token is used - so refuse to
  // start rather than create a vote that can never complete on its own.
  const missing = plan.filter(p => !p.hasRealEmail);
  if (missing.length) {
    throw new Error(
      `Refusing to open the vote: no real email configured for ${missing.map(p => `${p.name} (roster ${p.rosterId})`).join(', ')}. ` +
      'Add them to the VOTER_EMAILS secret and re-run. (Nothing was created or sent.)'
    );
  }

  console.log('\nCreating vote round in Supabase...');
  const [round] = await supabaseRequest(config, 'POST', 'vote_rounds', {
    body: { season: standingsLeague.season, status: 'open', bottom_four: bottomFour },
  });
  console.log(`Round created: ${round.id}`);

  const tokensToInsert = plan.map(p => ({ token: generateToken(), round_id: round.id, roster_id: p.rosterId }));
  console.log(`Inserting ${tokensToInsert.length} tokens...`);
  await supabaseRequest(config, 'POST', 'vote_tokens', { body: tokensToInsert });

  const tokenByRosterId = {};
  for (const t of tokensToInsert) tokenByRosterId[t.roster_id] = t.token;

  const { EMAIL_USER, EMAIL_PASS } = process.env;
  if (!EMAIL_USER || !EMAIL_PASS) {
    console.warn('\nEMAIL_USER / EMAIL_PASS not set - tokens were created but NO EMAILS WERE SENT.');
    console.warn('Codes are in the vote_tokens table in Supabase; distribute them manually.');
    return;
  }

  const nodemailer = require('nodemailer');
  const transporter = nodemailer.createTransport({ service: 'gmail', auth: { user: EMAIL_USER, pass: EMAIL_PASS } });

  const toSend = plan.filter(p => p.hasRealEmail);
  console.log(`\nSending ${toSend.length} code emails (${plan.length - toSend.length} skipped - no email configured)...`);
  for (const p of toSend) {
    await transporter.sendMail({
      from: EMAIL_USER,
      to: p.email,
      subject: 'Vampire Vote is open - your one-time code',
      text: `Voting is now open for this season's Vampire Vote.\n\nYour one-time code: ${tokenByRosterId[p.rosterId]}\n\nGo to the Vampire Vote tab, select "${p.name}" as your team, and enter this code. It only works once, so don't share it. If you lose it, ask your commissioner.`,
    });
    console.log(`  Sent to ${p.email} (${p.name})`);
  }
  console.log('\nVote opened.');
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
