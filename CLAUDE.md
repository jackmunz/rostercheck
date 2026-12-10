# Vampire League

Fantasy-league app for ONE Sleeper league (id hardcoded in `app.js` as `HARDCODED_LEAGUE_ID`, and in `config.json`).
Two tabs: **Roster Check** (custom QB/TE + taxi rule checking, red badge = number of rosters in violation) and
**Vampire Vote** (yearly offseason one-vote-per-member vote on who the "Vampire" is). Built in chat, not Claude Code.

## Architecture
- **Static site, no build step.** Plain HTML/CSS/JS on GitHub Pages. `index.html` loads `logic.js`, `sleeper-client.js`, `app.js` as classic scripts.
- **`logic.js`** = pure rule engine (no network, no DOM). Also `require()`d by Node scripts, so it guards `module.exports`.
- **`sleeper-client.js`** = Sleeper fetching + `evaluateLeague()`. Dual browser/Node.
- **`app.js`** = state, rendering (template strings into `#app`), actions via `data-action` + `onAction` (async).
- **GitHub Actions:** `snapshot.yml` (daily 13:00 UTC: taxi snapshot diff -> `data/events.json`, then `check-and-notify.js` emails a PDF if there are violations) and `vampire-vote.yml` (manual: open dry run / open for real / close).
- **Email:** Gmail via nodemailer, secrets `EMAIL_USER` / `EMAIL_PASS` / `EMAIL_TO`.
- **Supabase is used ONLY for Vampire Vote** (schema in `supabase/migrations/`, Edge Functions `verify-code` and `submit-vote`).
- Sleeper's API is **read-only, public, and exposes no emails and no messaging.** Don't plan around either.

## Rules (the non-obvious ones)
- **QB/TE limit:** 2 QB + 2 TE, plus ONE extra per position if that player is a rookie/2nd-year (`years_exp <= 1`) who was drafted OR added **before Week 1**. The exception carries forward through trades but not through drop + re-add on waivers.
- **Taxi and IR players do NOT count** toward the QB/TE limit (`classifyRosterPositions`). The UI still lists them in the position section with a blue "Taxi"/"IR" badge.
- **Taxi eligibility:** `years_exp <= 1`, drafted or added at ANY time (NO before-Week-1 rule, since it would make the 3-moves/season rule meaningless). Max 2 seasons on taxi, max 3 moves/season, a promoted player can't return without waivers.
  - `traceEligibility(..., requireBeforeWeek1)` is shared: QB/TE passes `true` (default), taxi passes `false`. Don't change one rule's timing by editing the shared code.
- **Only players who could actually use the exception get a per-player status** (veterans never do), and when the group is compliant only the chosen exception player carries one. Don't blame unneeded candidates.
- **"Review" is deliberate:** it means the trace couldn't decide (history ran out, bad data). Owner decided to keep it as a third status.
- Roster IDs are assumed stable across a league's season chain. Trade-partner names show CURRENT owners.
- Week 1 date is estimated (Thursday after Labor Day) unless overridden.

## Security model (be honest about it)
- **Admin = soft gate.** `?admin=<adminToken>` (token in `config.json`) sets a localStorage flag on that device. Viewers get a read-only UI. This is obscurity, not authentication.
- **`config.json` is PUBLIC** (Pages serves it). Never put secrets or emails in it. Supabase URL + anon key are fine there; the service-role key is NOT.
- **Voter emails live only in the `VOTER_EMAILS` GitHub secret** (JSON `{"<roster_id>":"email"}`), used transiently when sending codes. Supabase must never receive an email address.
- Vote enforcement is server-side: `submit-vote` claims the token with one conditional UPDATE (`used = false`). RLS hides tokens always and votes until the round is `revealed`.

## Vampire Vote behavior
- Admin runs the workflow: dry run first, then "open (for real)". Bottom 4 = fewest wins, tiebreak lowest points-for. If the current league looks 0-0 it falls back to `previous_league_id`.
- One token per roster in the CURRENT league. A real run **refuses to start if any roster lacks an email** (otherwise the round can never auto-reveal).
- Voters can't pick their own team. Results (tally + who voted for whom) auto-reveal when every token is used, or via "close / reveal now". Visible until the next round is opened.
- Lost codes can't be resent by the app (look up in Supabase `vote_tokens`).
- **UNVERIFIED:** the SQL and Edge Functions have never run against a live Supabase project. Update this section after the first real deploy.

## Gotchas
- **Never call `render()` from inside a render pass.** A nested render gets clobbered by the outer one (this caused a real bug on the vote tab). Defer with `Promise.resolve().then(...)`.
- **Compliant teams render collapsed by default** (only violations start expanded). Anything inspecting a compliant team's contents must expand it first (`toggle-team`).
- `fetchPlayersMapRaw` keeps QB/RB/WR/TE only. The localStorage cache key is versioned (`rc:playersCache:v2`); bump it if the shape changes.
- The automated email job can't see in-app manual overrides (they live in the admin's localStorage). The in-app PDF can.
- Taxi-move counts: auto-detected from daily snapshots, plus a manual admin adjustment. Without the snapshot job running, the UI says "manual only".

## Testing
- **No automated tests are checked in.** Past tests were throwaway Node scripts. Approach that worked: load `logic.js`, `sleeper-client.js`, `app.js` into a `vm` context with fake `document`/`localStorage`/`fetch` (mock Sleeper + Supabase responses), drive `onAction({ currentTarget: { getAttribute } })`, assert on `innerHTML`. Mock `nodemailer`/`pdfkit` for the Node scripts.
- Worth adding: a `tests/` folder with this harness plus the key rule fixtures (veteran + rookie exception, taxi/IR exclusion, trade-chain trace).
- The sandbox used to build this has no network, no Postgres, no Deno, and resets between turns. **Package outputs as soon as something works.**

## Deploying updates to the live repo
- Replace changed code files. **Do not overwrite `config.json`** (real `adminToken`) or `data/` (live taxi snapshot history).
- Pages redeploys on commit; hard-refresh to bypass cache.
- Secrets in use: `EMAIL_USER`, `EMAIL_PASS`, `EMAIL_TO`, `SUPABASE_SERVICE_ROLE_KEY`, `VOTER_EMAILS`.
- Actions needs "Read and write permissions" (Settings -> Actions -> General) so the daily job can commit `data/`.
