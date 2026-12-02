// Fetches Tabroom tournament data for the Dominican circuit and writes a
// compact results.json. Runs on a schedule from GitHub Actions.
//
// No dependencies. Node 20+ (uses global fetch and top-level await).

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';

const BASE = 'https://www.tabroom.com';
const OUT = 'public/results.json';
const UA = 'DominicanCircuitResults/1.0 (personal results page)';
const DELAY_MS = 2000; // be polite between requests

const config = JSON.parse(await readFile('config.json', 'utf8'));

const includeIds = new Set((config.includeIds ?? []).map(String));
const excludeIds = new Set((config.excludeIds ?? []).map(String));
const patterns = (config.excludeNamePatterns ?? []).map((p) => new RegExp(p, 'i'));

async function get(url) {
  const res = await fetch(url, { headers: { 'user-agent': UA } });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return res.text();
}

// The circuit page is public when logged out and contains tourn_id links.
async function discoverIds() {
  if (!config.circuitUrl || config.circuitUrl.startsWith('PASTE_')) {
    console.warn('config.circuitUrl not set — skipping discovery');
    return [];
  }
  const html = await get(config.circuitUrl);
  const ids = new Set();
  for (const m of html.matchAll(/tourn_id=(\d+)/g)) ids.add(m[1]);
  console.log(`discovered ${ids.size} tournament ids on circuit page`);
  return [...ids];
}

// Decide whether to keep a tournament. Returns a reason string if excluded.
// includeIds always wins, so you can rescue a tournament a keyword caught.
function exclusionReason(id, name) {
  if (includeIds.has(id)) return null;
  if (excludeIds.has(id)) return 'listed in excludeIds';
  const hit = patterns.find((re) => re.test(name ?? ''));
  if (hit) return `name matches /${hit.source}/i`;
  return null;
}

// Turn one tournament backup into a small, display-ready shape.
function extract(tourn) {
  const events = [];

  for (const cat of tourn.categories ?? []) {
    for (const ev of cat.events ?? []) {
      // Team names only exist inside ballots — build the lookup first.
      const names = new Map();
      for (const round of ev.rounds ?? []) {
        for (const sec of round.sections ?? []) {
          for (const b of sec.ballots ?? []) {
            if (b.entry && b.entry_name) {
              names.set(String(b.entry), b.entry_name.trim());
            }
          }
        }
      }

      // "Final Places" is the set we want.
      const finalSet = (ev.result_sets ?? []).find(
        (rs) => rs.tag === 'final' && rs.published
      );
      if (!finalSet) continue;

      const results = (finalSet.results ?? []).map((r) => ({
        place: r.place ?? null,
        rank: r.rank ?? null,
        entryId: r.entry ?? null,
        entry: r.entry ? names.get(String(r.entry)) ?? null : null,
      }));

      if (!results.length) continue;

      events.push({
        id: ev.id,
        name: ev.name,
        abbr: ev.abbr,
        type: ev.type,
        results,
      });
    }
  }

  return events;
}

const discovered = await discoverIds();
const ids = [
  ...new Set([...(config.tournamentIds ?? []), ...discovered].map(String)),
].sort();

console.log(`processing ${ids.length} tournaments`);

const tournaments = [];

for (const id of ids) {
  try {
    const text = await get(`${BASE}/api/download_data.mhtml?tourn_id=${id}`);

    // A login wall returns an HTML page, not JSON.
    if (!text.trimStart().startsWith('{')) {
      console.warn(`skip ${id}: response is not JSON (login wall?)`);
      continue;
    }

    const t = JSON.parse(text);

    const reason = exclusionReason(String(id), t.name);
    if (reason) {
      console.warn(`skip ${id} "${t.name}": ${reason}`);
      continue;
    }

    const events = extract(t);

    if (!events.length) {
      console.warn(`skip ${id} "${t.name}": no published results yet`);
      continue;
    }

    tournaments.push({
      id: t.id,
      name: t.name,
      webname: t.webname,
      city: t.city,
      country: t.country,
      start: t.start,
      end: t.end,
      events,
    });

    console.log(`ok ${id} "${t.name}" — ${events.length} events`);
  } catch (err) {
    console.warn(`skip ${id}: ${err.message}`);
  }

  await new Promise((r) => setTimeout(r, DELAY_MS));
}

// Newest first.
tournaments.sort((a, b) => String(b.start).localeCompare(String(a.start)));

await mkdir(dirname(OUT), { recursive: true });
await writeFile(
  OUT,
  JSON.stringify({ generated: new Date().toISOString(), tournaments }, null, 2)
);

console.log(`wrote ${OUT} — ${tournaments.length} tournaments`);
