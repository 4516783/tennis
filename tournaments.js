// Court Sense — Tournaments module.
// Create tournaments (round-robin or single elimination), add divisions
// (category + discipline + letter grade), and enter teams from the roster.
// Matches, standings and scheduling are later phases.
import { TIERS, tierOf, makePlayer } from "./engine.js";
import { tennisCfg, pointLabel, isSuddenDeath } from "./tennis.js";
import { parseEntrants, teamIssue, divKey } from "./entrants.js";

const GRADE_RATING = { D2: 2.0, D1: 2.6, C2: 3.0, C1: 3.4, B2: 3.8, B1: 4.2, A2: 4.6, A1: 5.0 };

const CATS = [["womens", "Women's"], ["mens", "Men's"], ["mixed", "Mixed"]];
// Default running order of categories within a level: Women's → Men's → Mixed.
const CAT_ORDER = Object.fromEntries(CATS.map(([k], i) => [k, i]));
// Short codes for compact chips: WD/WS, MD/MS, MXD/MXS.
const CAT_ABBR = { womens: "W", mens: "M", mixed: "MX" };
const DISC_ABBR = { doubles: "D", singles: "S" };
const divAbbr = d => `${CAT_ABBR[d.category] || ""}${DISC_ABBR[d.discipline] || ""}` || "?";
const DISCS = [["doubles", "Doubles"], ["singles", "Singles"]];
const GRADES = TIERS.map(t => t.cls).slice().reverse(); // A1 (highest) … D2 (lowest)
const FORMATS = [
  { k: "wd", cat: "womens", disc: "doubles", label: "Women's Doubles" },
  { k: "md", cat: "mens", disc: "doubles", label: "Men's Doubles" },
  { k: "xd", cat: "mixed", disc: "doubles", label: "Mixed Doubles" },
  { k: "ws", cat: "womens", disc: "singles", label: "Women's Singles" },
  { k: "ms", cat: "mens", disc: "singles", label: "Men's Singles" },
  { k: "xs", cat: "mixed", disc: "singles", label: "Mixed Singles" },
];

