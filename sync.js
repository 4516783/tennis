// Court Sense — cloud sync (Supabase REST, no library).
// Collaborative: PULL remote, 3-way MERGE against the last-synced snapshot, then
// PUSH the merged result. The merge is per-entity, so one person editing the
// schedule and another entering scores both stick — they touch different matches.
// Offline-first: runs only when called and online; the app works without it.
import { SUPABASE_URL, SUPABASE_KEY } from "./config.js";

const BASE = SUPABASE_URL.replace(/\/$/, "") + "/rest/v1";
const HEADERS = {
  apikey: SUPABASE_KEY,
  Authorization: "Bearer " + SUPABASE_KEY,
  "Content-Type": "application/json",
};

export function configured() {
  return /^https:\/\/.+\.supabase\.co/.test(SUPABASE_URL) && /^sb_|^eyJ/.test(SUPABASE_KEY);
}

// Last-synced snapshots, by id — the "base" for 3-way merge. In memory: good for
// a live session (the app stays open at the event); a reload re-seeds on first sync.
const base = { tournaments: {}, members: {} };
const clone = x => JSON.parse(JSON.stringify(x));
const stable = x => JSON.stringify(x);

async function upsert(table, rows) {
  if (!rows.length) return;
  const res = await fetch(`${BASE}/${table}?on_conflict=id`, {
    method: "POST",
    headers: { ...HEADERS, Prefer: "resolution=merge-duplicates,return=minimal" },
    body: JSON.stringify(rows),
  });
  if (!res.ok) throw new Error(`${table}: ${res.status} ${await res.text()}`);
}
// Push members; if the optional `reclub` column hasn't been added to the table yet,
// Postgres rejects it (PGRST204 / "column ... does not exist") — retry without it so
// the rest of the roster still syncs. Once the column exists, reclub flows normally.
async function upsertMembers(rows) {
  try { await upsert("members", rows); }
  catch (e) {
    if (/reclub/i.test(String(e && e.message || e))) await upsert("members", rows.map(({ reclub, ...r }) => r));
    else throw e;
  }
}
async function selectAll(table) {
  const res = await fetch(`${BASE}/${table}?select=*`, { headers: HEADERS });
  if (!res.ok) throw new Error(`${table}: ${res.status} ${await res.text()}`);
  return res.json();
}
async function deleteRow(table, id) {
  const res = await fetch(`${BASE}/${table}?id=eq.${encodeURIComponent(id)}`, { method: "DELETE", headers: HEADERS });
  if (!res.ok && res.status !== 404) throw new Error(`${table} delete: ${res.status} ${await res.text()}`);
}

/* ---- row mapping (app objects <-> db rows) ---- */
const nowISO = () => new Date().toISOString();
const TFIELDS = ["alternate", "slotMin", "target", "warmupMin", "breakMin", "switchEvery", "format", "sets", "tGames", "tDeuces", "tTb", "ctStart", "ctGap"];
function memberRows(players) {
  return players.map(p => ({
    id: p.id, name: p.name, reclub: p.reclub || null, rating: p.rating, gender: p.gender || null,
    reliability: p.reliability || 0, games: p.games || 0, wins: p.wins || 0, losses: p.losses || 0,
    updated_at: nowISO(),
  }));
}
function tournamentRows(ts) {
  return (ts || []).map(t => {
    const data = { divisions: t.divisions || [] };
    TFIELDS.forEach(k => { if (t[k] !== undefined) data[k] = t[k]; });
    return {
      id: t.id, name: t.name, type: t.type, courts: t.courts,
      start_date: t.startDate || null, end_date: t.endDate || null,
      data, updated_at: nowISO(),
    };
  });
}
function rowToMember(r) {
  return {
    id: r.id, name: r.name, reclub: r.reclub || null, rating: Number(r.rating), gender: r.gender,
    reliability: Number(r.reliability) || 0, games: r.games || 0, wins: r.wins || 0, losses: r.losses || 0,
    age: null, ageGroup: "adult", present: false, arr: 0, gamesTonight: 0, lastRound: -99, delta: 0,
  };
}
function rowToTournament(r) {
  const d = r.data || {};
  const t = {
    id: r.id, name: r.name, type: r.type, courts: r.courts,
    startDate: r.start_date, endDate: r.end_date,
    divisions: d.divisions || [], createdAt: Date.now(),
  };
  TFIELDS.forEach(k => { if (d[k] !== undefined) t[k] = d[k]; });
  return t;
}