export function createTournaments(ctx) {
  const esc = s => String(s).replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  const uid = p => p + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  const players = () => ctx.state.players;
  const tournaments = () => ctx.state.tournaments;
  // Guests play in one tournament without joining the club roster; they live on t.guests.
  const guestById = pid => { for (const t of tournaments() || []) { const g = (t.guests || []).find(p => p.id === pid); if (g) return g; } return null; };
  const byId = pid => ctx.byId(pid) || guestById(pid);
  const findT = id => tournaments().find(t => t.id === id);
  const catLabel = c => (CATS.find(x => x[0] === c) || [])[1] || c;
  const discLabel = d => (DISCS.find(x => x[0] === d) || [])[1] || d;
  const divLabelBase = d => `${catLabel(d.category)} ${discLabel(d.discipline)} · ${d.grade}`;
  const batchNo = d => d.batch || 1;
  // Plain label used everywhere; batches past the first get a " · Batch N" suffix so they're
  // never confused with the original in the schedule, standings, or umpire view.
  const divLabel = d => batchNo(d) > 1 ? `${divLabelBase(d)} · Batch ${batchNo(d)}` : divLabelBase(d);
  const batchTag = d => batchNo(d) > 1 ? ` <span class="batchtag">batch ${batchNo(d)}</span>` : "";
  const teamSize = d => d.discipline === "singles" ? 1 : 2;
  const gradeOf = pid => { const p = byId(pid); return p ? tierOf(p.rating).cls : "—"; };
  const fmtDate = s => { try { return new Date(s + "T12:00:00").toLocaleDateString(undefined, { month: "short", day: "numeric" }); } catch (e) { return s; } };
  const weekdayOf = s => { try { return new Date(s + "T12:00:00").toLocaleDateString(undefined, { weekday: "long" }); } catch (e) { return ""; } };

  /* ---------- scheduling ---------- */
  const DEFAULT_SLOT_MIN = 40; // assumed match length (configurable per tournament)
  const slotMin = t => Math.max(5, (t && t.slotMin) || DEFAULT_SLOT_MIN);
  const slotLenMs = t => slotMin(t) * 60000;
  const warmupMin = t => (t && t.warmupMin != null) ? t.warmupMin : 5;
  const breakMin = t => (t && t.breakMin != null) ? t.breakMin : 2;
  const switchEvery = t => Math.max(1, (t && t.switchEvery) || 3); // switch ends every N points on the running score
  const isTennis = t => t && t.format === "tennis";
  const tGamesOf = t => Math.max(1, (t && t.tGames) || 6); // games to win the set
  const tDeucesOf = t => (t && t.tDeuces != null) ? Math.max(0, t.tDeuces) : 3; // deuces before sudden death
  // Deuce mode encoded in tDeuces: unset = win by 2, 0 = no-ad (sudden death), N = up to N
  // deuces with advantage then sudden death. (A big stored value also reads as "win by 2".)
  const deuceVal = t => (t && t.tDeuces != null && t.tDeuces < 900) ? String(t.tDeuces) : "adv";
  function deuceDesc(t) {
    const v = t && t.tDeuces;
    if (v == null || v >= 900) return "deuce played to win by 2";
    if (v === 0) return "sudden death at 40–40 (next point wins)";
    return `up to ${v} deuce${v > 1 ? "s" : ""} then sudden death`;
  }
  const targetPts = t => isTennis(t) ? tGamesOf(t) : Math.max(2, (t && t.target) || 6); // games (tennis) or race points
  const isSets = t => t && t.format === "sets";
  const setsOf = t => Math.max(1, (t && t.sets) || 3); // best of N
  const setsToWin = t => Math.ceil(setsOf(t) / 2);
  // Record the finished current set and roll to the next; end the match if decided.
  function awardSet(m, t, side) {
    m.setScores = m.setScores || [];
    m.setScores.push([m.scoreA || 0, m.scoreB || 0]);
    m["sets" + side] = (m["sets" + side] || 0) + 1;
    m.scoreA = 0; m.scoreB = 0; m.tbA = null; m.tbB = null;
    if ((m.setsA || 0) >= setsToWin(t) || (m.setsB || 0) >= setsToWin(t)) {
      m.done = true; // decided — the win modal shows; the umpire taps Finish to end it
      if (!m.startedAt) m.startedAt = Date.now();
    } else { m.done = false; }
  }
  // A match's outcome, mode-aware: who won + total points each (for the quotient).
  function matchOutcome(m, t) {
    if (isSets(t)) {
      const ss = m.setScores || [];
      const gfA = ss.reduce((s, x) => s + x[0], 0), gfB = ss.reduce((s, x) => s + x[1], 0);
      return { aWon: (m.setsA || 0) > (m.setsB || 0), gfA, gfB, done: m.done };
    }
    return { aWon: (m.scoreA || 0) > (m.scoreB || 0), gfA: m.scoreA || 0, gfB: m.scoreB || 0, done: m.done };
  }
  const fmtDur = ms => { const s = Math.max(0, Math.round(ms / 1000)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`; };

  /* ---------- live ticking clock (warm-up / break countdowns, match elapsed) ---------- */
  let ticker = null;
  const fired = new Set(); // countdown keys that have already announced (one beep each)
  function stopTicker() { if (ticker) { clearInterval(ticker); ticker = null; } }
  function beep() {
    try {
      const AC = window.AudioContext || window.webkitAudioContext; if (!AC) return;
      const ac = new AC(); const o = ac.createOscillator(), g = ac.createGain();
      o.connect(g); g.connect(ac.destination); o.type = "sine"; o.frequency.value = 880;
      g.gain.setValueAtTime(0.0001, ac.currentTime);
      g.gain.exponentialRampToValueAtTime(0.35, ac.currentTime + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, ac.currentTime + 0.6);
      o.start(); o.stop(ac.currentTime + 0.62);
      setTimeout(() => { try { ac.close(); } catch (e) {} }, 900);
    } catch (e) {}
  }
  function tickTimers() {
    const now = Date.now();
    let active = false;
    document.querySelectorAll("[data-elapsed]").forEach(el => { el.textContent = fmtDur(now - (+el.dataset.elapsed)); active = true; });
    document.querySelectorAll("[data-countdown]").forEach(el => {
      const rem = (+el.dataset.countdown) - now;
      if (rem > 0) { el.textContent = fmtDur(rem); active = true; }
      else {
        el.textContent = el.dataset.doneText || "time's up";
        const box = el.closest(".timerbox"); if (box) box.classList.add("timer-done");
        const k = el.dataset.key;
        if (k && !fired.has(k)) { fired.add(k); beep(); }
      }
    });
    if (!active) stopTicker();
  }
  function syncTicker() {
    stopTicker();
    if (detailTab !== "courts") return;
    tickTimers(); // paint immediately
    if (document.querySelector("[data-elapsed]") || [...document.querySelectorAll("[data-countdown]")].some(el => (+el.dataset.countdown) > Date.now()))
      ticker = setInterval(tickTimers, 1000);
  }
  const dayOf = d => d.day || (findT(openId) || {}).startDate || new Date().toISOString().slice(0, 10);
  const fmtClock = ms => { if (ms == null) return ""; try { return new Date(ms).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }); } catch (e) { return ""; } };
  const matchDurMin = m => (m.startedAt != null && m.endedAt != null) ? Math.max(1, Math.round((m.endedAt - m.startedAt) / 60000)) : null;
  function avgDurMin(t) {
    let tot = 0, n = 0;
    t.divisions.forEach(d => d.matches.forEach(m => { const dm = matchDurMin(m); if (dm) { tot += dm; n++; } }));
    return n ? Math.round(tot / n) : DEFAULT_SLOT_MIN;
  }
  function slotMs(m, d) {
    if (!m.slotTime) return null;
    const t = Date.parse(`${dayOf(d)}T${m.slotTime}:00`);
    return isNaN(t) ? null : t;
  }
  // Predict a start time + court for every schedulable match not yet started.
  function predictSchedule(t, d) {
    const avg = slotLenMs(t);
    const courts = Math.max(1, t.courts || 1);
    const now = Date.now();
    const free = new Array(courts).fill(now);
    // in-progress matches hold a court until their predicted end; if a match runs
    // past its slot, the court isn't free until now — so the next game re-estimates
    d.matches.filter(m => m.startedAt != null && m.endedAt == null && m.a && m.b)
      .forEach((m, i) => { if (i < courts) free[i] = Math.max(free[i], m.startedAt + avg, now); });
    const pending = d.matches.filter(m => m.a && m.b && m.startedAt == null && m.endedAt == null)
      .sort((x, y) => (x.round - y.round) || (ordKey(x) - ordKey(y)) || (x.slot - y.slot));
    const pred = new Map();
    pending.forEach(m => {
      let ci = 0; for (let i = 1; i < courts; i++) if (free[i] < free[ci]) ci = i;
      let start = Math.max(free[ci], now);
      const st = slotMs(m, d); if (st != null) start = Math.max(start, st);
      pred.set(m.id, { startMs: start, court: ci + 1 });
      free[ci] = start + avg;
    });
    return pred;
  }
  function nextUpLine(d, pred) {
    const live = d.matches.filter(m => m.startedAt != null && m.endedAt == null && m.a && m.b).length;
    let soonest = null;
    pred.forEach((p, id) => { if (!soonest || p.startMs < soonest.startMs) soonest = { ...p, id }; });
    if (!soonest && !live) return "";
    const parts = [];
    if (live) parts.push(`${live} on court now`);
    if (soonest) {
      const m = d.matches.find(x => x.id === soonest.id);
      const who = m ? `${teamName(d, m.a)} vs ${teamName(d, m.b)}` : "next match";
      parts.push(`next up <b>~${fmtClock(soonest.startMs)}</b> on Court ${soonest.court} — ${who}`);
    }
    return `<p class="tiny muted schednote" style="margin:0 0 8px">${parts.join(" · ")}</p>`;
  }

  /* ---------- tournament-wide day schedule (shared courts, divisions rotate) ---------- */
  const todayISO = () => new Date().toISOString().slice(0, 10);
  const divisionsForDay = (t, day) => t.divisions.filter(d => dayOf(d) === day);
  function daysOf(t) {
    return [...new Set(t.divisions.map(d => dayOf(d)))].sort();
  }
  function dayStartMs(t, day, divs) {
    const calls = divs.map(d => d.callTime).filter(Boolean)
      .map(ct => Date.parse(`${day}T${ct}:00`)).filter(v => !isNaN(v));
    if (calls.length) return Math.min(...calls);
    const def = Date.parse(`${day}T09:00:00`);
    return isNaN(def) ? Date.now() : def;
  }
  // Rotate divisions across the shared court pool: each turn, one division fills
  // the courts with its next matches (no shared team in a block), then rests while
  // the next division plays. Returns timed blocks for the day.
  // The day's divisions in the rotation order the organiser set (rotOrder),
  // falling back to call time then grade.
  function orderedDivsForDay(t, day) {
    const divs = divisionsForDay(t, day).filter(d => d.matches.some(m => m.a && m.b));
    return divs.sort((a, b) => {
      // Level is the hard boundary: a whole level plays out before the next starts, lowest
      // level first. GRADES is high→low, so the lower level has the larger index.
      const g = GRADES.indexOf(b.grade) - GRADES.indexOf(a.grade);
      if (g) return g;
      // Within a level, the organiser's chosen category order (rotOrder), else call time,
      // else the default Women's → Men's → Mixed.
      if (a.rotOrder != null || b.rotOrder != null) return (a.rotOrder == null ? 1e9 : a.rotOrder) - (b.rotOrder == null ? 1e9 : b.rotOrder);
      const ca = a.callTime ? Date.parse(`${day}T${a.callTime}:00`) : Infinity;
      const cb = b.callTime ? Date.parse(`${day}T${b.callTime}:00`) : Infinity;
      return (ca - cb) || ((CAT_ORDER[a.category] ?? 9) - (CAT_ORDER[b.category] ?? 9));
    });
  }
  function buildDaySchedule(t, day) {
    const courts = Math.max(1, t.courts || 1);
    const alternate = t.alternate !== false; // default on
    const divs = orderedDivsForDay(t, day);
    const blocks = [];
    // take up to `courts` matches from one division's queue, no team twice in a block
    const fillBlock = q => {
      const block = { div: q.d, slots: [] }, used = new Set();
      while (block.slots.length < courts && q.ms.length) {
        const idx = q.ms.findIndex(m => !used.has(m.a) && !used.has(m.b));
        if (idx < 0) break;
        const m = q.ms.splice(idx, 1)[0];
        used.add(m.a); used.add(m.b);
        block.slots.push({ m, court: block.slots.length + 1 });
      }
      return block.slots.length ? block : null;
    };
    // Group the day's divisions by level (grade); a whole level finishes before the next
    // starts (orderedDivsForDay already lays levels out lowest→highest and contiguous).
    const levels = [];
    divs.forEach(d => {
      const g = levels.find(x => x.grade === d.grade) || (levels.push({ grade: d.grade, divs: [] }), levels[levels.length - 1]);
      g.divs.push(d);
    });
    let guard = 0;
    levels.forEach(level => {
      const queues = level.divs.map(d => ({ d, ms: [...d.matches].filter(m => m.a && m.b && m.endedAt == null).sort((x, y) => ordKey(x) - ordKey(y)) }));
      const anyLeft = () => queues.some(q => q.ms.length);
      if (alternate) {
        // within the level, one category fills the courts then yields to the next; cycle round
        let di = 0;
        while (anyLeft() && guard++ < 999) {
          let q = null, scanned = 0;
          while (scanned < queues.length) { const c = queues[di % queues.length]; di++; scanned++; if (c.ms.length) { q = c; break; } }
          if (!q) break;
          const block = fillBlock(q);
          if (block) blocks.push(block);
        }
      } else {
        // each category plays all its matches before the next category in the level starts
        queues.forEach(q => { while (q.ms.length && guard++ < 999) { const block = fillBlock(q); if (!block) break; blocks.push(block); } });
      }
    });
    // lay blocks on the clock: a started block anchors to its real start; otherwise
    // it follows the previous block; a fully-finished block advances by real end.
    const avg = slotLenMs(t);
    const now = Date.now();
    let clock = dayStartMs(t, day, divs);
    blocks.forEach(b => {
      const callMs = b.div.callTime ? Date.parse(`${day}T${b.div.callTime}:00`) : null;
      const floor = (callMs != null && !isNaN(callMs)) ? Math.max(clock, callMs) : clock; // a division never plays before its call time
      const starts = b.slots.map(s => s.m.startedAt).filter(v => v != null);
      b.start = starts.length ? Math.min(...starts) : floor;
      const ends = b.slots.map(s => s.m.endedAt).filter(v => v != null);
      const allEnded = ends.length === b.slots.length;
      const anyStarted = b.slots.some(s => s.m.startedAt != null);
      // a running block that has blown past its slot pushes the next block to "now"
      const predEnd = allEnded ? Math.max(...ends) : (anyStarted ? Math.max(b.start + avg, now) : b.start + avg);
      clock = Math.max(b.start, predEnd);
    });
    return blocks;
  }

  let openId = null, newOpen = false, build = null; // build = { divisionId, slots: [playerId|null,…] }
  let newDraft = null; // { name, type, courts, start, end } — survives a re-render so a background sync can't wipe a half-filled new-tournament form
  let docRosterClose = null; // document listener that closes the roster dropdown on an outside click
  let newPlayerPrompt = null; // { name } when the "add a new player to the roster" modal is open
  let detailTab = "setup"; // setup | schedule | courts | standings
  let finishPrompt = null; // matchId whose "no team has reached the target yet" confirm is open
  let dateChangePrompt = null; // new start date awaiting "move all games?" confirmation
  let batchPrompt = null; // array of duplicate draft divisions awaiting "add another batch?" confirm
  let delDivPrompt = null; // division id awaiting a "delete this division?" confirm
  let tSettingsOpen = false; // tournament settings popover (holds the Delete action) is open
  let delTourStep = 0; // double confirm to delete a tournament: 0 closed · 1 first confirm · 2 final confirm
  let docTSetClose = null; // document listener that closes the settings popover on an outside click
  let pf = new Set(), pg = new Set(), draft = new Map(); // division batch builder: formats, grades, staged divisions

  let imp = null; // entrants import under review (see impModalHtml)
  let impPaste = null; // pasted text while the paste box is open (null = closed)
  let impResult = ""; // one-line summary of the last import, shown on the import card
  let waitSel = null; // { divId, pid } — first player tapped in a division's "needs a partner" list

  const findDiv = id => { const t = findT(openId); return t && t.divisions.find(d => d.id === id); };

  function render(quiet) {
    // quiet = a background sync refresh: skip the card entry animation so the
    // board updates in place instead of flashing every poll.
    ctx.mount.classList.toggle("no-rise", !!quiet);
    const impScroll = (ctx.mount.querySelector(".impanel") || {}).scrollTop || 0; // keep the review panel's place across re-renders
    ctx.mount.innerHTML = openId ? detailHtml(findT(openId)) : listHtml();
    const ip = ctx.mount.querySelector(".impanel"); if (ip) ip.scrollTop = impScroll;
    wire();
    syncTicker();
  }

  /* ---------- list + create ---------- */
  function listHtml() {
    let h = `<div class="row spread wrap" style="align-items:flex-end">
      <div><div class="eyebrow">Competitions</div><h2 style="font-size:22px">Tournament</h2></div>
      <button class="btn cta sm" id="tNew">+ New tournament</button></div>`;
    if (newOpen) h += newFormHtml();
    const ts = tournaments();
    if (!ts.length && !newOpen) {
      h += `<div class="empty" style="padding:28px"><h2 style="font-size:19px">No tournaments yet</h2>
        <p>Create one to set up divisions, enter teams from your roster, and track standings. You can run several at once.</p></div>`;
    }
    if (ts.length) h += `<div class="stack" style="gap:10px">` + ts.map(cardHtml).join("") + `</div>`;
    return h;
  }
  function newFormHtml() {
    const d = newDraft || (newDraft = freshDraft());
    const esc = s => String(s == null ? "" : s).replace(/"/g, "&quot;");
    return `<div class="card pad stack">
      <div class="eyebrow">New tournament</div>
      <label class="field">Name<input type="text" id="tf_name" placeholder="e.g. Tenneast Spring Open" autocomplete="off" value="${esc(d.name)}"></label>
      <div class="row wrap" style="gap:12px">
        <label class="field">Type<select id="tf_type">
          <option value="roundrobin" ${d.type === "roundrobin" ? "selected" : ""}>Round-robin</option>
          <option value="elimination" ${d.type === "elimination" ? "selected" : ""}>Single elimination</option></select></label>
        <label class="field">Courts<select id="tf_courts">${[1,2,3,4,5,6,7,8].map(n => `<option ${n === d.courts ? "selected" : ""}>${n}</option>`).join("")}</select></label>
      </div>
      <div class="row wrap" style="gap:12px">
        <label class="field">Start date<input type="date" id="tf_start" value="${esc(d.start)}"></label>
        <label class="field">End date<input type="date" id="tf_end" value="${esc(d.end)}"></label>
      </div>
      <div class="row" style="gap:8px;justify-content:flex-end">
        <button class="btn ghost" id="tf_cancel">Cancel</button>
        <button class="btn primary" id="tf_create">Create tournament</button>
      </div>
    </div>`;
  }
  function freshDraft() {
    const today = new Date().toISOString().slice(0, 10);
    return { name: "", type: "roundrobin", courts: 2, start: today, end: today };
  }
  function cardHtml(t) {
    const divs = t.divisions.length;
    const teams = t.divisions.reduce((n, d) => n + d.teams.length, 0);
    const typeLabel = t.type === "elimination" ? "Single elimination" : "Round-robin";
    const dates = t.startDate === t.endDate ? fmtDate(t.startDate) : `${fmtDate(t.startDate)} – ${fmtDate(t.endDate)}`;
    return `<div class="tcard card pad" data-open="${t.id}" role="button" tabindex="0">
      <div class="row spread" style="align-items:flex-start">
        <div><div class="tcard-name">${esc(t.name || "Untitled")}</div>
          <div class="tiny muted">${typeLabel} · ${t.courts} court${t.courts > 1 ? "s" : ""} · ${dates}</div></div>
        <span class="tchip" data-tier="c">${divs} div${divs !== 1 ? "s" : ""}</span>
      </div>
      <div class="tiny muted" style="margin-top:4px">${teams} team${teams !== 1 ? "s" : ""} entered · tap to open</div>
    </div>`;
  }

  /* ---------- detail ---------- */
  function detailHtml(t) {
    if (!t) { openId = null; return listHtml(); }
    const typeLabel = t.type === "elimination" ? "Single elimination" : "Round-robin";
    const dates = t.startDate === t.endDate ? fmtDate(t.startDate) : `${fmtDate(t.startDate)} – ${fmtDate(t.endDate)}`;
    let h = `<button class="btn ghost sm" id="tBack" style="align-self:flex-start">← All tournaments</button>
      <div class="row spread wrap" style="align-items:flex-end">
        <div><div class="eyebrow">${typeLabel} · ${t.courts} court${t.courts > 1 ? "s" : ""} · ${dates}</div>
          <h2 style="font-size:22px">${esc(t.name)}</h2></div>
        <div class="row" style="gap:8px;align-items:center">
          <a class="btn ghost sm" href="umpire.html?t=${t.id}" target="_blank" style="text-decoration:none" title="Open the umpire scoring view (share this link with umpires)">Umpire view ↗</a>
          <div class="tsetwrap">
            <button class="btn ghost sm tseticon" id="tSettings" title="Tournament settings" aria-label="Tournament settings" aria-expanded="${tSettingsOpen}">⚙</button>
            ${tSettingsOpen ? `<div class="tsetmenu" role="menu">
              <button class="tsetitem danger" id="tDelete" role="menuitem">Delete tournament</button>
            </div>` : ""}
          </div>
        </div>
      </div>${delTourModalHtml(t)}`;
    const live = t.divisions.reduce((n, d) => n + d.matches.filter(m => m.startedAt != null && m.endedAt == null && m.a && m.b).length, 0);
    const TABS = [
      ["setup", "Setup"],
      ["schedule", "Schedule"],
      ["courts", `Playing now${live ? ` <span class="livedot">${live}</span>` : ""}`],
      ["standings", "Standings"],
    ];
    h += `<div class="ttabs" role="tablist">` + TABS.map(([k, label]) =>
      `<button class="ttab ${detailTab === k ? "on" : ""}" data-ttab="${k}" role="tab" aria-selected="${detailTab === k}">${label}</button>`).join("") + `</div>`;
    h += `<div class="ttab-body">`;
    if (detailTab === "setup") h += setupTabHtml(t);
    else if (detailTab === "schedule") h += matchSettingsHtml(t) + (scheduleSectionHtml(t) || `<p class="tiny faint" style="margin:0">No matches yet. Add teams and generate matches in Setup, then set each division's day and call time.</p>`);
    else if (detailTab === "courts") h += courtsTabHtml(t);
    else if (detailTab === "standings") h += standingsTabHtml(t);
    h += `</div>`;
    return h;
  }
  function tDatesHtml(t) {
    return `<div class="card pad datesbar stack" style="gap:10px">
      <div class="datesgrid">
        <label class="field" title="First day of the tournament">Start date
          <input type="date" id="tf_estart" value="${t.startDate || ""}"></label>
        <label class="field" title="Last day — leave same as start for a one-day event">End date
          <input type="date" id="tf_eend" value="${t.endDate || t.startDate || ""}"></label>
      </div>
      <span class="tiny faint">Each division can play on any day in this range.</span>
    </div>`;
  }
  // Clock math for auto call times: "HH:MM" + minutes -> "HH:MM" (same-day, wraps at 24h).
  function addMinToClock(hhmm, add) {
    const [h, m] = String(hhmm || "09:00").split(":").map(x => parseInt(x, 10) || 0);
    let total = (((h * 60 + m + add) % 1440) + 1440) % 1440;
    return `${String(Math.floor(total / 60)).padStart(2, "0")}:${String(total % 60).padStart(2, "0")}`;
  }
  // Divisions in the order call times will run: explicit ctOrder first, else by level
  // low→high (D2 first, A1 last), then category. GRADES is high→low, so reverse the index.
  function ctDivsOrdered(t) {
    return [...t.divisions].sort((a, b) => {
      const oa = a.ctOrder, ob = b.ctOrder;
      if (oa != null && ob != null) return oa - ob;
      if (oa != null) return -1;
      if (ob != null) return 1;
      return (GRADES.indexOf(b.grade) - GRADES.indexOf(a.grade)) || ((CAT_ORDER[a.category] ?? 9) - (CAT_ORDER[b.category] ?? 9));
    });
  }
  // One combined panel: who's playing + order (checkbox, arrows, drag) with each division's
  // day & call time in the same row. Generate auto-fills the call times; every field stays
  // hand-editable afterwards.
  // Collapse state for the call-times list is a local, per-tournament convenience (kept in
  // localStorage so it survives a reload) — not synced, so collapsing on one device doesn't
  // fold it up on another.
  const ctCollapseKey = tid => "cs_ctcollapse_" + tid;
  const ctIsCollapsed = tid => { try { return localStorage.getItem(ctCollapseKey(tid)) === "1"; } catch (_) { return false; } };
  const ctSetCollapsed = (tid, v) => { try { v ? localStorage.setItem(ctCollapseKey(tid), "1") : localStorage.removeItem(ctCollapseKey(tid)); } catch (_) {} };
  // Add-divisions picker collapse: same per-tournament, defaults-expanded convenience as Call times,
  // so a freshly created tournament always opens with every section expanded.
  const adCollapseKey = tid => "cs_adcollapse_" + tid;
  const adIsCollapsed = tid => { try { return localStorage.getItem(adCollapseKey(tid)) === "1"; } catch (_) { return false; } };
  const adSetCollapsed = (tid, v) => { try { v ? localStorage.setItem(adCollapseKey(tid), "1") : localStorage.removeItem(adCollapseKey(tid)); } catch (_) {} };
  const fmtHM = s => { const p = String(s || "").split(":"); const h = +p[0], m = +p[1]; if (isNaN(h)) return s || ""; const ap = h < 12 ? "AM" : "PM"; return `${((h + 11) % 12) + 1}:${String(isNaN(m) ? 0 : m).padStart(2, "0")} ${ap}`; };
  function autoCallTimesHtml(t) {
    const start = t.ctStart || "09:00";
    const gap = Math.max(5, parseInt(t.ctGap, 10) || 90);
    const ordered = ctDivsOrdered(t);
    const collapsed = ctIsCollapsed(t.id);
    if (collapsed) {
      const nPlay = ordered.filter(d => !d.ctSkip).length;
      const nSet = ordered.filter(d => !d.ctSkip && d.callTime).length;
      return `<div class="card pad">
        <div class="row spread" style="align-items:center;gap:12px">
          <div><div class="eyebrow">Call times</div>
            <span class="tiny faint">${nPlay} division${nPlay !== 1 ? "s" : ""} playing${nSet ? ` · ${nSet} timed` : ""} · from ${fmtHM(start)}</span></div>
          <button class="btn ghost sm ctcollapse" id="ct_toggle" aria-expanded="false">See playing order ▾</button>
        </div>
      </div>`;
    }
    const rows = ordered.map((d, idx) => {
      const playing = !d.ctSkip;
      return `<div class="ctrow${playing ? "" : " off"}" data-ctid="${d.id}">
        <label class="ctchk" title="Playing"><input type="checkbox" data-ctplay="${d.id}" ${playing ? "checked" : ""}></label>
        <span class="ctlabel" style="--gb:var(--t-${gradeKey(d)})">${divLabelBase(d)}${batchTag(d)}</span>
        <div class="ctfields">
          <input type="date" class="divday ctf ctdate" data-divday="${d.id}" value="${dayOf(d)}" aria-label="Day">
          <input type="time" class="divday ctf cttime2" data-calltime="${d.id}" value="${d.callTime || ""}" aria-label="Call time">
        </div>
        <div class="ctrail">
          <span class="morder">
            <button class="iconbtn" data-ctmove="${d.id}:up" title="Earlier" ${idx === 0 ? "disabled" : ""}>↑</button>
            <button class="iconbtn" data-ctmove="${d.id}:down" title="Later" ${idx === ordered.length - 1 ? "disabled" : ""}>↓</button>
          </span>
          <span class="cthandle" title="Drag to reorder" aria-hidden="true">⠿</span>
        </div>
      </div>`;
    }).join("");
    return `<div class="card pad stack">
      <div class="eyebrow">Call times</div>
      <p class="tiny faint" style="margin:0">Set a start time and gap, then tap Generate to fill every call time. Tick the divisions playing, order them, and adjust any day or time right here — the last change wins.</p>
      <div class="ctctls">
        <label class="ctlbl">Start time
          <input type="time" id="ct_start" value="${start}"></label>
        <span class="ctlbl">Gap
          <input type="number" id="ct_gaph" class="gnum" min="0" max="8" value="${Math.floor(gap / 60)}" aria-label="Gap hours"><span class="ctunit">hr</span>
          <input type="number" id="ct_gapm" class="gnum" min="0" max="59" step="5" value="${gap % 60}" aria-label="Gap minutes"><span class="ctunit">min</span></span>
        <button class="btn primary ctgen" id="ct_gen">Generate call times</button>
      </div>
      <div class="ctlist">${rows}</div>
      <div class="ctfoot"><button class="btn ghost sm ctcollapse" id="ct_toggle" aria-expanded="true">Collapse ▴</button></div>
    </div>`;
  }
  function batchModalHtml() {
    if (!batchPrompt || !batchPrompt.length) return "";
    const one = batchPrompt.length === 1;
    const names = batchPrompt.map(d => `“${divLabelBase(d)}”`).join(", ");
    return `<div class="pagemodal"><div class="wonpanel">
      <div class="woneyebrow">Already added</div>
      <div class="wontitle">${names} ${one ? "is" : "are"} already in this tournament</div>
      <div class="wonsub">Add another batch to play on a different day? It’ll appear as a separate division tagged “batch 2”, with its own teams and date.</div>
      <div class="wonbtns">
        <button class="btn cta" data-addbatch="1">Add ${one ? "another batch" : "batches"}</button>
        <button class="btn ghost" data-cancelbatch="1">Skip</button>
      </div></div></div>`;
  }
  function delDivModalHtml() {
    if (!delDivPrompt) return "";
    const d = findDiv(delDivPrompt); if (!d) return "";
    const nTeams = d.teams.length, nMatches = d.matches.filter(m => m.a && m.b).length;
    const bits = [nTeams ? `${nTeams} ${teamSize(d) === 1 ? "player" : "team"}${nTeams !== 1 ? "s" : ""}` : "", nMatches ? `${nMatches} match${nMatches !== 1 ? "es" : ""}` : ""].filter(Boolean);
    return `<div class="pagemodal"><div class="wonpanel">
      <div class="woneyebrow" style="color:var(--warn)">Delete division</div>
      <div class="wontitle">Delete “${divLabelBase(d)}”?</div>
      <div class="wonsub">${bits.length ? `This removes its ${bits.join(" and ")}. ` : ""}This can’t be undone.</div>
      <div class="wonbtns">
        <button class="btn danger" data-confirmdeldiv="${d.id}">Delete division</button>
        <button class="btn ghost" data-canceldeldiv="1">Cancel</button>
      </div></div></div>`;
  }
  function confirmDelDiv(divId) {
    const t = findT(openId);
    if (t) t.divisions = t.divisions.filter(d => d.id !== divId);
    delDivPrompt = null; ctx.save(); render();
  }
  function cancelDelDiv() { delDivPrompt = null; render(); }
  // Two-step ("double") confirmation before a tournament is deleted — it takes all its
  // divisions, teams and scores with it, so one tap can't do it.
  function delTourModalHtml(t) {
    if (!delTourStep || !t) return "";
    const nDivs = (t.divisions || []).length;
    const nTeams = (t.divisions || []).reduce((n, d) => n + (d.teams || []).length, 0);
    const bits = [nDivs ? `${nDivs} division${nDivs !== 1 ? "s" : ""}` : "", nTeams ? `${nTeams} team${nTeams !== 1 ? "s" : ""}` : ""].filter(Boolean);
    if (delTourStep === 1) {
      return `<div class="pagemodal"><div class="wonpanel">
        <div class="woneyebrow" style="color:var(--warn)">Delete tournament</div>
        <div class="wontitle">Delete “${esc(t.name)}”?</div>
        <div class="wonsub">${bits.length ? `This removes its ${bits.join(" and ")}, with every match and score. ` : ""}This can’t be undone.</div>
        <div class="wonbtns">
          <button class="btn danger" id="tDelStep2">Delete tournament</button>
          <button class="btn ghost" id="tDelCancel">Cancel</button>
        </div></div></div>`;
    }
    return `<div class="pagemodal"><div class="wonpanel">
      <div class="woneyebrow" style="color:var(--bad)">Final check</div>
      <div class="wontitle">Permanently delete “${esc(t.name)}”?</div>
      <div class="wonsub">This is the last step. Everything in this tournament is erased on every device and <strong>cannot be recovered</strong>.</div>
      <div class="wonbtns">
        <button class="btn danger" id="tDelConfirm">Yes, delete it forever</button>
        <button class="btn ghost" id="tDelCancel">Keep it</button>
      </div></div></div>`;
  }
  function deleteTournament() {
    const t = findT(openId); if (!t) return;
    const id = t.id;
    const S = ctx.state;
    S.tournaments = (S.tournaments || []).filter(x => x.id !== id);
    S.deletedTournaments = [...new Set([...(S.deletedTournaments || []), id])]; // tombstone so sync drops it on the cloud + other devices
    delTourStep = 0; tSettingsOpen = false; openId = null; detailTab = "setup";
    ctx.save(); render();
  }
  function newPlayerModalHtml() {
    if (!newPlayerPrompt || !build) return "";
    const d = findDiv(build.divisionId); if (!d) return "";
    const defGrade = d.grade;
    const defGender = d.category === "womens" ? "f" : d.category === "mens" ? "m" : "";
    return `<div class="pagemodal"><div class="wonpanel">
      <div class="woneyebrow">New player</div>
      <div class="wontitle">Add a player to the roster</div>
      <div class="npform">
        <label class="divday-lbl tiny muted" style="flex-direction:column;align-items:stretch;gap:4px">Name
          <input type="text" id="np2_name" value="${esc(newPlayerPrompt.name || "")}" autocomplete="off"></label>
        <div class="row" style="gap:10px">
          <label class="divday-lbl tiny muted" style="flex-direction:column;align-items:stretch;gap:4px;flex:1">Level
            <select id="np2_grade">${GRADES.map(g => `<option ${g === defGrade ? "selected" : ""}>${g}</option>`).join("")}</select></label>
          <label class="divday-lbl tiny muted" style="flex-direction:column;align-items:stretch;gap:4px;flex:1">Gender
            <select id="np2_gender">
              <option value="" ${defGender === "" ? "selected" : ""}>—</option>
              <option value="f" ${defGender === "f" ? "selected" : ""}>Women</option>
              <option value="m" ${defGender === "m" ? "selected" : ""}>Men</option>
            </select></label>
        </div>
      </div>
      <div class="wonbtns">
        <button class="btn cta" data-createnewplayer="1">Add player</button>
        <button class="btn ghost" data-cancelnewplayer="1">Cancel</button>
      </div></div></div>`;
  }
  function openNewPlayer(name) { newPlayerPrompt = { name: (name || "").trim() }; render(); }
  function cancelNewPlayer() { newPlayerPrompt = null; render(); }
  function createNewPlayer() {
    const el = ctx.mount;
    const name = el.querySelector("#np2_name").value.trim();
    if (!name) { el.querySelector("#np2_name").focus(); return; }
    const grade = el.querySelector("#np2_grade").value;
    const gender = el.querySelector("#np2_gender").value || null;
    const p = makePlayer(name, GRADE_RATING[grade] || 3.5, gender);
    ctx.state.players.push(p);
    const d = build && findDiv(build.divisionId);
    if (d) {
      if (teamSize(d) === 1) d.teams.push({ id: uid("tm"), players: [p.id] });
      else { const i = build.slots.indexOf(null); if (i >= 0) build.slots[i] = p.id; }
      build.justOpened = true; build.hideResults = false; build.q = "";
    }
    newPlayerPrompt = null; ctx.save(); render();
  }
  /* ---------- entrants import (CSV / pasted list → divisions, teams, players) ---------- */
  const shortDiv = (category, discipline, grade) => `${CAT_ABBR[category] || ""}${DISC_ABBR[discipline] || ""} · ${grade}`;
  const SRC_LABEL = { row: "Same line", cell: "Same line", partner: "Partner column", team: "Team number", guess: "Guessed: next row", manual: "Paired by you" };
  const lowestGrade = gs => (gs || []).filter(g => GRADES.includes(g)).sort((a, b) => GRADES.indexOf(b) - GRADES.indexOf(a))[0] || null;

  function importCardHtml() {
    return `<div class="card pad stack impcard">
      <div class="eyebrow">Import entrants</div>
      <p class="tiny muted" style="margin:0">Upload a CSV or paste a list of teams. Divisions, pairs and new players are set up for you, and anything unclear is asked before it's added.</p>
      <div class="row wrap" style="gap:8px">
        <label class="btn sm primary impfile">Upload CSV<input type="file" id="imp_file" accept=".csv,.tsv,.txt,text/csv,text/plain"></label>
        <button class="btn sm ghost" id="imp_pastebtn" aria-expanded="${impPaste != null}">${impPaste != null ? "Close paste" : "Paste list"}</button>
      </div>
      ${impPaste != null ? `<textarea id="imp_text" rows="6" placeholder="Women's Doubles C1, Bobbie H, Andy Ayes&#10;Mixed Doubles C1, Bobbie H, Ronald Q">${esc(impPaste)}</textarea>
        <div class="row" style="justify-content:flex-end"><button class="btn sm primary" id="imp_review">Review</button></div>` : ""}
      ${impResult ? `<p class="tiny impdone" style="margin:0">${esc(impResult)}</p>` : ""}
    </div>`;
  }
  function startImport(text, fileName) {
    const t = findT(openId); if (!t) return;
    const r = parseEntrants(text, [...players(), ...(t.guests || [])], { gradeOf: id => { const p = byId(id); return p ? tierOf(p.rating).cls : null; } });
    if (!r.groups.length) {
      impResult = r.orphans.length
        ? "No divisions found. Put a division like \"WD C1\" in each row, or as a heading above its teams."
        : "Couldn't find any entries. Each team needs a division (like WD C1) and player names.";
      render(); return;
    }
    const people = {};
    Object.entries(r.people).forEach(([k, p]) => {
      const m = p.match, linked = m.status === "exact" || m.status === "short";
      people[k] = { raw: p.raw, status: m.status, candidates: m.candidates, id: linked ? m.id : null,
        kind: linked ? "link" : null, // link (existing player) | member | guest | null (undecided)
        asNew: m.status === "new", gender: p.gender, level: p.level, cats: [...p.cats], grades: [...p.grades] };
    });
    imp = {
      fileName: fileName || "Pasted list", rows: r.rows, people, orphans: r.orphans,
      groups: r.groups.map(g => ({ ...g, sel: null, teams: g.teams.map(tm => ({ ...tm, state: (tm.source === "guess" || tm.flag) ? "pending" : "ok" })) })),
    };
    impPaste = null; impResult = ""; render();
  }
  const impP = k => imp.people[k];
  const impDecided = p => p.kind === "link" ? !!p.id : (p.kind === "member" || p.kind === "guest");
  const inferGender = p => p.cats.includes("womens") ? "f" : p.cats.includes("mens") ? "m" : null;
  const impLinked = k => { const p = impP(k); return p.kind === "link" && p.id ? byId(p.id) : null; };
  const impName = k => { const pl = impLinked(k); return pl ? pl.name : impP(k).raw; };
  const impGender = k => { const pl = impLinked(k); if (pl) return pl.gender || null; const p = impP(k); return p.gender || inferGender(p); };
  // A player's level: their roster grade, else the level noted in the file (new players).
  const impLevel = k => { const pl = impLinked(k); return pl ? tierOf(pl.rating).cls : (impP(k).level || null); };
  // Players entered below their own level, i.e. stronger than the division they're in.
  const impDown = (g, tm) => tm.names.filter(k => { const i = GRADES.indexOf(impLevel(k)); return i >= 0 && i < GRADES.indexOf(g.grade); });
  // Gender rules first, then playing down; "Keep" (state kept) accepts either.
  const impIssue = (g, tm) => {
    if (tm.state === "kept") return null;
    const gi = teamIssue(g.category, g.discipline, tm.names.map(impGender)); if (gi) return gi;
    const down = impDown(g, tm);
    return down.length ? { msg: `${down.map(k => `${impName(k)} is ${impLevel(k)}`).join(", ")}: playing down`, down: true } : null;
  };
  const impUsed = () => [...new Set(imp.groups.flatMap(g => [...g.teams.flatMap(x => x.names), ...g.loose]))];
  const impReady = (g, tm) => (tm.state === "ok" || tm.state === "kept") && !impIssue(g, tm) && tm.names.every(k => impDecided(impP(k)));

  function impPersonHtml(k) {
    const p = impP(k), raw = esc(p.raw);
    const back = `<button class="linkbtn" data-impback="${k}">Back</button>`;
    let body;
    if (p.kind === "link" && p.id) {
      const pl = byId(p.id);
      body = `<span class="grow"><b>${raw}</b> <span class="faint">→</span> ${esc(pl ? pl.name : "?")}${pl && pl.guest ? ` <span class="guesttag static">Guest</span>` : ""}</span>
        <button class="btn sm ghost" data-impnot="${k}">${p.status === "short" ? "Not them" : "Change"}</button>`;
    } else if (!p.asNew && p.status === "suggest") {
      const c = byId(p.candidates[0]);
      body = `<span class="grow"><b>${raw}</b> isn't in the club roster. Did you mean <b>${esc(c ? c.name : "?")}</b>?</span>
        <span class="row" style="gap:6px"><button class="btn sm primary" data-implink="${k}:${p.candidates[0]}">Yes</button><button class="btn sm ghost" data-impnew="${k}">No, new player</button></span>`;
    } else if (!p.asNew && p.status === "ambiguous") {
      body = `<span class="grow"><b>${raw}</b> matches ${p.candidates.length} players</span>
        <select class="impsel" data-impchoose="${k}"><option value="">Choose…</option>${p.candidates.map(id => { const c = byId(id); return c ? `<option value="${id}">${esc(c.name)}</option>` : ""; }).join("")}<option value="new">Someone new</option></select>`;
    } else {
      const needG = !p.gender && !inferGender(p);
      body = `<span class="grow"><b>${raw}</b> isn't in the club roster. Add as:</span>
        <span class="row wrap" style="gap:6px;justify-content:flex-end">
          <span class="seg"><button data-impkind="${k}:member" aria-pressed="${p.kind === "member"}">Member</button><button data-impkind="${k}:guest" aria-pressed="${p.kind === "guest"}">Guest</button></span>
          ${needG ? `<span class="seg" title="Gender"><button data-impg="${k}:f" aria-pressed="${p.gender === "f"}">W</button><button data-impg="${k}:m" aria-pressed="${p.gender === "m"}">M</button></span>` : ""}
          ${p.status !== "new" ? back : ""}</span>`;
    }
    return `<div class="improw imperson${impDecided(p) ? "" : " undecided"}">${body}</div>`;
  }
  function impTeamHtml(gi, g, tm, ti) {
    const names = tm.names.map(k => esc(impName(k)) + (impP(k).kind === "guest" ? ` <span class="guesttag static">Guest</span>` : "")).join(` <span class="faint">+</span> `);
    const iss = impIssue(g, tm);
    let tags = "", btns = "";
    if (tm.moved) tags += `<span class="imptag sure">Moved from ${tm.moved}</span>`;
    if (tm.state === "pending") {
      tags += tm.flag === "conflict" ? `<span class="imptag bad">Partners don't match</span>` : `<span class="imptag guess">${SRC_LABEL.guess}</span>`;
      btns = `<button class="btn sm primary" data-impok="${gi}:${ti}">Looks right</button><button class="btn sm ghost" data-impsplit="${gi}:${ti}">Split</button>`;
    } else if (iss && iss.down) {
      tags += `<span class="imptag guess">${esc(iss.msg)}</span>`;
      btns = `<button class="btn sm primary" data-impkeep="${gi}:${ti}">Keep</button><button class="btn sm ghost" data-impsplit="${gi}:${ti}">Split</button>`;
    } else if (iss) {
      tags += `<span class="imptag bad">${esc(iss.msg)}</span>`;
      btns = (iss.moveTo ? `<button class="btn sm primary" data-impmove="${gi}:${ti}:${iss.moveTo}">Move to ${shortDiv(iss.moveTo, g.discipline, g.grade)}</button>` : "") +
        `<button class="btn sm ghost" data-impkeep="${gi}:${ti}">Keep</button>`;
    } else if (g.discipline === "doubles" && !tm.moved) {
      tags += `<span class="imptag sure">${tm.state === "kept" ? "Kept" : tm.source === "guess" ? "Confirmed" : SRC_LABEL[tm.source] || "Paired"}</span>`;
    }
    return `<div class="improw"><span class="grow">${names}</span><span class="row wrap" style="gap:6px;justify-content:flex-end">${tags}${btns ? `<span class="impbtns">${btns}</span>` : ""}</span></div>`;
  }
  function impModalHtml(t) {
    if (!imp) return "";
    const used = impUsed();
    const ppl = used.filter(k => impP(k).status !== "exact");
    const undecided = used.filter(k => !impDecided(impP(k)));
    const newUndecided = used.filter(k => { const p = impP(k); return !impDecided(p) && (p.asNew || p.status === "new"); });
    let ready = 0, look = undecided.length;
    imp.groups.forEach(g => g.teams.forEach(tm => { if (impReady(g, tm)) ready++; else if (tm.state === "pending" || impIssue(g, tm)) look++; }));
    const downTeams = imp.groups.reduce((n, g) => n + g.teams.filter(tm => { const i = impIssue(g, tm); return i && i.down; }).length, 0);
    const loose = imp.groups.reduce((n, g) => n + (g.discipline === "doubles" ? g.loose.length : 0), 0);
    const groupsHtml = imp.groups.map((g, gi) => {
      if (!g.teams.length && !g.loose.length) return "";
      const exists = t.divisions.some(x => sameDiv(x, g));
      const looseHtml = g.loose.length && g.discipline === "doubles" ? `<div class="improw" style="display:block">
          <div class="tiny muted" style="margin-bottom:6px">Needs a partner · tap two to pair</div>
          <div class="preview">${g.loose.map(k => `<button class="wchip${g.sel === k ? " sel" : ""}" data-imppick="${gi}:${k}">${esc(impName(k))}</button>`).join("")}</div></div>` : "";
      return `<div class="impsec">
        <div class="impsechd"><span class="gdot" style="background:var(--t-${(g.grade[0] || "d").toLowerCase()})"></span>${catLabel(g.category)} ${discLabel(g.discipline)} · ${g.gradeGuess
            ? `<select class="impsel impgrade" data-impgrade="${gi}" title="The list says class ${g.letter}; level picked from the players">${[g.letter + "1", g.letter + "2"].map(x => `<option ${x === g.grade ? "selected" : ""}>${x}</option>`).join("")}</select>`
            : g.grade}
          ${g.callTime ? `<span class="impcall">call ${fmtClock(Date.parse(`2000-01-01T${g.callTime}:00`))}</span>` : ""}
          ${exists ? "" : `<span class="imptag new">New division</span>`}</div>
        ${g.gradeGuess ? `<div class="tiny muted impnote">The list says "class ${g.letter}", so the level was picked from the players. Change it if needed.</div>` : ""}
        ${g.teams.map((tm, ti) => impTeamHtml(gi, g, tm, ti)).join("")}${looseHtml}
      </div>`;
    }).join("");
    const go = undecided.length
      ? `<button class="btn cta" id="imp_apply" data-undecided="1">Answer ${undecided.length} player question${undecided.length > 1 ? "s" : ""}</button>`
      : `<button class="btn cta" id="imp_apply">${ready ? `Add ${ready} ${ready === 1 ? "entry" : "entries"}` : "Done"}</button>`;
    return `<div class="pagemodal"><div class="wonpanel impanel">
      <div class="woneyebrow">Import entrants</div>
      <div class="wontitle">${esc(imp.fileName)}</div>
      <div class="wonsub">${imp.rows} rows · ${imp.groups.filter(g => g.teams.length || g.loose.length).length} divisions · ${ready} ready${look ? ` · ${look} need${look === 1 ? "s" : ""} a look` : ""}</div>
      ${downTeams > 1 ? `<div class="row" style="justify-content:center"><button class="btn sm ghost" id="imp_keepdown">Keep all ${downTeams} playing-down teams</button></div>` : ""}
      ${ppl.length ? `<div class="impsec">
        <div class="impsechd">Players${newUndecided.length > 1 ? `<span class="row" style="gap:6px;margin-left:auto"><button class="btn sm ghost" data-impall="guest">All new as guests</button><button class="btn sm ghost" data-impall="member">All new as members</button></span>` : ""}</div>
        ${ppl.map(impPersonHtml).join("")}</div>` : ""}
      ${groupsHtml}
      ${imp.orphans.length ? `<div class="impsec"><div class="impsechd">No division found</div><div class="improw"><span class="grow tiny muted">${imp.orphans.map(esc).join(", ")}: put a division in their row or a heading above them, then import again.</span></div></div>` : ""}
      ${loose ? `<p class="tiny muted" style="margin:0;text-align:left">Anyone left without a partner is added to their division's "needs a partner" list, so you can pair them later.</p>` : ""}
      <div class="wonbtns"><button class="btn ghost" id="imp_cancel">Cancel</button>${go}</div>
    </div></div>`;
  }
  // Review-screen actions — each tweaks `imp` and re-renders.
  function impAct(kind, a, b, c) {
    if (!imp) return;
    const g = imp.groups[+a];
    if (kind === "kind") { const p = impP(a); p.kind = b; p.id = null; }
    else if (kind === "gender") impP(a).gender = b;
    else if (kind === "link") { const p = impP(a); p.kind = "link"; p.id = b; p.asNew = false; }
    else if (kind === "new") { const p = impP(a); p.asNew = true; p.kind = null; p.id = null; }
    else if (kind === "not") { const p = impP(a); p.kind = null; p.id = null; p.asNew = p.status === "short"; }
    else if (kind === "back") { const p = impP(a); p.asNew = false; p.kind = p.status === "short" ? "link" : null; p.id = p.status === "short" ? p.candidates[0] : null; }
    else if (kind === "choose") { if (b === "new") impAct("new", a); else if (b) impAct("link", a, b); return; }
    else if (kind === "all") impUsed().forEach(k => { const p = impP(k); if (!impDecided(p) && (p.asNew || p.status === "new")) p.kind = a; });
    else if (kind === "ok") g.teams[+b].state = "ok";
    else if (kind === "keep") g.teams[+b].state = "kept";
    else if (kind === "keepdown") imp.groups.forEach(x => x.teams.forEach(tm => { const i = impIssue(x, tm); if (i && i.down && tm.state !== "pending") tm.state = "kept"; }));
    else if (kind === "split") { const tm = g.teams.splice(+b, 1)[0]; g.loose.push(...tm.names.filter(k => !g.loose.includes(k))); }
    else if (kind === "move") {
      const tm = g.teams.splice(+b, 1)[0];
      const key = divKey({ category: c, discipline: g.discipline, grade: g.grade });
      let tg = imp.groups.find(x => x.key === key);
      if (!tg) { tg = { key, category: c, discipline: g.discipline, grade: g.grade, teams: [], loose: [], sel: null }; imp.groups.splice(+a + 1, 0, tg); }
      tm.state = "ok"; tm.moved = shortDiv(g.category, g.discipline, g.grade); tg.teams.push(tm);
    }
    else if (kind === "grade") { g.grade = b; g.key = divKey(g); }
    else if (kind === "pick") {
      if (!g.sel || g.sel === b) g.sel = g.sel === b ? null : b;
      else { g.teams.push({ names: [g.sel, b], source: "manual", flag: null, state: "ok" }); g.loose = g.loose.filter(k => k !== g.sel && k !== b); g.sel = null; }
    }
    render();
  }
  function applyImport() {
    const t = findT(openId); if (!t || !imp) return;
    const undecided = impUsed().filter(k => !impDecided(impP(k)));
    if (undecided.length) { const el = ctx.mount.querySelector(".imperson.undecided"); if (el) { el.scrollIntoView({ block: "center", behavior: "smooth" }); el.classList.add("nudge"); } return; }
    const made = {}; let members = 0, guests = 0, added = 0, dup = 0, newDivs = 0, waiting = 0, timed = 0;
    const pidOf = k => {
      const p = impP(k);
      if (p.kind === "link") return p.id;
      if (made[k]) return made[k];
      const grade = p.level || lowestGrade(p.grades);
      // Hand-typed lists are often all lower case ("jerome caylao") — capitalise new names.
      const name = /[A-Z]/.test(p.raw) ? p.raw : p.raw.replace(/(^|[\s'-])([a-z])/g, (_, s, c) => s + c.toUpperCase());
      const pl = makePlayer(name, GRADE_RATING[grade] || 3.5, p.gender || inferGender(p));
      if (p.kind === "guest") { pl.guest = true; (t.guests = t.guests || []).push(pl); guests++; }
      else { players().push(pl); members++; }
      return (made[k] = pl.id);
    };
    imp.groups.forEach(g => {
      const ready = [], wait = [...g.loose];
      g.teams.forEach(tm => { if (impReady(g, tm)) ready.push(tm); else wait.push(...tm.names); });
      if (!ready.length && (!wait.length || g.discipline === "singles")) return;
      let d = t.divisions.filter(x => sameDiv(x, g)).sort((x, y) => batchNo(x) - batchNo(y))[0];
      if (!d) { d = { id: uid("d"), category: g.category, discipline: g.discipline, grade: g.grade, teams: [], matches: [] }; t.divisions.push(d); newDivs++; }
      if (g.callTime && d.callTime !== g.callTime) { d.callTime = g.callTime; d.ctSkip = false; timed++; } // the list's call time wins
      ready.forEach(tm => {
        const pids = tm.names.map(pidOf), key = pids.slice().sort().join("+");
        const exists = d.teams.some(x => x.players.slice().sort().join("+") === key) || (pids.length === 1 && d.teams.some(x => x.players.includes(pids[0])));
        if (exists) { dup++; return; }
        d.teams.push({ id: uid("tm"), players: pids }); added++;
      });
      if (g.discipline === "doubles") {
        const inTeam = new Set(d.teams.flatMap(x => x.players)), w = new Set(d.waiting || []);
        wait.forEach(k => { const pid = pidOf(k); if (!inTeam.has(pid) && !w.has(pid)) { w.add(pid); waiting++; } });
        d.waiting = [...w].filter(pid => !inTeam.has(pid));
      }
    });
    const bits = [`Added ${added} ${added === 1 ? "entry" : "entries"}`];
    if (newDivs) bits.push(`${newDivs} new division${newDivs > 1 ? "s" : ""}`);
    if (members) bits.push(`${members} new member${members > 1 ? "s" : ""}`);
    if (guests) bits.push(`${guests} guest${guests > 1 ? "s" : ""}`);
    if (timed) bits.push(`${timed} call time${timed > 1 ? "s" : ""} set`);
    if (waiting) bits.push(`${waiting} waiting for a partner`);
    if (dup) bits.push(`${dup} already entered, skipped`);
    impResult = bits.join(" · ") + ".";
    imp = null; ctx.save(); render();
  }
  // "Needs a partner" list on a doubles division card: tap two names to make a team.
  function waitingHtml(d) {
    const w = (d.waiting || []).filter(pid => byId(pid));
    if (!w.length || teamSize(d) === 1) return "";
    return `<div class="waitbox"><div class="tiny muted">Needs a partner · tap two to pair</div>
      <div class="preview">${w.map(pid => { const p = byId(pid), on = waitSel && waitSel.divId === d.id && waitSel.pid === pid;
        return `<span class="wchip${on ? " sel" : ""}"><button class="wname" data-wpick="${d.id}:${pid}">${esc(p.name)}${p.guest ? ` <span class="guesttag static">Guest</span>` : ""}</button><button class="x" data-wdel="${d.id}:${pid}" aria-label="Remove ${esc(p.name)}">×</button></span>`; }).join("")}</div></div>`;
  }
  function waitPick(divId, pid) {
    const d = findDiv(divId); if (!d) return;
    if (!waitSel || waitSel.divId !== divId || waitSel.pid === pid) { waitSel = waitSel && waitSel.divId === divId && waitSel.pid === pid ? null : { divId, pid }; render(); return; }
    d.teams.push({ id: uid("tm"), players: [waitSel.pid, pid] });
    d.waiting = (d.waiting || []).filter(x => x !== pid && x !== waitSel.pid);
    waitSel = null; ctx.save(); render();
  }
  function waitDel(divId, pid) {
    const d = findDiv(divId); if (!d) return;
    d.waiting = (d.waiting || []).filter(x => x !== pid);
    if (waitSel && waitSel.pid === pid) waitSel = null;
    ctx.save(); render();
  }
  // Turn a guest into a club member (keeps the same id, so their teams stay intact).
  function promoteGuest(pid) {
    const t = tournaments().find(x => (x.guests || []).some(p => p.id === pid)); if (!t) return;
    const p = t.guests.find(x => x.id === pid);
    if (!confirm(`Add ${p.name} to the club roster as a member?`)) return;
    t.guests = t.guests.filter(x => x.id !== pid);
    delete p.guest; players().push(p);
    ctx.save(); render();
  }
  function dateModalHtml() {
    if (!dateChangePrompt) return "";
    return `<div class="pagemodal"><div class="wonpanel">
      <div class="woneyebrow">Tournament date changed</div>
      <div class="wontitle">Change all games to ${fmtDate(dateChangePrompt)}?</div>
      <div class="wonsub">This sets every division's playing day to the new date. Call times stay the same.</div>
      <div class="wonbtns">
        <button class="btn cta" data-applydateall="1">Update dates</button>
        <button class="btn ghost" data-canceldate="1">Cancel</button>
      </div></div></div>`;
  }
  function setupTabHtml(t) {
    let h = dateModalHtml() + batchModalHtml() + delDivModalHtml() + newPlayerModalHtml() + impModalHtml(t) + tDatesHtml(t) + importCardHtml() + divisionBuilderHtml(t) + (t.divisions.length ? autoCallTimesHtml(t) : "");
    if (!t.divisions.length) return h + `<p class="tiny faint" style="margin:0">No divisions yet. Add one (e.g. Women's Doubles · C1), then enter teams from your roster.</p>`;
    const today = todayISO();
    // Division cards follow the same order as the Call times list above, so reordering call
    // times reorders these too; default is lowest level → highest.
    const sorted = ctDivsOrdered(t);
    return h + `<div class="stack" style="gap:12px">` + sorted.map(d => divisionHtml(t, d)).join("") + `</div>`;
  }
  function matchSettingsHtml(t) {
    const alternate = t.alternate !== false;
    const games = tGamesOf(t);
    return `<div class="card pad stack">
      <div class="eyebrow">Match format &amp; courts</div>
      <div class="msgrid">
        <label class="msfield" title="How many courts are in use">Courts
          <select class="msf" id="sch_courts">${[1,2,3,4,5,6,7,8].map(n => `<option ${n === t.courts ? "selected" : ""}>${n}</option>`).join("")}</select></label>
        <label class="msfield" title="Games to win the match — first to this many">Race to
          <input type="number" class="msf" id="sch_tgames" min="1" max="12" value="${games}"></label>
        <label class="msfield" title="How 40–40 is resolved: Win by 2 plays advantage without limit; Sudden death ends it on the next point (no-ad); Max N plays up to N deuces with advantage, then sudden death">Deuce
          <select class="msf mswide" id="sch_deuce">
            <option value="adv" ${deuceVal(t) === "adv" ? "selected" : ""}>Win by 2</option>
            <option value="0" ${deuceVal(t) === "0" ? "selected" : ""}>Sudden death</option>
            <option value="1" ${deuceVal(t) === "1" ? "selected" : ""}>Max 1 deuce</option>
            <option value="2" ${deuceVal(t) === "2" ? "selected" : ""}>Max 2 deuces</option>
            <option value="3" ${deuceVal(t) === "3" ? "selected" : ""}>Max 3 deuces</option>
          </select></label>
        <label class="msfield" title="Assumed length of a match, used to estimate times">Match ~mins
          <input type="number" class="msf" id="sch_slot" min="5" max="180" step="5" value="${slotMin(t)}"></label>
        <label class="msfield" title="Warm-up countdown length">Warm-up
          <input type="number" class="msf" id="sch_warm" min="0" max="30" value="${warmupMin(t)}"></label>
        <label class="msfield" title="Break countdown length">Break
          <input type="number" class="msf" id="sch_break" min="0" max="30" value="${breakMin(t)}"></label>
      </div>
      <label class="altcheck tiny" title="Within a level, rotate categories (Women's, Men's, Mixed) so each rests between its matches">
        <input type="checkbox" id="sch_alt" ${alternate ? "checked" : ""}> Alternate categories</label>
      <p class="tiny faint" style="margin:0">Games are scored 15/30/40, ${deuceDesc(t)}, in the <a href="umpire.html?t=${t.id}" target="_blank" style="color:var(--accent);font-weight:700">Umpire view</a> — first to ${games} games wins the match. A level plays out fully before the next starts (lowest level first). ${alternate
        ? `Within a level, categories take turns on the ${t.courts} court${t.courts > 1 ? "s" : ""} so teams rest between matches.`
        : `Within a level, each category plays all its matches, then the next category starts.`}</p>
    </div>`;
  }
  function scheduleSectionHtml(t) {
    const days = daysOf(t).filter(day => divisionsForDay(t, day).some(d => d.matches.some(m => m.a && m.b)));
    if (!days.length) return "";
    const today = todayISO();
    days.sort((a, b) => ((a === today ? 0 : 1) - (b === today ? 0 : 1)) || (a < b ? -1 : 1));
    const alternate = t.alternate !== false;
    let h = `<div class="card pad stack">
      <div class="eyebrow">Schedule · shared courts</div>
      <p class="tiny muted" style="margin:0">${alternate
        ? `One level at a time (lowest first). Within a level, categories take turns on the ${t.courts} court${t.courts > 1 ? "s" : ""} so teams rest. Use the arrows to set the category order inside a level.`
        : `One level at a time (lowest first). Within a level, each category plays all its matches in turn. Times run from call times and average match length.`}</p>`;
    days.forEach(day => {
      const blocks = buildDaySchedule(t, day);
      const isToday = day === today;
      const dayDivs = orderedDivsForDay(t, day);
      h += `<div class="schedday"><div class="row spread" style="align-items:center">
        <div class="schedday-h">${weekdayOf(day)}, ${fmtDate(day)}${isToday ? ` <span class="todaytag">Today</span>` : ""}</div>
        <div class="tiny faint">${blocks.length} round${blocks.length !== 1 ? "s" : ""}</div></div>`;
      if (alternate && dayDivs.length > 1) {
        h += `<div class="rotq"><div class="tiny muted" style="font-weight:700;margin-bottom:4px">Rotation order — category order within each level</div>`;
        dayDivs.forEach((d, i) => {
          // Arrows only move a category within its own level; levels themselves stay lowest→highest.
          const prevSame = i > 0 && dayDivs[i - 1].grade === d.grade;
          const nextSame = i < dayDivs.length - 1 && dayDivs[i + 1].grade === d.grade;
          if (!prevSame) h += `<div class="tiny faint" style="font-weight:800;letter-spacing:.04em;margin:${i ? 6 : 0}px 0 2px">Level ${d.grade}</div>`;
          h += `<div class="rotq-row">
            <span class="morder">
              <button class="iconbtn" data-rotmove="${day}:${d.id}:up" title="Earlier" ${prevSame ? "" : "disabled"}>↑</button>
              <button class="iconbtn" data-rotmove="${day}:${d.id}:down" title="Later" ${nextSame ? "" : "disabled"}>↓</button>
            </span>
            <span class="grow" style="font-weight:600;font-size:13px">${catLabel(d.category)} ${discLabel(d.discipline)}</span>
            ${d.callTime ? `<span class="tiny faint">call ${fmtClock(Date.parse(`${day}T${d.callTime}:00`))}</span>` : ""}
          </div>`;
        });
        h += `</div>`;
      }
      if (!blocks.length) h += `<p class="tiny faint" style="margin:4px 0 0">All matches finished.</p>`;
      blocks.forEach((b, i) => {
        h += `<div class="schedblock">
          <div class="blockhd"><span class="blocktime">${fmtClock(b.start)}</span>
            <span class="blockdiv">${divLabel(b.div)}</span>
            <span class="tiny faint">Round ${i + 1}</span></div>
          ${b.slots.map(s => scheduleRow(b.div, s.m, s.court)).join("")}</div>`;
      });
      h += `</div>`;
    });
    return h;
  }
  function scheduleRow(d, m, court) {
    const aName = teamName(d, m.a), bName = teamName(d, m.b);
    const sa = m.scoreA == null ? "" : m.scoreA, sb = m.scoreB == null ? "" : m.scoreB;
    const aw = m.done && m.scoreA > m.scoreB, bw = m.done && m.scoreB > m.scoreA;
    const inp = side => `<input class="msc" type="number" min="0" max="99" inputmode="numeric" data-score="${d.id}:${m.id}:${side}" value="${side === "A" ? sa : sb}">`;
    let ctrl;
    if (m.startedAt == null && m.warmupStart == null) ctrl = `<button class="btn sm" data-startwarm="${d.id}:${m.id}:${court}">Warm-up</button><button class="btn sm mstart" data-startmatch="${d.id}:${m.id}:${court}">Start</button>`;
    else if (m.startedAt == null) ctrl = `<span class="mlive">◷ warming up</span><button class="btn sm primary" data-startmatch="${d.id}:${m.id}:${court}">Start</button>`;
    else if (m.endedAt == null) ctrl = `<span class="mlive">● ${fmtClock(m.startedAt)}</span><button class="btn sm primary mfinish" data-finishmatch="${d.id}:${m.id}">Finish</button>`;
    else ctrl = `<span class="mdone-t">${fmtClock(m.startedAt)}–${fmtClock(m.endedAt)}</span>`;
    return `<div class="mrow ${m.done ? "done" : ""}">
      <span class="courttag">C${court}</span>
      <span class="mt ${aw ? "win" : ""}">${aName}</span>
      ${inp("A")}<span class="faint mono">–</span>${inp("B")}
      <span class="mt end ${bw ? "win" : ""}">${bName}</span>
      ${tbLabel(m)}
      <span class="schedctrl">${ctrl}</span>
    </div>`;
  }
  /* ---------- Playing now (live court board) ---------- */
  function courtsTabHtml(t) {
    const courts = Math.max(1, t.courts || 1);
    // every match, tagged with its division, split into live / finished
    const all = [];
    t.divisions.forEach(d => d.matches.forEach(m => { if (m.a && m.b) all.push({ d, m }); }));
    // active = on court now: warming up or playing. Stays until the umpire
    // finishes it (endedAt), even once the score is decided at 6.
    const activeOnes = all.filter(x => (x.m.startedAt != null || x.m.warmupStart != null) && x.m.endedAt == null);
    const byCourt = {};
    activeOnes.forEach(x => { if (x.m.court) (byCourt[x.m.court] = byCourt[x.m.court] || []).push(x); });
    const unplaced = activeOnes.filter(x => !x.m.court);
    // finished matches, newest first — a court keeps showing its last result (+ who's up next)
    // until the next match is started there, instead of snapping straight back to "open".
    const done = all.filter(x => x.m.endedAt != null)
      .sort((a, b) => (b.m.endedAt || 0) - (a.m.endedAt || 0));
    const lastOnCourt = {};
    done.forEach(x => { if (x.m.court && !lastOnCourt[x.m.court]) lastOnCourt[x.m.court] = x; });
    let h = `<div class="courts">`;
    for (let n = 1; n <= courts; n++) {
      const here = (byCourt[n] || [])[0] || unplaced.shift();
      if (here) h += courtBoardCard(t, n, here);
      else h += courtRestCard(t, n, lastOnCourt[n], nextForCourt(t, n));
    }
    h += `</div>`;
    h += `<div class="stack" style="gap:6px;margin-top:14px"><div class="eyebrow">Recent results</div>`;
    h += done.length ? done.slice(0, 20).map(x => resultRow(x.d, x.m, t)).join("")
      : `<p class="tiny faint" style="margin:0">No finished matches yet.</p>`;
    h += `</div>`;
    return h;
  }
  // the next not-yet-started match the shared-court schedule lands on court n
  function nextForCourt(t, n) {
    const days = [...new Set(t.divisions.map(dayOf))].sort();
    for (const day of days) {
      for (const b of buildDaySchedule(t, day)) {
        for (const s of b.slots) {
          if (s.court === n && s.m.a && s.m.b && s.m.startedAt == null && s.m.endedAt == null)
            return { d: b.div, m: s.m };
        }
      }
    }
    return null;
  }
  // a court with no live match: show its last result (+ who's up next), or the plain open state
  function courtRestCard(t, n, lastDone, up) {
    const upBlock = up ? `<div class="upnext"><span class="upnext-lbl">Up next</span>
        <span class="upnext-who">${teamName(up.d, up.m.a)} <span class="faint">vs</span> ${teamName(up.d, up.m.b)}</span></div>
      <button class="btn cta sm startnext" data-startmatch="${up.d.id}:${up.m.id}:${n}">Start next match ▶</button>` : "";
    if (lastDone) {
      const { d, m } = lastDone;
      const aWon = matchOutcome(m, t).aWon;
      const score = isSets(t) ? `${m.setsA || 0}–${m.setsB || 0}` : `${m.scoreA || 0}–${m.scoreB || 0}`;
      return `<div class="court rested divcard" style="--gbar:var(--t-${gradeKey(d)})">
        <div class="court-hd"><span class="cn">Court ${n}</span><span class="cavg">${divLabel(d)}</span></div>
        <div class="restbody">
          <div class="wonteam">🏆 ${teamName(d, aWon ? m.a : m.b)}</div>
          <div class="wonmeta">won the match · <span class="num">${score}</span></div>
          ${up ? upBlock : `<div class="tiny faint" style="margin-top:4px">No more matches for this court.</div>`}
        </div></div>`;
    }
    return `<div class="court free">
      <div class="court-hd"><span class="cn">Court ${n}</span><span class="cavg">open</span></div>
      ${up ? `<div class="restbody">${upBlock}</div>`
        : `<div class="freebody"><p class="muted" style="margin:0;font-weight:600">No match running</p>
          <p class="tiny faint" style="margin:0">Warm up or start a match from the Schedule to put it here.</p></div>`}</div>`;
  }
  function courtBoardCard(t, n, x) {
    if (!x) return `<div class="court free">
      <div class="court-hd"><span class="cn">Court ${n}</span><span class="cavg">open</span></div>
      <div class="freebody"><p class="muted" style="margin:0;font-weight:600">No match running</p>
        <p class="tiny faint" style="margin:0">Warm up or start a match from the Schedule to put it here.</p></div></div>`;
    const { d, m } = x;
    const teams = `<div class="team"><div class="teamtag">Team A</div><div class="pl"><span class="nm">${teamName(d, m.a)}</span></div></div>
      <div class="vs">VS</div>
      <div class="team b"><div class="teamtag">Team B</div><div class="pl"><span class="nm">${teamName(d, m.b)}</span></div></div>`;

    // Phase 1 — warming up (not started yet)
    if (m.startedAt == null && m.warmupStart != null) {
      const end = m.warmupStart + warmupMin(t) * 60000;
      return `<div class="court warming divcard" style="--gbar:var(--t-${gradeKey(d)})">
        <div class="court-hd"><span class="cn">Court ${n}</span><span class="cavg">${divLabel(d)}</span></div>
        ${teams}
        <div class="timerbox"><div class="timerlabel">Warm-up left</div>
          <div class="timerval" data-countdown="${end}" data-key="wu:${m.id}" data-done-text="▶ Time to start!">${fmtDur(end - Date.now())}</div></div>
        <div class="court-foot row" style="gap:8px;justify-content:center">
          <button class="btn ghost sm" data-cancelwarm="${d.id}:${m.id}">Cancel</button>
          <button class="btn cta" data-startmatch="${d.id}:${m.id}:${m.court || n}">Start match ▶</button></div>
      </div>`;
    }

    // Phase 2 (tennis) — games are scored point-by-point in the Umpire view; the
    // organizer sees the running game + set score read-only, plus finish controls.
    if (isTennis(t)) return tennisCourtCard(t, n, d, m);

    // Phase 2 — match live
    const tp = targetPts(t);
    const inTiebreak = m.scoreA === tp - 1 && m.scoreB === tp - 1 && !m.done;
    const gameStep = side => `<div class="livescore"><button class="sbtn" data-mscore="${d.id}:${m.id}:${side}:dec">–</button>` +
      `<span class="sval num" data-sval="${side}">${m["score" + side] == null ? 0 : m["score" + side]}</span>` +
      `<button class="sbtn" data-mscore="${d.id}:${m.id}:${side}:inc">+</button></div>`;
    const tbStep = side => `<div class="livescore tb"><button class="sbtn" data-mtb="${d.id}:${m.id}:${side}:dec">–</button>` +
      `<span class="sval num" data-sval="${side}">${m["tb" + side] || 0}</span>` +
      `<button class="sbtn" data-mtb="${d.id}:${m.id}:${side}:inc">+</button></div>`;
    const step = inTiebreak ? tbStep : gameStep;
    // switch ends every N points of the running score (tiebreak points while in a tiebreak)
    const pts = inTiebreak ? ((m.tbA || 0) + (m.tbB || 0)) : ((m.scoreA || 0) + (m.scoreB || 0));
    const switchNow = pts > 0 && pts % switchEvery(t) === 0;
    // break timer (optional, during the match)
    let breakHtml = "";
    if (m.breakStart != null) {
      const bend = m.breakStart + breakMin(t) * 60000;
      breakHtml = `<div class="timerbox break"><div class="timerlabel">Break left</div>
        <div class="timerval" data-countdown="${bend}" data-key="br:${m.id}:${m.breakStart}" data-done-text="▶ Back on!">${fmtDur(bend - Date.now())}</div>
        <button class="btn ghost sm" data-endbreak="${d.id}:${m.id}">End break</button></div>`;
    }
    const sets = isSets(t);
    const setHist = sets && (m.setScores || []).length ? `<div class="sethist">Sets: ${m.setScores.map(s => `${s[0]}–${s[1]}`).join(" · ")}</div>` : "";
    // decided but not yet finished — a modal over the card confirms the result
    let modalHtml = "";
    if (m.done) {
      const aWon = matchOutcome(m, t).aWon;
      const wname = teamName(d, aWon ? m.a : m.b);
      const scoreTxt = sets ? `Sets ${m.setsA || 0}–${m.setsB || 0}` : `${m.scoreA ?? 0}–${m.scoreB ?? 0}`;
      modalHtml = `<div class="wonmodal">
        <div class="wonpanel">
          <div class="wontitle">Team ${aWon ? "A" : "B"} won the match</div>
          <div class="wonsub">${wname} · ${scoreTxt}</div>
          <div class="wonbtns">
            <button class="btn cta" data-finishmatch="${d.id}:${m.id}">Finish match</button>
            <button class="btn ghost" data-undopoint="${d.id}:${m.id}">Undo point</button>
          </div>
        </div></div>`;
    } else if (finishPrompt === m.id) {
      const title = inTiebreak ? "The tiebreak isn’t finished yet"
        : sets ? "The match isn’t decided yet" : `No team has scored ${tp} points yet`;
      const sub = inTiebreak ? `Tiebreak ${m.tbA ?? 0}–${m.tbB ?? 0} · first to 7 wins` : `${m.scoreA ?? 0}–${m.scoreB ?? 0}`;
      modalHtml = `<div class="wonmodal">
        <div class="wonpanel">
          <div class="woneyebrow" style="color:var(--warn)">Hold on</div>
          <div class="wontitle">${title}</div>
          <div class="wonsub">${sub}</div>
          <div class="wonbtns">
            <button class="btn cta" data-continuematch="${m.id}">Continue match</button>
            <button class="btn ghost" data-removequeue="${d.id}:${m.id}">Remove from queue</button>
          </div>
          <p class="tiny faint" style="margin:0">Remove from queue takes this match off the court and back to the schedule, unplayed.</p>
        </div></div>`;
    }
    return `<div class="court divcard${inTiebreak ? " tiebreak" : ""}${m.done ? " won" : ""}" data-mcard="${m.id}" style="--gbar:var(--t-${gradeKey(d)})">
      ${modalHtml}
      <div class="court-hd"><span class="cn">Court ${n}</span><span class="cavg">${divLabel(d)}</span>
        <span class="matchclock" data-elapsed="${m.startedAt}" title="Time on court">${fmtDur(Date.now() - m.startedAt)}</span>
        ${sets ? `<span class="sets-badge" title="Sets won">Sets ${m.setsA || 0}–${m.setsB || 0}</span>` : ""}
        <span class="games-badge" title="${sets ? "Current set" : "Score"}">${m.scoreA == null ? 0 : m.scoreA}–${m.scoreB == null ? 0 : m.scoreB}${inTiebreak ? ` · TB ${m.tbA || 0}–${m.tbB || 0}` : ""}</span></div>
      ${setHist}
      <div class="tgrow"><div class="tgid"><div class="teamtag">Team A</div><div class="tgname">${teamName(d, m.a)}</div></div>${step("A")}</div>
      <div class="tgvs${switchNow ? " switch" : (inTiebreak ? " tb" : "")}">${switchNow ? "↔ Switch sides" : (inTiebreak ? "Tiebreak · first to 7" : "vs")}</div>
      <div class="tgrow"><div class="tgid"><div class="teamtag">Team B</div><div class="tgname">${teamName(d, m.b)}</div></div>${step("B")}</div>
      ${breakHtml}
      <div class="cfoot">
        <div class="cfrow">
          ${m.breakStart == null ? `<button class="btn ghost brk" data-startbreak="${d.id}:${m.id}">Break</button>` : ""}
          <button class="btn cta fin" data-tryfinish="${d.id}:${m.id}">Match finished ✓</button></div></div>
    </div>`;
  }
  function tennisCourtCard(t, n, d, m) {
    const cfg = tennisCfg(t);
    const sideDisp = side => {
      if (m.tInTb) return m["tb" + side] || 0;
      const a = m.tpA || 0, b = m.tpB || 0;
      if (a >= 3 && b >= 3 && a !== b) return side === (a > b ? "A" : "B") ? "Ad" : "40";
      return pointLabel(m[side === "A" ? "tpA" : "tpB"] || 0);
    };
    let stateTxt = "";
    const a = m.tpA || 0, b = m.tpB || 0;
    if (m.tInTb) stateTxt = "Tiebreak · first to 7";
    else if (a >= 3 && b >= 3) stateTxt = a === b ? (isSuddenDeath(m, cfg) ? "Sudden death" : "Deuce") : ("Advantage Team " + (a > b ? "A" : "B"));
    let modalHtml = "";
    if (m.done) {
      const aWon = (m.scoreA || 0) > (m.scoreB || 0);
      modalHtml = `<div class="wonmodal"><div class="wonpanel">
        <div class="wontitle">Team ${aWon ? "A" : "B"} won the match</div>
        <div class="wonsub">${esc(teamName(d, aWon ? m.a : m.b))} · ${m.scoreA || 0}–${m.scoreB || 0} games</div>
        <div class="wonbtns"><button class="btn cta" data-finishmatch="${d.id}:${m.id}">Finish match</button>
          <button class="btn ghost" data-undopoint="${d.id}:${m.id}">Undo point</button></div></div></div>`;
    } else if (finishPrompt === m.id) {
      modalHtml = `<div class="wonmodal"><div class="wonpanel">
        <div class="woneyebrow" style="color:var(--warn)">Hold on</div>
        <div class="wontitle">The set isn’t finished yet</div>
        <div class="wonsub">${m.scoreA || 0}–${m.scoreB || 0} games</div>
        <div class="wonbtns"><button class="btn cta" data-continuematch="${m.id}">Continue match</button>
          <button class="btn ghost" data-removequeue="${d.id}:${m.id}">Remove from queue</button></div></div></div>`;
    }
    let breakBox = "";
    if (m.breakStart != null) {
      const bend = m.breakStart + breakMin(t) * 60000;
      breakBox = `<div class="timerbox break"><div class="timerlabel">Break left</div>
        <div class="timerval" data-countdown="${bend}" data-key="br:${m.id}:${m.breakStart}" data-done-text="▶ Back on!">${fmtDur(bend - Date.now())}</div></div>`;
    }
    return `<div class="court divcard${m.done ? " won" : ""}" data-mcard="${m.id}" style="--gbar:var(--t-${gradeKey(d)})">
      ${modalHtml}
      <div class="court-hd"><span class="cn">Court ${n}</span><span class="cavg">${divLabel(d)}</span>
        <span class="games-badge" title="Games">${m.scoreA || 0}–${m.scoreB || 0}</span></div>
      <div class="tgrow"><div class="tgid"><div class="teamtag">Team A</div><div class="tgname">${teamName(d, m.a)}</div></div><div class="tgpt num">${sideDisp("A")}</div></div>
      <div class="tgvs">${stateTxt || "vs"}</div>
      <div class="tgrow"><div class="tgid"><div class="teamtag">Team B</div><div class="tgname">${teamName(d, m.b)}</div></div><div class="tgpt num">${sideDisp("B")}</div></div>
      <div class="score-cap">Set to ${tGamesOf(t)} games · ${tDeucesOf(t) === 0 ? "no-ad" : tDeucesOf(t) + " deuces then sudden death"}</div>
      ${breakBox}
      <div class="cfoot">
        <div class="cfrow">
          <span class="tocchip" title="Time on court"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg><span data-elapsed="${m.startedAt}">${fmtDur(Date.now() - m.startedAt)}</span></span>
          <a class="btn ghost umpbtn" href="umpire.html?t=${t.id}" target="_blank">Score in Umpire&nbsp;view&nbsp;↗</a></div>
        <div class="cfrow">
          ${m.breakStart == null
            ? `<button class="btn ghost brk" data-startbreak="${d.id}:${m.id}">Break</button>`
            : `<button class="btn ghost brk" data-endbreak="${d.id}:${m.id}">End break</button>`}
          <button class="btn cta fin" data-tryfinish="${d.id}:${m.id}">Match finished ✓</button></div></div>
    </div>`;
  }
  const wasTiebreak = m => m.tbA != null && (m.tbA || m.tbB);
  const tbLabel = m => wasTiebreak(m) ? `<span class="tbtag" title="Decided by a 7-point tiebreak">TB ${m.tbA}–${m.tbB}</span>` : "";
  function resultRow(d, m, tourn) {
    const sets = isSets(tourn);
    const o = matchOutcome(m, tourn);
    const aw = o.done && o.aWon, bw = o.done && !o.aWon;
    const mainA = sets ? (m.setsA || 0) : (m.scoreA == null ? "–" : m.scoreA);
    const mainB = sets ? (m.setsB || 0) : (m.scoreB == null ? "–" : m.scoreB);
    const detail = sets && (m.setScores || []).length
      ? `<span class="tbtag" title="Set scores">${m.setScores.map(s => `${s[0]}-${s[1]}`).join(" ")}</span>`
      : tbLabel(m);
    const time = m.endedAt ? fmtClock(m.endedAt) : "";
    return `<div class="mrow done">
      <span class="courttag">${d.grade}</span>
      <span class="mt ${aw ? "win" : ""}">${teamName(d, m.a)}</span>
      <span class="num"><b>${mainA}</b></span><span class="faint mono">–</span><span class="num"><b>${mainB}</b></span>
      <span class="mt end ${bw ? "win" : ""}">${teamName(d, m.b)}</span>
      ${detail}
      ${time ? `<span class="mdone-t">${time}</span>` : ""}
    </div>`;
  }
  /* ---------- Standings (all divisions) ---------- */
  function standingsTabHtml(t) {
    const rr = t.divisions.filter(d => d.discipline !== undefined);
    const withMatches = t.divisions.filter(d => d.matches.some(m => m.a && m.b));
    if (!withMatches.length) return `<p class="tiny faint" style="margin:0">No matches yet — standings appear once matches are generated and scored.</p>`;
    return withMatches.map(d => `<div class="card pad divcard" style="--gbar:var(--t-${gradeKey(d)})"><div class="divtitle" style="margin-bottom:2px">${divLabel(d)}</div>` +
      (t.type === "elimination" ? bracketStandingNote(d) : standingsHtml(d, t)) + `</div>`).join("");
  }
  function bracketStandingNote(d) {
    const rounds = [...new Set(d.matches.map(m => m.round))];
    const total = rounds.length;
    const finalM = d.matches.find(m => m.round === total);
    const champ = finalM && winnerOf(finalM);
    return champ ? `<p class="tiny" style="margin:6px 0 0;color:var(--good);font-weight:700">🏆 ${teamName(d, champ)} — champion</p>`
      : `<p class="tiny faint" style="margin:6px 0 0">Bracket in progress — see Setup for the draw.</p>`;
  }
  function divisionBuilderHtml(t) {
    const d = [...draft.values()], n = pf.size * pg.size;
    // Chips for divisions that already exist on the tournament, ordered level → category.
    const addedChips = () => ctDivsOrdered(t).map(x => `<span class="dchip" title="${divLabelBase(x)}"><span class="gdot" style="background:var(--t-${gradeKey(x)})"></span>${divAbbr(x)} · ${x.grade}${batchNo(x) > 1 ? ` · B${batchNo(x)}` : ""}</span>`).join("");
    if (adIsCollapsed(t.id)) {
      return `<div class="card pad stack">
        <div class="eyebrow">Add divisions</div>
        <div class="preview">${t.divisions.length ? addedChips() : ""}<button class="btn ghost sm ctcollapse addmore" id="pbtoggle" aria-expanded="false">+ Add more to list</button></div>
      </div>`;
    }
    return `<div class="card pad stack">
      <div class="eyebrow">Add divisions</div>
      <div><div class="plbl">Formats</div><div class="chips fgrid">${FORMATS.map(f => `<button class="fchip ${pf.has(f.k) ? "on" : ""}" data-pf="${f.k}"><span class="fbox"></span>${f.label}</button>`).join("")}</div></div>
      <div><div class="plbl">Grades</div><div class="chips">${GRADES.slice().reverse().map(g => `<span class="tchip pick ${pg.has(g) ? "sel" : ""}" data-tier="${g[0].toLowerCase()}" data-pg="${g}">${g}</span>`).join("")}</div></div>
      <div class="row wrap" style="gap:8px">
        <button class="btn sm primary" id="pbatch" ${n ? "" : "disabled"}>+ Add ${n ? n + " " : ""}to list</button>
        ${d.length ? `<button class="btn sm ghost" id="pclear">Clear list</button>` : ""}
      </div>
      ${d.length ? `<div><div class="plbl">To create · ${d.length}</div>
        <div class="preview">${d.map(x => `<span class="dchip">${catLabel(x.category)} ${discLabel(x.discipline)} · ${x.grade}<button class="x" data-pdel="${x.key}" aria-label="Remove">×</button></span>`).join("")}</div>
        <button class="btn cta sm" id="pcreate" style="margin-top:10px">Create ${d.length} division${d.length > 1 ? "s" : ""}</button></div>`
        : `<p class="tiny faint" style="margin:0">Pick formats and grades, add them to the list, then create them all. Adding one that already exists offers a second batch for another day.</p>`}
      ${t.divisions.length ? `<div><div class="plbl">Added · ${t.divisions.length}</div>
        <div class="preview">${addedChips()}</div></div>` : ""}
      <div class="ctfoot"><button class="btn ghost sm ctcollapse" id="pbtoggle" aria-expanded="true">Collapse ▴</button></div>
    </div>`;
  }
  const gradeKey = d => ((d.grade && d.grade[0]) || "d").toLowerCase();
  function divisionHtml(t, d) {
    const day = dayOf(d);
    const callTxt = d.callTime ? ` · call ${fmtClock(Date.parse(`${day}T${d.callTime}:00`))}` : "";
    let h = `<div class="card pad divcard" data-div="${d.id}" style="--gbar:var(--t-${gradeKey(d)})">
      <div class="row spread" style="align-items:flex-start;gap:8px">
        <div style="min-width:0"><div class="divtitle">${divLabelBase(d)}${batchTag(d)}</div>
          <div class="tiny muted">${d.teams.length} ${teamSize(d) === 1 ? "player" : "team"}${d.teams.length !== 1 ? "s" : ""} · ${weekdayOf(day)}${callTxt}</div></div>
        <button class="qbtn qx" data-deldiv="${d.id}" title="Remove division" style="flex:none">×</button>
      </div>`;
    if (d.teams.length) h += `<div class="stack" style="gap:6px;margin-top:10px">` + d.teams.map((tm, i) => teamRow(d, tm, i, t)).join("") + `</div>`;
    h += waitingHtml(d);
    h += teamBuilderHtml(d);
    h += matchesSectionHtml(t, d);
    return h + `</div>`;
  }

  /* ---------- matches, bracket, standings ---------- */
  function teamName(d, teamId) {
    const tm = d.teams.find(x => x.id === teamId);
    if (!tm) return "—";
    return tm.players.map(pid => { const p = byId(pid); return p ? esc(p.name) : "?"; }).join(" / ");
  }
  const matchPlayed = m => m.endedAt != null || m.done;
  // matches this team has finished, in its division
  function teamPlayed(d, teamId) {
    return d.matches.filter(m => (m.a === teamId || m.b === teamId) && matchPlayed(m)).length;
  }
  function genRoundRobin(teams) {
    const ms = [];
    for (let i = 0; i < teams.length; i++)
      for (let j = i + 1; j < teams.length; j++)
        ms.push({ id: uid("m"), round: 1, slot: ms.length, ord: ms.length, a: teams[i].id, b: teams[j].id, scoreA: null, scoreB: null, done: false, winner: null });
    return balancedOrder(ms); // start spaced out, not in raw A-vs-B order
  }
  const ordKey = (m, i) => (m.ord != null ? m.ord : (m.slot != null ? m.slot : i));
  // Reorder matches so each team rests between its games as much as possible.
  // Greedy: next match is the one whose more-recently-played team rested longest;
  // random tiebreak keeps the draw fresh. Reassigns ord to the new positions.
  function balancedOrder(matches) {
    const remaining = matches.slice(), out = [], lastPos = {};
    while (remaining.length) {
      let best = [], bestScore = -1;
      remaining.forEach(m => {
        const la = lastPos[m.a] == null ? -999 : lastPos[m.a];
        const lb = lastPos[m.b] == null ? -999 : lastPos[m.b];
        const score = Math.min(out.length - la, out.length - lb); // bigger = both rested longer
        if (score > bestScore) { bestScore = score; best = [m]; }
        else if (score === bestScore) best.push(m);
      });
      const pick = best[Math.floor(Math.random() * best.length)];
      out.push(pick);
      if (pick.a) lastPos[pick.a] = out.length - 1;
      if (pick.b) lastPos[pick.b] = out.length - 1;
      remaining.splice(remaining.indexOf(pick), 1);
    }
    out.forEach((m, i) => { m.ord = i; });
    return out;
  }
  function seedOrder(size) {
    let seeds = [1, 2];
    while (seeds.length < size) {
      const sum = seeds.length * 2 + 1, next = [];
      seeds.forEach(s => { next.push(s); next.push(sum - s); });
      seeds = next;
    }
    return seeds;
  }
  function genElimination(teams) {
    const ids = teams.map(t => t.id), n = ids.length;
    if (n < 2) return [];
    let size = 1; while (size < n) size *= 2;
    const order = seedOrder(size).map(pos => pos <= n ? ids[pos - 1] : null);
    const matches = [];
    let slot = 0;
    for (let i = 0; i < size; i += 2)
      matches.push({ id: uid("m"), round: 1, slot: slot++, a: order[i], b: order[i + 1], scoreA: null, scoreB: null, done: false, winner: null });
    let count = size / 2, r = 2;
    while (count > 1) {
      for (let s = 0; s < count / 2; s++)
        matches.push({ id: uid("m"), round: r, slot: s, a: null, b: null, scoreA: null, scoreB: null, done: false, winner: null });
      count /= 2; r++;
    }
    return matches;
  }
  function winnerOf(m) {
    if (!m) return null;
    if (m.a && !m.b) return m.a;
    if (m.b && !m.a) return m.b;
    if (m.done && m.scoreA != null && m.scoreB != null && m.scoreA !== m.scoreB) return m.scoreA > m.scoreB ? m.a : m.b;
    return null;
  }
  function advanceBracket(d) {
    const at = {}; let maxRound = 1;
    d.matches.forEach(m => { at[m.round + "-" + m.slot] = m; if (m.round > maxRound) maxRound = m.round; });
    for (let r = 2; r <= maxRound; r++) {
      d.matches.filter(m => m.round === r).forEach(m => {
        m.a = winnerOf(at[(r - 1) + "-" + (m.slot * 2)]);
        m.b = winnerOf(at[(r - 1) + "-" + (m.slot * 2 + 1)]);
      });
    }
  }
  // Round-robin tiebreakers, in tennis order:
  //   1) wins  2) head-to-head among the tied  3) games (sets) quotient
  //   4) once a tie is reduced to two, back to head-to-head.
  // The resolver is recursive so a group broken apart by quotient is re-judged
  // on head-to-head, exactly as the two-player rule requires.
  function standings(d, t) {
    const table = {};
    d.teams.forEach(tm => table[tm.id] = { team: tm, w: 0, l: 0, gf: 0, ga: 0, played: 0 });
    d.matches.forEach(m => {
      if (!m.done || !table[m.a] || !table[m.b]) return;
      const o = matchOutcome(m, t);
      const A = table[m.a], B = table[m.b];
      A.gf += o.gfA; A.ga += o.gfB; B.gf += o.gfB; B.ga += o.gfA;
      A.played++; B.played++;
      if (o.aWon) { A.w++; B.l++; } else { B.w++; A.l++; }
    });
    Object.values(table).forEach(r => { r.q = r.ga > 0 ? r.gf / r.ga : (r.gf > 0 ? Infinity : 0); });
    const beat = (a, b) => { const m = d.matches.find(x => x.done && ((x.a === a && x.b === b) || (x.a === b && x.b === a))); if (!m) return false; return (matchOutcome(m, t).aWon ? m.a : m.b) === a; };
    const groupBy = (arr, fn) => { const m = new Map(); arr.forEach(x => { const k = fn(x); if (!m.has(k)) m.set(k, []); m.get(k).push(x); }); return m; };
    const qnum = k => (k === "inf" ? Infinity : parseFloat(k));
    function breakTie(ids) {
      if (ids.length <= 1) return ids.slice();
      if (ids.length === 2) {
        const [a, b] = ids;
        if (beat(a, b)) return [a, b];
        if (beat(b, a)) return [b, a];
        return table[a].q >= table[b].q ? [a, b] : [b, a];
      }
      // head-to-head mini-record within the tied group
      const miniW = new Map(ids.map(id => [id, 0]));
      for (const a of ids) for (const b of ids) if (a !== b && beat(a, b)) miniW.set(a, miniW.get(a) + 1);
      const miniTiers = groupBy(ids, id => miniW.get(id));
      if (miniTiers.size > 1) {
        let out = [];
        [...miniTiers.keys()].sort((a, b) => b - a).forEach(v => out = out.concat(breakTie(miniTiers.get(v))));
        return out;
      }
      // circular tie → separate by quotient, then re-judge each subgroup on head-to-head
      const qTiers = groupBy(ids, id => table[id].q === Infinity ? "inf" : table[id].q.toFixed(4));
      if (qTiers.size > 1) {
        let out = [];
        [...qTiers.keys()].sort((x, y) => qnum(y) - qnum(x)).forEach(k => { const sub = qTiers.get(k); out = out.concat(sub.length > 1 ? breakTie(sub) : sub); });
        return out;
      }
      return ids.slice().sort((a, b) => table[b].gf - table[a].gf);
    }
    // rank by wins first, then break each win-tier with the recursive resolver
    const winTiers = groupBy(d.teams.map(t => t.id), id => table[id].w);
    let ordered = [];
    [...winTiers.keys()].sort((a, b) => b - a).forEach(v => ordered = ordered.concat(breakTie(winTiers.get(v))));
    return ordered.map(id => table[id]);
  }
  function roundLabel(r, total) {
    if (r === total) return "Final";
    if (r === total - 1) return "Semifinals";
    if (r === total - 2) return "Quarterfinals";
    return "Round " + r;
  }
  function matchRow(d, m, t, pred, ord) {
    const scorable = m.a && m.b;
    const aName = m.a ? teamName(d, m.a) : (m.b ? "(bye)" : "TBD");
    const bName = m.b ? teamName(d, m.b) : (m.a ? "(bye)" : "TBD");
    const sa = m.scoreA == null ? "" : m.scoreA, sb = m.scoreB == null ? "" : m.scoreB;
    const aw = m.done && m.scoreA > m.scoreB, bw = m.done && m.scoreB > m.scoreA;
    const inp = side => `<input class="msc" type="number" min="0" max="99" inputmode="numeric" data-score="${d.id}:${m.id}:${side}" value="${side === "A" ? sa : sb}">`;
    const orderCtrl = ord ? `<span class="morder">
      <button class="iconbtn oup" data-movematch="${d.id}:${m.id}:up" title="Play earlier" ${ord.pos === 0 ? "disabled" : ""}>↑</button>
      <span class="onum num">${ord.pos + 1}</span>
      <button class="iconbtn odn" data-movematch="${d.id}:${m.id}:down" title="Play later" ${ord.pos === ord.count - 1 ? "disabled" : ""}>↓</button>
    </span>` : "";
    const teamLine = (name, won, scoreCell, tag) => `<div class="mteam${won ? " win" : ""}">
      <span class="mt">${name}</span>${tag || ""}${scoreCell}</div>`;
    const dash = `<span class="faint mono mdash">–</span>`;
    return `<div class="mrow ${m.done ? "done" : ""}">
      ${orderCtrl}
      <div class="mteams">
        ${teamLine(aName, aw, scorable ? inp("A") : dash)}
        ${teamLine(bName, bw, scorable ? inp("B") : dash, tbLabel(m))}
      </div>
    </div>${scorable ? schedLine(d, m, t, pred) : ""}`;
  }
  function schedLine(d, m, t, pred) {
    const courts = Math.max(1, t.courts || 1);
    const courtSel = `<select class="mctrl mcourt" data-court="${d.id}:${m.id}"><option value="">Court —</option>` +
      Array.from({ length: courts }, (_, i) => `<option value="${i + 1}" ${m.court === i + 1 ? "selected" : ""}>Court ${i + 1}</option>`).join("") + `</select>`;
    const timeInp = `<input type="time" class="mctrl mtime" data-slottime="${d.id}:${m.id}" value="${m.slotTime || ""}">`;
    let state;
    if (m.startedAt == null) {
      const p = pred && pred.get(m.id);
      const eta = p ? `<span class="meta-eta">~${fmtClock(p.startMs)}${m.court ? "" : ` · Court ${p.court}`}</span>` : "";
      state = `<button class="btn sm mstart" data-startmatch="${d.id}:${m.id}">Start</button>${eta}`;
    } else if (m.endedAt == null) {
      state = `<span class="mlive">● started ${fmtClock(m.startedAt)}</span>` +
        `<button class="btn sm primary mfinish" data-finishmatch="${d.id}:${m.id}">Finish</button>`;
    } else {
      state = `<span class="mdone-t">${fmtClock(m.startedAt)}–${fmtClock(m.endedAt)} · ${matchDurMin(m)}m</span>` +
        `<button class="iconbtn mreset" data-resettime="${d.id}:${m.id}" title="Clear times">↺</button>`;
    }
    return `<div class="msched">${courtSel}${timeInp}${state}</div>`;
  }
  function standingsHtml(d, t) {
    // Nothing to rank until a score exists — a table of all-zeros rows is just noise.
    const scored = d.matches.some(m => m.scoreA != null || m.scoreB != null || m.done);
    if (!scored) return `<p class="tiny faint" style="margin-top:14px">Standings appear once a match is scored.</p>`;
    const rows = standings(d, t);
    let h = `<div class="eyebrow" style="margin-top:14px;margin-bottom:6px">Standings
      <span class="infobtn" title="Wins, then head-to-head among tied teams, then quotient (games won ÷ games lost); once a tie is down to two it's head-to-head again" style="cursor:default">i</span></div>
      <div class="tablewrap"><table class="today"><thead><tr><th>#</th><th>Team</th><th class="r">W–L</th><th class="r">Games</th><th class="r">Quotient</th></tr></thead><tbody>`;
    h += rows.map((r, i) => `<tr><td class="num">${i + 1}</td><td>${teamName(d, r.team.id)}</td>` +
      `<td class="r num">${r.w}–${r.l}</td><td class="r num">${r.gf}–${r.ga}</td>` +
      `<td class="r num">${r.q === Infinity ? "∞" : r.q.toFixed(2)}</td></tr>`).join("");
    h += `</tbody></table></div>`;
    return h;
  }
  function bracketHtml(t, d) {
    const rounds = [...new Set(d.matches.map(m => m.round))].sort((a, b) => a - b);
    const total = rounds.length;
    const pred = predictSchedule(t, d);
    let h = `<div class="eyebrow" style="margin-top:14px;margin-bottom:6px">Bracket</div>`;
    h += nextUpLine(d, pred);
    rounds.forEach(r => {
      h += `<div class="tiny muted" style="margin:8px 0 4px;font-weight:700">${roundLabel(r, total)}</div><div class="stack" style="gap:6px">`;
      h += d.matches.filter(m => m.round === r).sort((a, b) => a.slot - b.slot).map(m => matchRow(d, m, t, pred)).join("");
      h += `</div>`;
    });
    const finalM = d.matches.find(m => m.round === total);
    const champ = finalM && winnerOf(finalM);
    if (champ) h += `<div class="banner" style="margin-top:10px"><span aria-hidden="true">🏆</span><div class="grow"><b>${teamName(d, champ)}</b> — division champion.</div></div>`;
    h += `<button class="btn ghost sm" data-regen="${d.id}" style="margin-top:8px">Regenerate bracket</button>`;
    return h;
  }
  function matchesSectionHtml(t, d) {
    if (d.teams.length < 2) return `<p class="tiny faint" style="margin-top:10px">Add at least 2 ${teamSize(d) === 1 ? "players" : "teams"} to generate ${t.type === "elimination" ? "a bracket" : "matches"}.</p>`;
    if (!d.matches.length) {
      const label = t.type === "elimination" ? "Generate bracket" : `Generate matches (${d.teams.length * (d.teams.length - 1) / 2})`;
      return `<button class="btn primary sm" data-genmatches="${d.id}" style="margin-top:12px">${label}</button>`;
    }
    if (t.type === "elimination") return bracketHtml(t, d);
    const pred = predictSchedule(t, d);
    const ordered = [...d.matches].sort((a, b) => ordKey(a) - ordKey(b));
    let h = "";
    if (ordered.length > 1) {
      // Ordering only means something with more than one match — shuffle, reorder arrows and the
      // "next up" summary are all noise for a single-match (two-team) division.
      h += `<div class="row spread wrap" style="align-items:center;gap:8px;margin-top:14px;margin-bottom:6px">
        <div class="eyebrow" style="margin:0">Match order</div>
        <button class="btn sm" data-shuffle="${d.id}">⤨ Shuffle (balanced rest)</button></div>`;
      h += `<p class="tiny muted" style="margin:0 0 8px">Order decides who plays first. Shuffle spaces each team's games out so no one plays back-to-back; or set it by hand with the ↑ ↓ arrows.</p>`;
      h += nextUpLine(d, pred);
      h += `<div class="stack" style="gap:6px">`;
      h += ordered.map((m, i) => matchRow(d, m, t, pred, { pos: i, count: ordered.length })).join("");
      h += `</div><button class="btn ghost sm" data-regen="${d.id}" style="margin-top:8px">Regenerate</button>`;
    } else {
      h += `<div class="eyebrow" style="margin-top:14px;margin-bottom:6px">Match</div>`;
      h += `<div class="stack" style="gap:6px">${ordered.map(m => matchRow(d, m, t, pred)).join("")}</div>`;
    }
    h += standingsHtml(d, t);
    return h;
  }
  function teamRow(d, tm, i, t) {
    const names = tm.players.map(pid => {
      const p = byId(pid);
      if (!p) return "?";
      // Only tag a player's grade when it differs from the division's — otherwise it just repeats the division grade.
      const g = gradeOf(pid);
      const badge = g && g !== d.grade ? ` <span class="gradetag">${g}</span>` : "";
      const guest = p.guest ? ` <button class="guesttag" data-promote="${pid}" title="Guest for this tournament. Tap to add to the club roster">Guest</button>` : "";
      return `${esc(p.name)}${badge}${guest}`;
    }).join(` <span class="faint">/</span> `);
    const tc = teamPlayed(d, tm.id);
    return `<div class="trow"><span class="tnum num">${i + 1}</span><span class="grow">${names}</span>
      ${tc ? `<span class="tcount" title="Matches this ${teamSize(d) === 1 ? "player" : "team"} has played">${tc} played</span>` : ""}
      <button class="qbtn qx" data-delteam="${d.id}:${tm.id}" title="Remove ${teamSize(d) === 1 ? "player" : "team"}">×</button></div>`;
  }
  function teamBuilderHtml(d) {
    if (!build || build.divisionId !== d.id) {
      return `<button class="btn sm" data-buildteam="${d.id}" style="margin-top:10px">+ Add ${teamSize(d) === 1 ? "player" : "team"}</button>`;
    }
    const slots = build.slots.map((pid, idx) => {
      if (pid) {
        const p = byId(pid);
        return `<span class="pslot filled" style="flex:0 1 auto"><span class="pslotname">${esc(p.name)} <span class="gradetag">${gradeOf(pid)}</span></span>` +
          `<button class="pslotx" data-unbuild="${idx}">×</button></span>`;
      }
      return `<span class="pslot empty" style="flex:0 0 auto;min-width:0;padding:4px 12px;justify-content:center">slot ${idx + 1}</span>`;
    }).join("");
    const full = build.slots.every(Boolean);
    const d2 = d;
    const singles = teamSize(d2) === 1;
    return `<div class="card pad" style="margin-top:10px;background:var(--surface-2)">
      <div class="eyebrow" style="margin-bottom:6px">${singles ? "Add players" : "New team — 2 players"}</div>
      ${singles ? "" : `<div class="row wrap" style="gap:8px;margin-bottom:8px">${slots}</div>`}
      <div class="tb-field">
        <div class="tb-searchrow">
          <input type="text" id="tb_search" value="${esc(build.q || "")}" placeholder="Search roster — ${catLabel(d.category)} ${d.grade} highlighted" autocomplete="off">
          <button class="btn sm" data-newplayer="1" title="Add a player who isn't on the roster yet">+ New player</button>
        </div>
        <div id="tb_results" class="stack rosterbox" style="gap:5px"></div>
      </div>
      <div class="row" style="gap:8px;justify-content:flex-end;margin-top:8px">
        ${singles
          ? `<button class="btn primary sm" data-cancelbuild="1">Done</button>`
          : `<button class="btn ghost sm" data-cancelbuild="1">Cancel</button>
             <button class="btn primary sm" data-addteam="${d.id}" ${full ? "" : "disabled"}>Add team</button>`}
      </div>
    </div>`;
  }
  function updateBuildResults() {
    const box = ctx.mount.querySelector("#tb_search");
    const results = ctx.mount.querySelector("#tb_results");
    if (!box || !results || !build) return;
    if (build.hideResults) { results.innerHTML = ""; return; } // dropdown closed by an outside click
    const d = findDiv(build.divisionId);
    if (!d) return;
    const raw = box.value.trim(), q = raw.toLowerCase();
    const used = new Set([...d.teams.flatMap(tm => tm.players), ...build.slots.filter(Boolean)]);
    let list = [...players(), ...((findT(openId) || {}).guests || [])].filter(p => !used.has(p.id));
    if (q) list = list.filter(p => p.name.toLowerCase().includes(q) || (p.reclub || "").toLowerCase().includes(q));
    const want = d.category === "mixed" ? null : (d.category === "womens" ? "f" : "m");
    // Gender: a women's division never lists men and a men's division never lists women
    // (players with no gender set still appear so they can be found); mixed lists everyone.
    list = list.filter(p => !want || !p.gender || p.gender === want);
    // Level order: the division's own grade first, then each lower grade in turn (B1 → B2 → C1 …),
    // then any higher grades after; a stronger rating breaks ties inside a grade.
    const divIdx = GRADES.indexOf(d.grade);
    const levelRank = p => { const gi = GRADES.indexOf(tierOf(p.rating).cls); if (gi < 0) return 999; const diff = gi - divIdx; return diff >= 0 ? diff : 100 - diff; };
    const hl = p => tierOf(p.rating).cls === d.grade;
    list.sort((a, b) => (levelRank(a) - levelRank(b)) || (b.rating - a.rating));
    list = list.slice(0, 40);
    results.innerHTML = list.length ? list.map(p => {
      const g = p.gender ? `<span class="gchip ${p.gender}">${p.gender === "f" ? "W" : "M"}</span>` : "";
      const rc = p.reclub ? ` <span class="reclub">${esc(p.reclub)}</span>` : "";
      return `<div class="sres ${hl(p) ? "hl" : ""}"><span class="nm">${esc(p.name)}${rc}</span>${ctx.tierChip(p.rating)}${g}` +
        `<button class="btn sm primary addbtn" data-pick="${p.id}" aria-label="Add ${esc(p.name)}">+</button></div>`;
    }).join("") : (q
      ? `<div class="nomatch"><span class="tiny faint">No one matches “${esc(raw)}”.</span><button class="btn sm primary" data-newplayer="1">+ Add as a new player</button></div>`
      : `<p class="tiny faint" style="margin:2px 0">No eligible ${want === "f" ? "women" : want === "m" ? "men" : "players"} in the roster yet.</p>`);
  }

  /* ---------- actions ---------- */
  function createTournament() {
    const d = newDraft || freshDraft();
    const name = (d.name || "").trim();
    if (!name) { const n = ctx.mount.querySelector("#tf_name"); if (n) n.focus(); return; }
    const start = d.start || new Date().toISOString().slice(0, 10);
    const t = {
      id: uid("t"), name,
      type: d.type || "roundrobin",
      courts: parseInt(d.courts, 10) || 2,
      startDate: start,
      endDate: d.end || start,
      format: "tennis", divisions: [], createdAt: Date.now(),
    };
    tournaments().push(t); ctx.save();
    newOpen = false; newDraft = null; openId = t.id; render();
  }
  function addBatch() {
    if (!pf.size || !pg.size) return;
    FORMATS.filter(f => pf.has(f.k)).forEach(f => pg.forEach(g => {
      const key = f.cat + "|" + f.disc + "|" + g;
      draft.set(key, { category: f.cat, discipline: f.disc, grade: g, key });
    }));
    render();
  }
  const sameDiv = (a, b) => a.category === b.category && a.discipline === b.discipline && a.grade === b.grade;
  function createDivisions() {
    const t = findT(openId); if (!t) return;
    const drafts = [...draft.values()];
    const dupes = drafts.filter(d => t.divisions.some(x => sameDiv(x, d)));
    drafts.filter(d => !dupes.includes(d)).forEach(d =>
      t.divisions.push({ id: uid("d"), category: d.category, discipline: d.discipline, grade: d.grade, teams: [], matches: [] }));
    draft.clear(); pf.clear(); pg.clear();
    ctx.save();
    // any that already exist get a confirm before becoming a second (third…) batch
    if (dupes.length) { batchPrompt = dupes.map(d => ({ category: d.category, discipline: d.discipline, grade: d.grade })); }
    render();
  }
  function confirmBatch() {
    const t = findT(openId); if (!t || !batchPrompt) return;
    batchPrompt.forEach(d => {
      const n = t.divisions.filter(x => sameDiv(x, d)).length + 1;
      t.divisions.push({ id: uid("d"), category: d.category, discipline: d.discipline, grade: d.grade, batch: n, teams: [], matches: [] });
    });
    batchPrompt = null; ctx.save(); render();
  }
  function cancelBatch() { batchPrompt = null; render(); }
  function pickPlayer(pid) {
    if (!build) return;
    const i = build.slots.indexOf(null);
    if (i < 0) return;
    const d = findDiv(build.divisionId), p = byId(pid);
    if (d && p) {
      const reasons = [];
      const g = tierOf(p.rating).cls;
      if (g !== d.grade) reasons.push(`graded ${g}, not ${d.grade}`);
      const want = d.category === "mixed" ? null : (d.category === "womens" ? "f" : "m");
      if (want && p.gender && p.gender !== want) reasons.push(`listed ${p.gender === "f" ? "Women" : "Men"}, not ${catLabel(d.category)}`);
      if (reasons.length && !confirm(`${p.name} is ${reasons.join(" and ")}. Add to ${divLabelBase(d)} anyway?`)) return;
    }
    // Singles: every pick is its own one-player team — add it right away and keep the builder
    // open (and focused) so you can add several in a row.
    if (d && teamSize(d) === 1) {
      d.teams.push({ id: uid("tm"), players: [pid] });
      build.justOpened = true;
      ctx.save(); render();
      return;
    }
    build.slots[i] = pid;
    render();
  }
  function addTeam(divId) {
    const d = findDiv(divId); if (!d || !build) return;
    if (build.slots.some(x => !x)) return;
    d.teams.push({ id: uid("tm"), players: build.slots.slice() });
    build = null; ctx.save(); render();
  }
  function genMatches(divId) {
    const t = findT(openId), d = findDiv(divId); if (!t || !d) return;
    d.matches = t.type === "elimination" ? genElimination(d.teams) : genRoundRobin(d.teams);
    if (t.type === "elimination") advanceBracket(d);
    ctx.save(); render();
  }
  function regen(divId) {
    if (!confirm("Regenerate matches? Any entered scores will be cleared.")) return;
    genMatches(divId);
  }
  function setScore(divId, matchId, side, val) {
    const t = findT(openId), d = findDiv(divId); if (!d) return;
    const m = d.matches.find(x => x.id === matchId); if (!m) return;
    const tp = targetPts(t);
    m["score" + side] = val === "" ? null : Math.max(0, Math.min(99, parseInt(val, 10) || 0));
    // manual single-score entry applies to race mode; sets are scored live on the court
    m.done = !isSets(t) && m.scoreA != null && m.scoreB != null && (m.scoreA >= tp || m.scoreB >= tp) && m.scoreA !== m.scoreB;
    if (t && t.type === "elimination") { m.winner = m.done ? (m.scoreA > m.scoreB ? m.a : m.b) : null; advanceBracket(d); }
    ctx.save(); render();
  }
  function setTarget(n) { const t = findT(openId); if (!t) return; t.target = Math.max(2, Math.min(21, parseInt(n, 10) || 6)); ctx.save(); render(); }
  // Every match is now the games format (15/30/40, deuce, win by 2, first to N games). Migrate
  // any older tournament to it on open, and drop the sudden-death setting so deuce is standard.
  function ensureTennis(t) {
    if (!t) return;
    if (t.format !== "tennis") { t.format = "tennis"; ctx.save(); }
  }
  function setDeuceMode(val) {
    const t = findT(openId); if (!t) return;
    if (val === "adv") delete t.tDeuces; // win by 2 (unlimited advantage)
    else t.tDeuces = Math.max(0, parseInt(val, 10) || 0); // 0 = no-ad; N = N deuces then sudden death
    ctx.save(); render();
  }
  function setFormat(fmt) { const t = findT(openId); if (!t) return; t.format = (fmt === "sets" || fmt === "tennis") ? fmt : "race"; ctx.save(); render(); }
  function setSets(n) { const t = findT(openId); if (!t) return; t.sets = Math.max(1, Math.min(7, parseInt(n, 10) || 3)); ctx.save(); render(); }
  function setTGames(n) { const t = findT(openId); if (!t) return; t.tGames = Math.max(1, Math.min(12, parseInt(n, 10) || 6)); ctx.save(); render(); }
  function setTDeuces(n) { const t = findT(openId); if (!t) return; const v = parseInt(n, 10); t.tDeuces = isNaN(v) ? 3 : Math.max(0, Math.min(10, v)); ctx.save(); render(); }
  function setDivDay(divId, val) {
    const d = findDiv(divId); if (!d) return;
    d.day = val || null; ctx.save(); render();
  }
  function setStartDate(val) {
    const t = findT(openId); if (!t || !val) return;
    t.startDate = val;
    if (!t.endDate || t.endDate < val) t.endDate = val;
    if (t.divisions.length) dateChangePrompt = val; // offer to move every division to the new date
    ctx.save(); render();
  }
  function setEndDate(val) {
    const t = findT(openId); if (!t || !val) return;
    t.endDate = val;
    if (!t.startDate || t.startDate > val) t.startDate = val;
    ctx.save(); render();
  }
  function applyDateToAll() {
    const t = findT(openId);
    if (t && dateChangePrompt) t.divisions.forEach(d => { d.day = dateChangePrompt; });
    dateChangePrompt = null; ctx.save(); render();
  }
  function cancelDatePrompt() { dateChangePrompt = null; render(); }
  function findMatch(divId, matchId) { const d = findDiv(divId); return d && d.matches.find(x => x.id === matchId); }
  function setCourt(divId, matchId, val) {
    const m = findMatch(divId, matchId); if (!m) return;
    m.court = val === "" ? null : parseInt(val, 10); ctx.save(); render();
  }
  function setSlotTime(divId, matchId, val) {
    const m = findMatch(divId, matchId); if (!m) return;
    m.slotTime = val || null; ctx.save(); render();
  }
  function startStamp(divId, matchId, court) {
    const m = findMatch(divId, matchId); if (!m) return;
    m.startedAt = Date.now(); m.endedAt = null; m.warmupStart = null; m.breakStart = null;
    // a match begins at love — clear any stale within-game tennis point state
    m.tpA = 0; m.tpB = 0; m.tDeuces = 0; m.tInTb = false; m.tbA = 0; m.tbB = 0;
    if (!m.tServer) m.tServer = "A";
    if (court != null && court !== "") m.court = parseInt(court, 10);
    ctx.save(); render();
  }
  function startWarmup(divId, matchId, court) {
    const m = findMatch(divId, matchId); if (!m) return;
    m.warmupStart = Date.now();
    if (court != null && court !== "") m.court = parseInt(court, 10);
    fired.delete("wu:" + matchId);
    ctx.save(); render();
  }
  function cancelWarmup(divId, matchId) {
    const m = findMatch(divId, matchId); if (!m) return;
    m.warmupStart = null; fired.delete("wu:" + matchId); ctx.save(); render();
  }
  function startBreak(divId, matchId) {
    const m = findMatch(divId, matchId); if (!m) return;
    m.breakStart = Date.now(); ctx.save(); render();
  }
  function endBreak(divId, matchId) {
    const m = findMatch(divId, matchId); if (!m) return;
    if (m.breakStart != null) fired.delete("br:" + matchId + ":" + m.breakStart);
    m.breakStart = null; ctx.save(); render();
  }
  function setWarmupMin(n) { const t = findT(openId); if (!t) return; t.warmupMin = Math.max(0, Math.min(30, parseInt(n, 10) || 0)); ctx.save(); render(); }
  function setBreakMin(n) { const t = findT(openId); if (!t) return; t.breakMin = Math.max(0, Math.min(30, parseInt(n, 10) || 0)); ctx.save(); render(); }
  function setSwitchEvery(n) { const t = findT(openId); if (!t) return; t.switchEvery = Math.max(1, Math.min(12, parseInt(n, 10) || 3)); ctx.save(); render(); }
  function stepScore(divId, matchId, side, dir) {
    const t = findT(openId), d = findDiv(divId), m = findMatch(divId, matchId); if (!m) return;
    const tp = targetPts(t);
    const beforeTb = m.scoreA === tp - 1 && m.scoreB === tp - 1 && !m.done, beforeDone = !!m.done;
    // undo the last completed set: decrement at 0–0 pops it back open (sets mode)
    if (dir === "dec" && isSets(t) && (m.scoreA || 0) === 0 && (m.scoreB || 0) === 0 && (m.setScores || []).length) {
      const last = m.setScores.pop();
      const winner = last[0] > last[1] ? "A" : "B";
      m["sets" + winner] = Math.max(0, (m["sets" + winner] || 0) - 1);
      m.scoreA = last[0]; m.scoreB = last[1]; m.done = false; m.endedAt = null;
      ctx.save(); render(); return;
    }
    const cur = m["score" + side] == null ? 0 : m["score" + side];
    let next = Math.max(0, Math.min(99, cur + (dir === "inc" ? 1 : -1)));
    // points stop at tp-1 while the other side is on tp-1 — the tiebreak decides it
    const other = side === "A" ? (m.scoreB || 0) : (m.scoreA || 0);
    if (dir === "inc" && next >= tp && other === tp - 1) next = tp - 1;
    // never let a side go past the target — reaching it wins; the win modal takes over
    if (dir === "inc" && next > tp) return;
    m["score" + side] = next;
    if (isSets(t)) {
      if (next >= tp && next - other >= 1) awardSet(m, t, side); // reached the set target with a lead
    } else {
      // decided when a side reaches the target with a lead (0 counts, so a 6–0 shutout is a win)
      const a = m.scoreA || 0, b = m.scoreB || 0;
      m.done = (a >= tp || b >= tp) && a !== b;
    }
    if (t && t.type === "elimination") { m.winner = m.done ? winnerSide(m, t) : null; advanceBracket(d); }
    ctx.save();
    // patch the score in place for an ordinary point (no flash); full render only when
    // crossing into/out of the tiebreak or a win, where the card's structure changes
    const afterTb = m.scoreA === tp - 1 && m.scoreB === tp - 1 && !m.done, afterDone = !!m.done;
    if (isSets(t) || afterTb !== beforeTb || afterDone !== beforeDone || finishPrompt) render();
    else patchLiveScore(divId, matchId);
  }
  // Update just the score numbers / badge / switch note in a live court card — no re-render.
  function patchLiveScore(divId, matchId) {
    const t = findT(openId), m = findMatch(divId, matchId);
    const card = ctx.mount.querySelector(`[data-mcard="${matchId}"]`);
    if (!m || !card) { render(); return; }
    const tp = targetPts(t);
    const inTb = m.scoreA === tp - 1 && m.scoreB === tp - 1 && !m.done;
    const sa = card.querySelector('[data-sval="A"]'), sb = card.querySelector('[data-sval="B"]');
    if (sa) sa.textContent = inTb ? (m.tbA || 0) : (m.scoreA || 0);
    if (sb) sb.textContent = inTb ? (m.tbB || 0) : (m.scoreB || 0);
    const badge = card.querySelector('.games-badge');
    if (badge) badge.textContent = `${m.scoreA == null ? 0 : m.scoreA}–${m.scoreB == null ? 0 : m.scoreB}${inTb ? ` · TB ${m.tbA || 0}–${m.tbB || 0}` : ""}`;
    const cs = card.querySelector('.cstatus');
    if (cs) {
      const pts = inTb ? ((m.tbA || 0) + (m.tbB || 0)) : ((m.scoreA || 0) + (m.scoreB || 0));
      const switchNow = pts > 0 && pts % switchEvery(t) === 0;
      cs.className = "cstatus" + (switchNow ? " switch" : (inTb ? " tb" : ""));
      cs.textContent = switchNow ? "↔ Switch sides" : (inTb ? `Tiebreak · first to 7 wins the ${isSets(t) ? "set" : "match"}` : "");
    }
  }
  const winnerSide = (m, t) => matchOutcome(m, t).aWon ? m.a : m.b;
  // (tp-1)-all tiebreak: straight points to 7, first to 7 takes the match tp–(tp-1).
  function stepTiebreak(divId, matchId, side, dir) {
    const t = findT(openId), d = findDiv(divId), m = findMatch(divId, matchId); if (!m) return;
    const tp = targetPts(t);
    const beforeDone = !!m.done;
    m.tbA = m.tbA || 0; m.tbB = m.tbB || 0;
    m["tb" + side] = Math.max(0, (m["tb" + side] || 0) + (dir === "inc" ? 1 : -1));
    if (m.tbA >= 7 || m.tbB >= 7) {
      const win = m.tbA > m.tbB ? "A" : "B";
      if (win === "A") { m.scoreA = tp; m.scoreB = tp - 1; } else { m.scoreB = tp; m.scoreA = tp - 1; }
      if (isSets(t)) { awardSet(m, t, win); } // the tiebreak took the set
      else {
        m.done = true; // decided — the win modal shows; the umpire taps Finish to end it
        if (!m.startedAt) m.startedAt = Date.now();
      }
    } else {
      // corrected back below 7 — reopen the set at (tp-1)-all
      if (m.scoreA >= tp || m.scoreB >= tp) { m.scoreA = tp - 1; m.scoreB = tp - 1; if (!isSets(t)) m.endedAt = null; }
      if (!isSets(t)) m.done = false;
    }
    if (t && t.type === "elimination") { m.winner = m.done ? winnerSide(m, t) : null; advanceBracket(d); }
    ctx.save();
    if (isSets(t) || !!m.done !== beforeDone || finishPrompt) render();
    else patchLiveScore(divId, matchId);
  }
  function finishStamp(divId, matchId) {
    const m = findMatch(divId, matchId); if (!m) return;
    if (m.startedAt == null) m.startedAt = Date.now();
    m.endedAt = Date.now(); m.warmupStart = null; m.breakStart = null; finishPrompt = null; ctx.save(); render();
  }
  // Footer "Match finished" — only finishes once a team has reached the target;
  // otherwise it opens an in-card confirm (continue, or take the match off the court).
  function tryFinish(divId, matchId) {
    const m = findMatch(divId, matchId); if (!m) return;
    if (m.done) { finishStamp(divId, matchId); return; }
    finishPrompt = matchId; render();
  }
  function continueMatch() { finishPrompt = null; render(); }
  function removeFromQueue(divId, matchId) {
    const m = findMatch(divId, matchId); if (!m) return;
    m.startedAt = null; m.endedAt = null; m.warmupStart = null; m.breakStart = null;
    finishPrompt = null; ctx.save(); render();
  }
  // Take back the deciding point so the umpire can correct the score, then reopen the match.
  function undoPoint(divId, matchId) {
    const t = findT(openId), d = findDiv(divId), m = findMatch(divId, matchId); if (!m) return;
    const tp = targetPts(t);
    if (isTennis(t)) {
      // reopen the set by taking back the last game from the winner
      const win = (m.scoreA || 0) > (m.scoreB || 0) ? "A" : "B";
      m["score" + win] = Math.max(0, (m["score" + win] || 0) - 1);
      m.done = false; m.endedAt = null; m.winner = null; m.tInTb = false;
      ctx.save(); render(); return;
    }
    if (isSets(t)) {
      // the match-winning set was just awarded — pop it back open
      if ((m.setScores || []).length) {
        const last = m.setScores.pop();
        const winner = last[0] > last[1] ? "A" : "B";
        m["sets" + winner] = Math.max(0, (m["sets" + winner] || 0) - 1);
        m.scoreA = last[0]; m.scoreB = last[1];
        // if that set ended on a tiebreak, drop the winner back to 6 so it's editable
        if ((m.tbA || 0) >= 7 || (m.tbB || 0) >= 7) { m.tbA = Math.min(m.tbA || 0, 6); m.tbB = Math.min(m.tbB || 0, 6); m.scoreA = tp - 1; m.scoreB = tp - 1; }
      }
    } else if ((m.tbA || 0) >= 7 || (m.tbB || 0) >= 7) {
      // tiebreak-decided match: take back the 7th tiebreak point, back to (tp-1)-all
      const win = (m.tbA || 0) > (m.tbB || 0) ? "A" : "B";
      m["tb" + win] = 6; m.scoreA = tp - 1; m.scoreB = tp - 1;
    } else {
      // normal race win: decrement whichever side reached the target
      const win = (m.scoreA || 0) >= tp ? "A" : "B";
      m["score" + win] = Math.max(0, (m["score" + win] || 0) - 1);
    }
    m.done = false; m.endedAt = null; m.winner = null;
    if (t && t.type === "elimination") advanceBracket(d);
    ctx.save(); render();
  }
  function resetStamp(divId, matchId) {
    const m = findMatch(divId, matchId); if (!m) return;
    m.startedAt = null; m.endedAt = null; ctx.save(); render();
  }
  function setCallTime(divId, val) {
    const d = findDiv(divId); if (!d) return;
    d.callTime = val || null; ctx.save(); render();
  }
  function toggleCtPlay(divId, playing) {
    const d = findDiv(divId); if (!d) return;
    d.ctSkip = !playing; ctx.save(); render();
  }
  function setCtStart(val) {
    const t = findT(openId); if (!t) return;
    t.ctStart = val || "09:00"; ctx.save(); render();
  }
  function setCtGap(val) {
    const t = findT(openId); if (!t) return;
    t.ctGap = Math.max(5, Math.min(480, parseInt(val, 10) || 90)); ctx.save(); render();
  }
  // Apply a new call-times order. The day + call-time slots stay in place top-to-bottom and
  // the divisions move through them, so moving a row swaps times instead of carrying its old
  // time along. Only playing rows hold slots; unchecked rows keep their own values.
  function applyCtOrder(t, ids) {
    const playing = () => ctDivsOrdered(t).filter(d => !d.ctSkip);
    // Earliest slot first (blank times last) so the list always reads in time order.
    const key = s => s.callTime ? `${dayOf(s)}T${s.callTime}` : "~";
    const slots = playing().map(d => ({ day: d.day, callTime: d.callTime }))
      .sort((a, b) => key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0);
    ids.forEach((id, i) => { const d = t.divisions.find(x => x.id === id); if (d) d.ctOrder = i; });
    playing().forEach((d, i) => { if (slots[i]) { d.day = slots[i].day; d.callTime = slots[i].callTime; } });
    ctx.save(); render();
  }
  function moveCtOrder(divId, dir) {
    const t = findT(openId); if (!t) return;
    const ids = ctDivsOrdered(t).map(d => d.id);
    const i = ids.indexOf(divId);
    const j = dir === "up" ? i - 1 : i + 1;
    if (i < 0 || j < 0 || j >= ids.length) return;
    [ids[i], ids[j]] = [ids[j], ids[i]];
    applyCtOrder(t, ids);
  }
  function commitCtOrder(ids) {
    const t = findT(openId); if (!t) return;
    applyCtOrder(t, ids);
  }
  // Pointer-based drag reorder for the Auto call-times list (touch + mouse). Moves the
  // row in the DOM as the finger crosses each neighbour, then persists the new order.
  function enableCtDnd() {
    const list = ctx.mount.querySelector(".ctlist");
    if (!list) return;

    // Shared drag: reorder rows as the pointer moves; commit the new order on release.
    const beginDrag = (row, startY) => {
      row.classList.add("dragging");
      list.style.userSelect = "none";
      const onMove = ev => {
        ev.preventDefault();
        const y = ev.clientY != null ? ev.clientY : (ev.touches && ev.touches[0] ? ev.touches[0].clientY : 0);
        const others = [...list.querySelectorAll(".ctrow:not(.dragging)")];
        let before = null;
        for (const r of others) { const b = r.getBoundingClientRect(); if (y < b.top + b.height / 2) { before = r; break; } }
        if (before) list.insertBefore(row, before); else list.appendChild(row);
        // lift the row and let it track the pointer so the drag is visible
        row.style.transform = "";
        const rb = row.getBoundingClientRect();
        row.style.transform = `translateY(${(y - (rb.top + rb.height / 2)).toFixed(1)}px) scale(1.03)`;
      };
      const onUp = () => {
        document.removeEventListener("pointermove", onMove);
        document.removeEventListener("pointerup", onUp);
        document.removeEventListener("pointercancel", onUp);
        row.classList.remove("dragging");
        row.style.transform = "";
        list.style.userSelect = "";
        commitCtOrder([...list.querySelectorAll(".ctrow")].map(r => r.dataset.ctid));
      };
      document.addEventListener("pointermove", onMove, { passive: false });
      document.addEventListener("pointerup", onUp);
      document.addEventListener("pointercancel", onUp);
    };

    // The ⠿ handle starts the drag immediately (mouse or touch).
    list.querySelectorAll(".cthandle").forEach(handle => {
      handle.addEventListener("pointerdown", e => {
        if (e.button != null && e.button !== 0) return; // primary button / touch only
        e.preventDefault();
        const row = handle.closest(".ctrow"); if (!row) return;
        beginDrag(row, e.clientY);
      });
    });

    // Touch: press-and-hold anywhere on the card (except its controls) for ~350ms to pick it up.
    // Moving before the hold completes means the user is scrolling, so the drag never starts.
    const HOLD_MS = 350, SLOP = 9;
    list.querySelectorAll(".ctrow").forEach(row => {
      row.addEventListener("pointerdown", e => {
        if (e.pointerType === "mouse") return;                              // mouse uses the handle
        if (e.target.closest("input, button, label, select, .cthandle")) return; // let the controls work
        const sx = e.clientX, sy = e.clientY;
        let timer = null;
        row.classList.add("ctpending");
        // Watch movement and release at the document level so a scroll anywhere cancels the hold
        // (pointer events can retarget mid-gesture, so a row-only listener isn't enough).
        const stop = () => {
          if (timer) { clearTimeout(timer); timer = null; }
          row.classList.remove("ctpending");
          document.removeEventListener("pointermove", onMove);
          document.removeEventListener("pointerup", stop);
          document.removeEventListener("pointercancel", stop);
        };
        const onMove = ev => { if (Math.abs(ev.clientX - sx) > SLOP || Math.abs(ev.clientY - sy) > SLOP) stop(); };
        document.addEventListener("pointermove", onMove, { passive: true });
        document.addEventListener("pointerup", stop);
        document.addEventListener("pointercancel", stop);
        timer = setTimeout(() => {
          timer = null; stop();                                   // detach the pending watchers; beginDrag adds its own
          try { navigator.vibrate && navigator.vibrate(15); } catch (_) {} // small haptic cue where supported
          beginDrag(row, sy);
        }, HOLD_MS);
      });
    });
  }
  // Fill each playing division's call time: start, start+gap, start+2·gap… in order, per day.
  function genCallTimes() {
    const t = findT(openId); if (!t) return;
    const start = t.ctStart || "09:00";
    const gap = Math.max(5, parseInt(t.ctGap, 10) || 90);
    const perDay = {};
    ctDivsOrdered(t).filter(d => !d.ctSkip).forEach(d => {
      const day = dayOf(d), n = perDay[day] || 0;
      d.callTime = addMinToClock(start, n * gap);
      perDay[day] = n + 1;
    });
    ctx.save(); render();
  }
  function setCourts(n) {
    const t = findT(openId); if (!t) return;
    t.courts = Math.max(1, Math.min(8, parseInt(n, 10) || 1)); ctx.save(); render();
  }
  function setAlternate(on) {
    const t = findT(openId); if (!t) return;
    t.alternate = !!on; ctx.save(); render();
  }
  function setSlot(n) {
    const t = findT(openId); if (!t) return;
    t.slotMin = Math.max(5, Math.min(180, parseInt(n, 10) || DEFAULT_SLOT_MIN)); ctx.save(); render();
  }
  function moveRotation(day, divId, dir) {
    const t = findT(openId); if (!t) return;
    const ordered = orderedDivsForDay(t, day);
    ordered.forEach((d, i) => { d.rotOrder = i; }); // normalise to current order
    const i = ordered.findIndex(d => d.id === divId);
    const j = dir === "up" ? i - 1 : i + 1;
    if (i < 0 || j < 0 || j >= ordered.length) return;
    if (ordered[i].grade !== ordered[j].grade) return; // levels are fixed; only reorder categories within a level
    const tmp = ordered[i].rotOrder; ordered[i].rotOrder = ordered[j].rotOrder; ordered[j].rotOrder = tmp;
    ctx.save(); render();
  }
  function shuffleOrder(divId) {
    const d = findDiv(divId); if (!d) return;
    balancedOrder([...d.matches].sort((a, b) => ordKey(a) - ordKey(b)));
    ctx.save(); render();
  }
  function moveMatch(divId, matchId, dir) {
    const d = findDiv(divId); if (!d) return;
    const ordered = [...d.matches].sort((a, b) => ordKey(a) - ordKey(b));
    const i = ordered.findIndex(m => m.id === matchId);
    const j = dir === "up" ? i - 1 : i + 1;
    if (i < 0 || j < 0 || j >= ordered.length) return;
    const tmp = ordered[i].ord; ordered[i].ord = ordered[j].ord; ordered[j].ord = tmp;
    ctx.save(); render();
  }

  /* ---------- wiring ---------- */
  function wire() {
    const el = ctx.mount, q = s => el.querySelector(s);
    q("#tNew") && q("#tNew").addEventListener("click", () => { newOpen = true; newDraft = freshDraft(); render(); });
    q("#tf_cancel") && q("#tf_cancel").addEventListener("click", () => { newOpen = false; newDraft = null; render(); });
    q("#tf_create") && q("#tf_create").addEventListener("click", createTournament);
    // Mirror every field into newDraft on each keystroke/change so a background live-sync
    // re-render can't wipe a half-filled form (the mobile "name/date kept resetting" bug).
    if (newOpen && newDraft) {
      const bind = (id, key, fn) => { const e = q("#" + id); if (e) e.addEventListener("input", () => { newDraft[key] = fn ? fn(e.value) : e.value; }); };
      bind("tf_name", "name");
      bind("tf_type", "type");
      bind("tf_courts", "courts", v => parseInt(v, 10) || 2);
      bind("tf_end", "end");
      const startEl = q("#tf_start");
      startEl && startEl.addEventListener("input", () => {
        const prev = newDraft.start;
        newDraft.start = startEl.value;
        // End date follows the start while the tournament is still single-day (end == old start),
        // or when the current end is empty or now before the start. A deliberately-set multi-day
        // end is left alone. Default: a one-day tournament, end matching start.
        if (!newDraft.end || newDraft.end === prev || newDraft.end < newDraft.start) {
          newDraft.end = newDraft.start;
          const endEl = q("#tf_end"); if (endEl) endEl.value = newDraft.end; // update in place — no full re-render, keeps the mobile keyboard/focus calm
        }
      });
    }
    el.querySelectorAll("[data-open]").forEach(c => c.addEventListener("click", () => { openId = c.dataset.open; ensureTennis(findT(openId)); newOpen = false; build = null; detailTab = "setup"; pf.clear(); pg.clear(); draft.clear(); render(); }));
    q("#tBack") && q("#tBack").addEventListener("click", () => { openId = null; build = null; pf.clear(); pg.clear(); draft.clear(); render(); });
    q("#ct_toggle") && q("#ct_toggle").addEventListener("click", () => { const t = findT(openId); if (t) { ctSetCollapsed(t.id, !ctIsCollapsed(t.id)); render(); } });
    // Entrants import: file upload, paste box, and the review screen.
    { const f = q("#imp_file"); if (f) f.addEventListener("change", () => { const file = f.files && f.files[0]; if (!file) return; const rd = new FileReader(); rd.onload = () => startImport(String(rd.result || ""), file.name); rd.readAsText(file); }); }
    q("#imp_pastebtn") && q("#imp_pastebtn").addEventListener("click", () => { impPaste = impPaste == null ? "" : null; render(); const ta = q("#imp_text"); if (ta) ta.focus(); });
    q("#imp_text") && q("#imp_text").addEventListener("input", e => { impPaste = e.target.value; });
    q("#imp_review") && q("#imp_review").addEventListener("click", () => { if ((impPaste || "").trim()) startImport(impPaste, "Pasted list"); });
    q("#imp_cancel") && q("#imp_cancel").addEventListener("click", () => { imp = null; render(); });
    q("#imp_apply") && q("#imp_apply").addEventListener("click", applyImport);
    q("#imp_keepdown") && q("#imp_keepdown").addEventListener("click", () => impAct("keepdown"));
    const impBind = (attr, kind) => el.querySelectorAll(`[data-${attr}]`).forEach(b => b.addEventListener("click", () => impAct(kind, ...b.dataset[attr.replace(/-./g, s => s[1].toUpperCase())].split(":"))));
    impBind("impkind", "kind"); impBind("impg", "gender"); impBind("implink", "link"); impBind("impnew", "new"); impBind("impnot", "not");
    impBind("impback", "back"); impBind("impall", "all"); impBind("impok", "ok"); impBind("impkeep", "keep"); impBind("impsplit", "split");
    impBind("impmove", "move"); impBind("imppick", "pick");
    el.querySelectorAll("[data-impgrade]").forEach(s => s.addEventListener("change", () => impAct("grade", s.dataset.impgrade, s.value)));
    el.querySelectorAll("[data-impchoose]").forEach(s => s.addEventListener("change", () => impAct("choose", s.dataset.impchoose, s.value)));
    el.querySelectorAll("[data-wpick]").forEach(b => b.addEventListener("click", () => { const [did, pid] = b.dataset.wpick.split(":"); waitPick(did, pid); }));
    el.querySelectorAll("[data-wdel]").forEach(b => b.addEventListener("click", () => { const [did, pid] = b.dataset.wdel.split(":"); waitDel(did, pid); }));
    el.querySelectorAll("[data-promote]").forEach(b => b.addEventListener("click", () => promoteGuest(b.dataset.promote)));
    q("#tSettings") && q("#tSettings").addEventListener("click", e => { e.stopPropagation(); tSettingsOpen = !tSettingsOpen; render(); });
    q("#tDelete") && q("#tDelete").addEventListener("click", () => { tSettingsOpen = false; delTourStep = 1; render(); });
    q("#tDelStep2") && q("#tDelStep2").addEventListener("click", () => { delTourStep = 2; render(); });
    q("#tDelConfirm") && q("#tDelConfirm").addEventListener("click", deleteTournament);
    q("#tDelCancel") && q("#tDelCancel").addEventListener("click", () => { delTourStep = 0; render(); });
    // close the settings popover on an outside click
    if (docTSetClose) { document.removeEventListener("mousedown", docTSetClose); docTSetClose = null; }
    if (tSettingsOpen) {
      docTSetClose = ev => { if (!ev.target.closest(".tsetwrap")) { tSettingsOpen = false; render(); } };
      document.addEventListener("mousedown", docTSetClose);
    }
    el.querySelectorAll("[data-pf]").forEach(b => b.addEventListener("click", () => { const k = b.dataset.pf; pf.has(k) ? pf.delete(k) : pf.add(k); render(); }));
    el.querySelectorAll("[data-pg]").forEach(b => b.addEventListener("click", () => { const g = b.dataset.pg; pg.has(g) ? pg.delete(g) : pg.add(g); render(); }));
    q("#pbatch") && q("#pbatch").addEventListener("click", addBatch);
    q("#pbtoggle") && q("#pbtoggle").addEventListener("click", () => { const t = findT(openId); if (t) { adSetCollapsed(t.id, !adIsCollapsed(t.id)); render(); } });
    q("#pclear") && q("#pclear").addEventListener("click", () => { draft.clear(); render(); });
    el.querySelectorAll("[data-pdel]").forEach(b => b.addEventListener("click", () => { draft.delete(b.dataset.pdel); render(); }));
    q("#pcreate") && q("#pcreate").addEventListener("click", createDivisions);
    el.querySelectorAll("[data-deldiv]").forEach(b => b.addEventListener("click", () => { delDivPrompt = b.dataset.deldiv; render(); }));
    { const cdd = q("[data-confirmdeldiv]"); if (cdd) cdd.addEventListener("click", () => confirmDelDiv(cdd.dataset.confirmdeldiv)); }
    { const xdd = q("[data-canceldeldiv]"); if (xdd) xdd.addEventListener("click", cancelDelDiv); }
    el.querySelectorAll("[data-newplayer]").forEach(b => b.addEventListener("click", () => { const sb = q("#tb_search"); openNewPlayer(sb ? sb.value : ""); }));
    { const cnp = q("[data-createnewplayer]"); if (cnp) cnp.addEventListener("click", createNewPlayer); }
    { const xnp = q("[data-cancelnewplayer]"); if (xnp) xnp.addEventListener("click", cancelNewPlayer); }
    el.querySelectorAll("[data-delteam]").forEach(b => b.addEventListener("click", () => { const [did, tid] = b.dataset.delteam.split(":"); const d = findDiv(did); if (d) { d.teams = d.teams.filter(tm => tm.id !== tid); ctx.save(); render(); } }));
    el.querySelectorAll("[data-buildteam]").forEach(b => b.addEventListener("click", () => { const d = findDiv(b.dataset.buildteam); if (d) { build = { divisionId: d.id, slots: new Array(teamSize(d)).fill(null), justOpened: true }; render(); } }));
    el.querySelectorAll("[data-cancelbuild]").forEach(b => b.addEventListener("click", () => { build = null; render(); }));
    el.querySelectorAll("[data-unbuild]").forEach(b => b.addEventListener("click", () => { if (build) { build.slots[+b.dataset.unbuild] = null; render(); } }));
    el.querySelectorAll("[data-addteam]").forEach(b => b.addEventListener("click", () => addTeam(b.dataset.addteam)));
    el.querySelectorAll("[data-genmatches]").forEach(b => b.addEventListener("click", () => genMatches(b.dataset.genmatches)));
    el.querySelectorAll("[data-regen]").forEach(b => b.addEventListener("click", () => regen(b.dataset.regen)));
    el.querySelectorAll("[data-score]").forEach(inp => inp.addEventListener("change", () => { const [did, mid, side] = inp.dataset.score.split(":"); setScore(did, mid, side, inp.value); }));
    el.querySelectorAll("[data-divday]").forEach(inp => inp.addEventListener("change", () => setDivDay(inp.dataset.divday, inp.value)));
    { const es = q("#tf_estart"); if (es) es.addEventListener("change", () => setStartDate(es.value)); }
    { const ee = q("#tf_eend"); if (ee) ee.addEventListener("change", () => setEndDate(ee.value)); }
    { const ad = q("[data-applydateall]"); if (ad) ad.addEventListener("click", applyDateToAll); }
    { const cd = q("[data-canceldate]"); if (cd) cd.addEventListener("click", cancelDatePrompt); }
    { const ab = q("[data-addbatch]"); if (ab) ab.addEventListener("click", confirmBatch); }
    { const cb = q("[data-cancelbatch]"); if (cb) cb.addEventListener("click", cancelBatch); }
    el.querySelectorAll("[data-court]").forEach(sel => sel.addEventListener("change", () => { const [did, mid] = sel.dataset.court.split(":"); setCourt(did, mid, sel.value); }));
    el.querySelectorAll("[data-slottime]").forEach(inp => inp.addEventListener("change", () => { const [did, mid] = inp.dataset.slottime.split(":"); setSlotTime(did, mid, inp.value); }));
    el.querySelectorAll("[data-ttab]").forEach(b => b.addEventListener("click", () => { detailTab = b.dataset.ttab; render(); }));
    const sc = q("#sch_courts"); if (sc) sc.addEventListener("change", () => setCourts(sc.value));
    const sa = q("#sch_alt"); if (sa) sa.addEventListener("change", () => setAlternate(sa.checked));
    const ss = q("#sch_slot"); if (ss) ss.addEventListener("change", () => setSlot(ss.value));
    const stg = q("#sch_target"); if (stg) stg.addEventListener("change", () => setTarget(stg.value));
    const sfmt = q("#sch_format"); if (sfmt) sfmt.addEventListener("change", () => setFormat(sfmt.value));
    const sdc = q("#sch_deuce"); if (sdc) sdc.addEventListener("change", () => setDeuceMode(sdc.value));
    const snum = q("#sch_sets"); if (snum) snum.addEventListener("change", () => setSets(snum.value));
    const stg2 = q("#sch_tgames"); if (stg2) stg2.addEventListener("change", () => setTGames(stg2.value));
    const std = q("#sch_tdeuces"); if (std) std.addEventListener("change", () => setTDeuces(std.value));
    const sw = q("#sch_warm"); if (sw) sw.addEventListener("change", () => setWarmupMin(sw.value));
    const sb2 = q("#sch_break"); if (sb2) sb2.addEventListener("change", () => setBreakMin(sb2.value));
    const sv = q("#sch_switch"); if (sv) sv.addEventListener("change", () => setSwitchEvery(sv.value));
    el.querySelectorAll("[data-startwarm]").forEach(b => b.addEventListener("click", () => { const [did, mid, court] = b.dataset.startwarm.split(":"); startWarmup(did, mid, court); }));
    el.querySelectorAll("[data-cancelwarm]").forEach(b => b.addEventListener("click", () => { const [did, mid] = b.dataset.cancelwarm.split(":"); cancelWarmup(did, mid); }));
    el.querySelectorAll("[data-startbreak]").forEach(b => b.addEventListener("click", () => { const [did, mid] = b.dataset.startbreak.split(":"); startBreak(did, mid); }));
    el.querySelectorAll("[data-endbreak]").forEach(b => b.addEventListener("click", () => { const [did, mid] = b.dataset.endbreak.split(":"); endBreak(did, mid); }));
    el.querySelectorAll("[data-rotmove]").forEach(b => b.addEventListener("click", () => { const [day, did, dir] = b.dataset.rotmove.split(":"); moveRotation(day, did, dir); }));
    el.querySelectorAll("[data-startmatch]").forEach(b => b.addEventListener("click", () => { const [did, mid, court] = b.dataset.startmatch.split(":"); startStamp(did, mid, court); }));
    el.querySelectorAll("[data-mscore]").forEach(b => b.addEventListener("click", () => { const [did, mid, side, dir] = b.dataset.mscore.split(":"); stepScore(did, mid, side, dir); }));
    el.querySelectorAll("[data-mtb]").forEach(b => b.addEventListener("click", () => { const [did, mid, side, dir] = b.dataset.mtb.split(":"); stepTiebreak(did, mid, side, dir); }));
    el.querySelectorAll("[data-finishmatch]").forEach(b => b.addEventListener("click", () => { const [did, mid] = b.dataset.finishmatch.split(":"); finishStamp(did, mid); }));
    el.querySelectorAll("[data-tryfinish]").forEach(b => b.addEventListener("click", () => { const [did, mid] = b.dataset.tryfinish.split(":"); tryFinish(did, mid); }));
    el.querySelectorAll("[data-continuematch]").forEach(b => b.addEventListener("click", () => continueMatch()));
    el.querySelectorAll("[data-removequeue]").forEach(b => b.addEventListener("click", () => { const [did, mid] = b.dataset.removequeue.split(":"); removeFromQueue(did, mid); }));
    el.querySelectorAll("[data-undopoint]").forEach(b => b.addEventListener("click", () => { const [did, mid] = b.dataset.undopoint.split(":"); undoPoint(did, mid); }));
    el.querySelectorAll("[data-resettime]").forEach(b => b.addEventListener("click", () => { const [did, mid] = b.dataset.resettime.split(":"); resetStamp(did, mid); }));
    el.querySelectorAll("[data-calltime]").forEach(inp => inp.addEventListener("change", () => setCallTime(inp.dataset.calltime, inp.value)));
    el.querySelectorAll("[data-ctplay]").forEach(c => c.addEventListener("change", () => toggleCtPlay(c.dataset.ctplay, c.checked)));
    el.querySelectorAll("[data-ctmove]").forEach(b => b.addEventListener("click", () => { const [did, dir] = b.dataset.ctmove.split(":"); moveCtOrder(did, dir); }));
    { const cs = q("#ct_start"); if (cs) cs.addEventListener("change", () => setCtStart(cs.value)); }
    { const gh = q("#ct_gaph"), gm = q("#ct_gapm");
      const upd = () => setCtGap((Math.max(0, parseInt(gh.value, 10) || 0)) * 60 + Math.max(0, parseInt(gm.value, 10) || 0));
      if (gh) gh.addEventListener("change", upd);
      if (gm) gm.addEventListener("change", upd); }
    enableCtDnd();
    { const cgen = q("#ct_gen"); if (cgen) cgen.addEventListener("click", genCallTimes); }
    el.querySelectorAll("[data-shuffle]").forEach(b => b.addEventListener("click", () => shuffleOrder(b.dataset.shuffle)));
    el.querySelectorAll("[data-movematch]").forEach(b => b.addEventListener("click", () => { const [did, mid, dir] = b.dataset.movematch.split(":"); moveMatch(did, mid, dir); }));
    const sb = q("#tb_search");
    if (sb) {
      sb.addEventListener("input", () => { if (build) { build.q = sb.value; build.hideResults = false; } updateBuildResults(); });
      sb.addEventListener("focus", () => { if (build) build.hideResults = false; updateBuildResults(); });
      const results = q("#tb_results");
      // results are (re)built by updateBuildResults after this wiring, so delegate the picks
      if (results) results.addEventListener("click", e => {
        const pick = e.target.closest("[data-pick]"); if (pick) { pickPlayer(pick.dataset.pick); return; }
        const np = e.target.closest("[data-newplayer]"); if (np) openNewPlayer(sb.value);
      });
      // a click anywhere outside the search field + results closes the dropdown (builder stays open)
      if (docRosterClose) document.removeEventListener("mousedown", docRosterClose);
      docRosterClose = e => { if (!build) return; const field = el.querySelector(".tb-field"); if (field && !field.contains(e.target)) { build.hideResults = true; updateBuildResults(); } };
      document.addEventListener("mousedown", docRosterClose);
      updateBuildResults();
      if (build && build.justOpened) { sb.focus(); build.justOpened = false; }
    }
  }

  return { render };
}