/* ---- 3-way merge ---- */
// For a scalar/leaf: if local changed since the base, local wins; else take remote.
function pick(b, l, r) {
  if (b === undefined) return r !== undefined ? r : l;
  return stable(l) !== stable(b) ? l : r;
}
// 3-way merge of a list of {id,...} objects, with add AND delete support.
// Present on both sides -> `after` deep-merges (or local-if-changed-else-remote).
// Present on one side only, the base tells add from delete: an id in the base but
// gone from one side was deleted there, and stays deleted unless the other side
// changed it since the base (an edit wins over a concurrent delete); an id absent
// from the base is a genuine addition and is kept. Order: local first, then
// remote-only additions.
function mergeList(bArr, lArr, rArr, after) {
  const byId = a => { const m = {}; (a || []).forEach(x => { m[x.id] = x; }); return m; };
  const B = byId(bArr), L = byId(lArr), R = byId(rArr);
  const pickItem = id => {
    const b = B[id], l = L[id], r = R[id];
    if (l && r) return after ? after(b, l, r) : (b && stable(l) !== stable(b) ? l : r);
    if (l) return (b && stable(l) === stable(b)) ? undefined : l; // remote deleted it: drop unless local edited it
    if (r) return (b && stable(r) === stable(b)) ? undefined : r; // local deleted it: drop unless remote edited it
    return undefined; // in base only -> deleted on both sides
  };
  const out = [], seen = new Set();
  const add = x => { if (seen.has(x.id)) return; seen.add(x.id); const v = pickItem(x.id); if (v !== undefined) out.push(v); };
  (lArr || []).forEach(add);
  (rArr || []).forEach(add);
  return out;
}
function mergeDivision(b, l, r) {
  b = b || {};
  const d = { ...r };
  ["category", "discipline", "grade", "day", "callTime", "rotOrder", "ctOrder", "ctSkip", "batch"].forEach(k => { d[k] = pick(b[k], l[k], r[k]); });
  d.teams = mergeList(b.teams, l.teams, r.teams);
  d.matches = mergeList(b.matches, l.matches, r.matches, mergeMatch)
    .sort((x, y) => ((x.ord != null ? x.ord : x.slot || 0) - (y.ord != null ? y.ord : y.slot || 0)));
  return d;
}
// A match that is live on this device (started, not finished) wins over a copy that
// hasn't started yet, so a stale pull never knocks an in-progress match off the court.
// Otherwise the usual rule: whoever changed it since the base wins, else take remote.
function mergeMatch(b, l, r) {
  const lLive = l.startedAt != null && l.endedAt == null;
  const rLive = r.startedAt != null && r.endedAt == null;
  const lTouched = l.startedAt != null || l.endedAt != null;
  const rTouched = r.startedAt != null || r.endedAt != null;
  if (lLive && !rTouched) return l; // don't let a not-started remote revert a live local match
  if (rLive && !lTouched) return r;
  return (b && stable(l) !== stable(b)) ? l : r;
}
function mergeTournament(b, l, r) {
  b = b || {};
  const t = { ...r };
  ["name", "type", "courts", "startDate", "endDate", ...TFIELDS].forEach(k => { t[k] = pick(b[k], l[k], r[k]); });
  t.divisions = mergeList(b.divisions, l.divisions, r.divisions, mergeDivision);
  return t;
}
function mergeMember(b, l, r) {
  // choose by whether the synced fields changed locally; always keep local-only fields.
  const chosen = (b && stable(syncKey(l)) !== stable(syncKey(b))) ? l : r;
  // reclub (nickname) is local-preferred: a nickname set on this device always sticks (so it
  // survives even before the DB column exists), and fills in from the cloud only where this
  // device has none — so it still propagates across devices once the column is added.
  const reclub = (l.reclub != null && l.reclub !== "") ? l.reclub : (r.reclub || null);
  return { ...chosen, reclub, age: l.age, ageGroup: l.ageGroup, present: l.present, arr: l.arr, gamesTonight: l.gamesTonight, lastRound: l.lastRound, delta: l.delta };
}
const syncKey = p => ({ name: p.name, rating: p.rating, gender: p.gender, reliability: p.reliability, games: p.games, wins: p.wins, losses: p.losses });

// Pull, merge against base, push merged, reseed base. Mutates S; caller persists + re-renders.
// Returns a change flag so the caller can skip a re-render when nothing moved.
export async function syncNow(S) {
  S.tournaments = S.tournaments || [];
  const beforeT = stable(S.tournaments), beforeM = stable(S.players);

  // propagate local deletions to the cloud before merging, so they don't come back
  const tombstones = S.deletedTournaments || [];
  for (const id of tombstones) { await deleteRow("tournaments", id); delete base.tournaments[id]; }

  const [rm, rt] = await Promise.all([selectAll("members"), selectAll("tournaments")]);
  const remoteT = rt.map(rowToTournament).filter(t => !tombstones.includes(t.id));
  const remoteM = rm.map(rowToMember);
  S.deletedTournaments = [];

  S.tournaments = mergeList(base.tournaments ? Object.values(base.tournaments) : [], S.tournaments, remoteT, mergeTournament);
  S.players = mergeList(base.members ? Object.values(base.members) : [], S.players, remoteM, mergeMember);

  await upsertMembers(memberRows(S.players));
  await upsert("tournaments", tournamentRows(S.tournaments));

  base.tournaments = {}; S.tournaments.forEach(t => { base.tournaments[t.id] = clone(t); });
  base.members = {}; S.players.forEach(p => { base.members[p.id] = clone(p); });

  return { members: S.players.length, tournaments: S.tournaments.length, changed: stable(S.tournaments) !== beforeT || stable(S.players) !== beforeM };
}
