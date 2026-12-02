// Court Sense — entrants import.
// Reads a CSV / pasted list of tournament entries and works out, as far as the file allows:
// which division each entry is in, which players are paired, and who each name is on the
// club roster. Anything it can't be sure of is flagged for the organiser to confirm.
// Pure functions only (no DOM), so it can be tested in Node.
//
// Layouts it understands (mix and match):
//   Women's Doubles C1, Bobbie H, Andy Ayes          one row per team, division in the row
//   Women's Doubles C1  ⏎  Bobbie H, Andy Ayes       a division heading, teams underneath
//   WD C1, Bobbie H & Andy Ayes                      both names in one cell (& / + and)
//   Name, Division, Partner                          header row with a partner column
//   Name, Division, Team                             same team number = a pair
//   Name, Division                                   one name per row → pairs are guessed

/* ---------- small helpers ---------- */
export const normName = s => String(s || "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "")
  .replace(/[^a-z0-9 ]+/g, " ").replace(/\s+/g, " ").trim();
const clean = s => String(s == null ? "" : s).replace(/^﻿/, "").trim();
export const divKey = d => `${d.category}|${d.discipline}|${d.grade}`;

// Split CSV / TSV text into rows of cells, honouring quotes ("Smith, J" stays one cell).
export function splitRows(text) {
  const src = String(text || "").replace(/\r\n?/g, "\n");
  const firstLines = src.split("\n").slice(0, 5).join("\n");
  const delim = (firstLines.match(/\t/g) || []).length > (firstLines.match(/,/g) || []).length ? "\t" : ",";
  const rows = []; let row = [], cell = "", q = false;
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (q) {
      if (c === '"') { if (src[i + 1] === '"') { cell += '"'; i++; } else q = false; }
      else cell += c;
    } else if (c === '"' && !cell.trim()) { q = true; cell = ""; }
    else if (c === delim) { row.push(cell); cell = ""; }
    else if (c === "\n") { row.push(cell); rows.push(row); row = []; cell = ""; }
    else cell += c;
  }
  row.push(cell); rows.push(row);
  return rows.map(r => r.map(clean)).filter(r => r.some(Boolean));
}

/* ---------- divisions ---------- */
const GRADE_RE = /(?:^|[^a-z0-9])([abcd]) ?([12])(?![0-9])/;
// "Women's Doubles C1", "WD C1", "wd·c1", "Mixed C2", "Ladies singles - B2" → {category, discipline, grade}.
// Returns null if no category is named; grade is null when the text has none (a heading
// without a level, combined later with a Level column).
export function parseDivision(s) {
  if (!s) return null;
  const raw = " " + String(s).toLowerCase().replace(/[’'`]/g, "").replace(/[·|_\-–—:.()]/g, " ") + " ";
  const gm = raw.match(GRADE_RE);
  const grade = gm ? (gm[1] + gm[2]).toUpperCase() : null;
  const rest = gm ? raw.replace(gm[0], " ") : raw;
  const toks = rest.split(/[^a-z]+/).filter(Boolean);
  let category = null, discipline = null;
  for (const t of toks) {
    const ab = t.match(/^(mx|x|w|l|m)(d|s)$/); // WD, WS, MD, MS, MXD, MXS, XD, LD…
    if (ab) {
      category = ab[1] === "mx" || ab[1] === "x" ? "mixed" : (ab[1] === "w" || ab[1] === "l") ? "womens" : "mens";
      discipline = ab[2] === "d" ? "doubles" : "singles";
    }
  }
  if (toks.some(t => /^(mix|mixed|mx)$/.test(t))) category = "mixed";
  else if (!category && toks.some(t => /^(women|womens|woman|ladies|lady|ladys|girls?|female|females)$/.test(t))) category = "womens";
  else if (!category && toks.some(t => /^(men|mens|man|gents|boys?|male|males)$/.test(t))) category = "mens";
  if (toks.some(t => /^(doubles?|dbls?|dubs)$/.test(t))) discipline = "doubles";
  else if (toks.some(t => /^(singles?|sgls?)$/.test(t))) discipline = "singles";
  if (!category) return null;
  // Every word must be division vocabulary — otherwise "Mendez" or a full sentence isn't a division.
  const vocab = /^(mx|x|w|l|m)(d|s)$|^(mix|mixed|women|womens|woman|ladies|lady|ladys|girls?|female|females|men|mens|man|gents|boys?|male|males|doubles?|dbls?|dubs|singles?|sgls?|division|div|event|category|cat|grade|level|draw|open|s)$/;
  if (!toks.every(t => vocab.test(t))) return null;
  return { category, discipline: discipline || "doubles", grade };
}
const isGradeOnly = s => /^[abcd] ?[12]$/i.test(String(s).trim());
const genderOf = s => {
  const v = String(s || "").trim().toLowerCase();
  if (/^(f|w|female|woman|women|girl|lady|ladies)$/.test(v)) return "f";
  if (/^(m|male|man|men|boy|gent)$/.test(v)) return "m";
  return null;
};
// One cell may hold a whole team: "Bobbie H & Andy Ayes", "Bobbie H / Andy Ayes", "A + B", "A and B".
const splitNames = s => String(s).split(/\s*(?:&|\/|\+|\band\b)\s*/i).map(x => x.trim()).filter(Boolean);

/* ---------- free-form lines (hand-typed lists, Google Docs, chat messages) ---------- */
// "call time 7:30 am", "11am", "3pm" → "07:30" / "11:00" / "15:00".
const TIME_RE = /\b(\d{1,2})(?::(\d{2}))?\s*(a\.?m\.?|p\.?m\.?)(?![a-z])|\b(\d{1,2}):(\d{2})\b/i;
export function parseTime(s) {
  const m = String(s || "").match(TIME_RE); if (!m) return null;
  let h = +(m[1] || m[4]), min = +(m[2] || m[5] || 0);
  const ap = (m[3] || "").toLowerCase().replace(/\./g, "");
  if (ap === "pm" && h < 12) h += 12;
  if (ap === "am" && h === 12) h = 0;
  if (h > 23 || min > 59) return null;
  return `${String(h).padStart(2, "0")}:${String(min).padStart(2, "0")}`;
}
// A heading written as a sentence: "Class c2 mixed doubles call time 7am:", "class b mixed doubles
// call time 3pm", "class d1 womens doubles (all women all d1)". → division + callTime, where a bare
// class letter ("class b") leaves grade null and sets letter for the players' levels to settle.
export function parseHeading(line) {
  let s = " " + String(line || "").toLowerCase() + " ";
  const callTime = parseTime(s);
  s = s.replace(/\([^)]*\)/g, " ")                                  // "(all women all d1)"
    .replace(/\b(call|start|starts|starting|report|reporting)\s*(time)?\b/g, " ")
    .replace(new RegExp(TIME_RE.source, "gi"), " ")
    .replace(/\b(at|@|time|class|division|div|category|cat|level|grade|event|draw|bracket|group)\b/g, " ")
    .replace(/[:#\-–—,;]+/g, " ");
  let letter = null;
  s = s.replace(/(^|\s)([abcd])(?=\s)/g, (_, sp, l) => { letter = letter || l.toUpperCase(); return sp; });
  const d = parseDivision(s);
  if (!d) return null;
  if (!d.grade && !letter) return null;
  return { ...d, letter: d.grade ? null : letter, callTime };
}
// Team prefix at the start of a line: "Team 1:", "T1 :", "t4", "Pair 2 -", "#3".
const TEAM_PREFIX = /^\s*(?:team|pair|t|#)\s*#?\s*(\d{1,3})\s*[:.)\-–]?\s*/i;
const GENDER_TOK = /^(f|m|w|female|male|woman|man|girl|boy|lady|gent)$/;
const GRADE_TOK = /^[abcd][12]$/;
const SEP_TOK = new Set([",", ";", "|", "&", "+", "/", "and"]);
// Pull people out of free text, with any gender / level notes that follow each name:
// "Nimu Mirano f, c2 and Christian San Jose m, c2" → [{Nimu Mirano, f, C2}, {Christian San Jose, m, C2}]
// "denise manalo f c2, bernice cid f c2" · "anna rose abion and analyn abion" · "Bobbie H, Andy Ayes"
export function parsePeople(text) {
  const toks = String(text || "").replace(/[,;|&+/]/g, m => ` ${m} `).split(/\s+/).filter(Boolean);
  const out = []; let cur = null, split = true;
  const low = t => t.toLowerCase().replace(/[.:]+$/, "");
  for (let i = 0; i < toks.length; i++) {
    const lw = low(toks[i]);
    if (SEP_TOK.has(lw)) { split = true; continue; }
    if (cur && GRADE_TOK.test(lw)) { cur.level = cur.level || lw.toUpperCase(); continue; }
    if (cur && GENDER_TOK.test(lw)) {
      const next = toks[i + 1] ? low(toks[i + 1]) : null;
      // A lone "f"/"m" is a note only when it plainly follows a name ("Mirano f,"), so initials like "Ronald Q" stay names.
      if (lw.length > 1 || cur.words.length >= 2 || next == null || SEP_TOK.has(next) || GRADE_TOK.test(next)) { cur.gender = cur.gender || genderOf(lw); continue; }
    }
    if (/^\d{1,2}(:\d{2})?(am|pm)$/.test(lw)) continue; // stray time
    if (!cur || split || cur.gender || cur.level) { if (cur) out.push(cur); cur = { words: [], gender: null, level: null }; split = false; }
    cur.words.push(toks[i]);
  }
  if (cur) out.push(cur);
  return out.filter(p => p.words.length).map(p => ({ name: p.words.join(" "), gender: p.gender, level: p.level }));
}

/* ---------- header detection ---------- */
const ROLE_RE = {
  name: /^(name|names|player|player ?1|player ?a|player name|full name|entrant|member|first player)$/,
  partner: /^(partner|partner name|partners|teammate|team mate)$/,
  name2: /^(player ?2|player ?b|second player|player two)$/,
  division: /^(division|divisions|event|events|category|categories|draw|bracket|div|competition)$/,
  gender: /^(gender|sex)$/,
  level: /^(level|grade|rating|class|tier)$/,
  team: /^(team|team ?no|team ?#|team number|pair|pair ?no|pair ?#|team id)$/,
};
function headerRoles(row) {
  const roles = row.map(c => {
    const v = normName(c).replace(/ ?#$/, " #").trim();
    for (const [role, re] of Object.entries(ROLE_RE)) if (re.test(v) || re.test(normName(c))) return role;
    return null;
  });
  const known = roles.filter(Boolean);
  const hasMain = roles.includes("name") || roles.includes("division");
  return known.length >= 1 && hasMain && !row.some(c => parseDivision(c) && parseDivision(c).grade) ? roles : null;
}

/* ---------- roster matching ---------- */
function lev(a, b) {
  if (a === b) return 0;
  const m = a.length, n = b.length; if (!m || !n) return m || n;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[n];
}
// Short form of the same name? "Ronald Q" ≈ "Ronald Quintas", "Tin" ≈ "Tin Nograles", "Chris San Jose" ≈ "Christian San Jose".
function shortMatch(a, b) {
  const A = a.split(" "), B = b.split(" ");
  const [S, L] = A.length <= B.length ? [A, B] : [B, A];
  if (S.length === L.length) {
    return S.every((t, i) => t === L[i] || L[i].startsWith(t) || t.startsWith(L[i])) &&
      (S[0] === L[0] || (S.length > 1 && S[S.length - 1] === L[L.length - 1] && Math.min(S[0].length, L[0].length) >= 3));
  }
  return S.every((t, i) => t === L[i] || (i > 0 && L[i].startsWith(t))) && S[0] === L[0];
}
// → { status: exact | short | ambiguous | suggest | new, id?, candidates: [id] }
export function matchName(raw, roster) {
  const n = normName(raw);
  const list = (roster || []).map(p => ({ id: p.id, n: normName(p.name) }));
  const exact = list.filter(p => p.n === n);
  if (exact.length === 1) return { status: "exact", id: exact[0].id, candidates: [exact[0].id] };
  if (exact.length > 1) return { status: "ambiguous", candidates: exact.map(p => p.id) };
  const short = list.filter(p => shortMatch(n, p.n));
  if (short.length === 1) return { status: "short", id: short[0].id, candidates: [short[0].id] };
  if (short.length > 1) return { status: "ambiguous", candidates: short.map(p => p.id) };
  const tol = n.length >= 8 ? 2 : n.length >= 4 ? 1 : 0;
  const near = tol ? list.map(p => ({ ...p, d: lev(n, p.n) })).filter(p => p.d <= tol).sort((x, y) => x.d - y.d) : [];
  if (near.length) return { status: "suggest", candidates: near.slice(0, 3).map(p => p.id) };
  return { status: "new", candidates: [] };
}

/* ---------- main parse ---------- */
// Returns a draft for the review screen:
// { groups: [{ key, category, discipline, grade, teams: [{ names, source, flag }], loose: [name] }],
//   people: { [normName]: { raw, match, gender, level, cats:Set } }, orphans: [name], rows }
// source: row | cell | partner | team | guess (only "guess" needs confirming); flag: conflict | null.
export function parseEntrants(text, roster, opts = {}) {
  const rows = splitRows(text);
  const roles = rows.length ? headerRoles(rows[0]) : null;
  const body = roles ? rows.slice(1) : rows;
  const people = {};
  const person = (raw, attrs) => {
    raw = String(raw).replace(/^([^,]+),\s*(.+)$/, "$2 $1"); // "Concepcion, Aira" → "Aira Concepcion"
    const k = normName(raw); if (!k) return null;
    const p = people[k] || (people[k] = { raw, match: matchName(raw, roster), gender: null, level: null, cats: new Set(), grades: new Set() });
    if (attrs && attrs.gender && !p.gender) p.gender = attrs.gender;
    if (attrs && attrs.level && !p.level) p.level = attrs.level;
    return k;
  };
  const groups = new Map(), orphans = [];
  // A heading with only a class letter ("class b") gets a provisional key until its players settle the level.
  const groupFor = div => {
    const k = div.grade ? divKey(div) : `${div.category}|${div.discipline}|?${div.letter}#${div.seq}`;
    if (!groups.has(k)) groups.set(k, { key: k, category: div.category, discipline: div.discipline, grade: div.grade, letter: div.letter || null, callTime: null, pairs: [], singles: [], teamBuckets: new Map(), order: groups.size });
    return groups.get(k);
  };
  let heading = null, seq = 0;
  const setHeading = h => { heading = { ...h, seq: ++seq }; groupFor(heading); if (h.callTime) groupFor(heading).callTime = h.callTime; };

  body.forEach((row, line) => {
    let div = null, partial = null, ppl = [], source = "row", team = null, rowTime = null;
    if (roles) {
      let names = [], gender = null, level = null;
      row.forEach((c, i) => {
        if (!c) return;
        const r = roles[i];
        if (r === "name") names.unshift(...splitNames(c));
        else if (r === "partner") { names.push(...splitNames(c)); source = "partner"; }
        else if (r === "name2") names.push(...splitNames(c));
        else if (r === "division") { const d = parseDivision(c) || parseHeading(c); if (d && d.grade) { div = d; rowTime = rowTime || d.callTime || null; } else if (d) partial = d; }
        else if (r === "gender") gender = genderOf(c);
        else if (r === "level") level = isGradeOnly(c) ? c.replace(" ", "").toUpperCase() : null;
        else if (r === "team") team = c;
        else if (!r) { const d = parseDivision(c); if (d && d.grade) div = d; else if (parseTime(c) && /^\s*[\d:]+\s*(am|pm)?\s*$/i.test(c)) rowTime = parseTime(c); }
      });
      if (!div && partial && level) { div = { ...partial, grade: level }; level = null; }
      // A header-mode row whose only cell is really a division heading.
      if (!div && row.filter(Boolean).length === 1) {
        const h = parseHeading(row.find(Boolean)); if (h) { setHeading(h); return; }
      }
      ppl = names.map((n, i) => ({ name: n, gender: i === 0 ? gender : null, level: i === 0 ? level : null }));
    } else {
      const cells = row.filter(Boolean);
      const full = cells.join(" ");
      const tm = full.match(TEAM_PREFIX);
      // A heading written as a sentence: "Class c2 mixed doubles call time 7am:".
      if (!tm && !cells.some(c => { const d = parseDivision(c); return d && d.grade; })) {
        const h = parseHeading(full); if (h) { setHeading(h); return; }
      }
      const rest = [];
      cells.forEach((c, ci) => {
        if (ci === 0 && tm) { c = c.replace(TEAM_PREFIX, ""); if (!c) return; }
        const d = parseDivision(c);
        if (d && d.grade) { div = d; return; }
        if (d && !d.grade) { partial = d; return; }
        if (partial && !div && isGradeOnly(c)) { div = { ...partial, grade: c.replace(" ", "").toUpperCase() }; return; }
        if (/^(team|pair)\s*#?\s*\w{1,4}$/i.test(c)) { team = c.replace(/^(team|pair)\s*#?\s*/i, ""); return; }
        if (/^\d{1,3}\.?$/.test(c)) return; // row numbers
        if (/^\d{1,2}(:\d{2})?\s*(am|pm)$|^\d{1,2}:\d{2}$/i.test(c)) { rowTime = parseTime(c); return; }
        rest.push(c.replace(/^\s*([A-Za-z'-]+),\s*([A-Za-z'-]+)\s*$/, "$2 $1")); // quoted "Concepcion, Aira"
      });
      if (tm) team = tm[1];
      ppl = parsePeople(rest.join(" | "));
      if (rest.some(c => parsePeople(c).length > 1)) source = "cell";
      if (div && !ppl.length) { setHeading({ ...div, callTime: rowTime }); return; } // heading row
    }
    if (!ppl.length) return;
    const use = div || heading;
    const keys = ppl.map(p => person(p.name, p)).filter(Boolean);
    if (!use) { orphans.push(...keys.map(k => people[k].raw)); return; }
    const g = groupFor(use);
    if (rowTime && !g.callTime) g.callTime = rowTime;
    keys.forEach(k => { people[k].cats.add(use.category); if (use.grade) people[k].grades.add(use.grade); });
    if (use.discipline === "singles") { keys.forEach(k => g.singles.push(k)); return; }
    if (keys.length >= 2) {
      for (let i = 0; i + 1 < keys.length; i += 2) g.pairs.push({ keys: [keys[i], keys[i + 1]], source, line });
      if (keys.length % 2) g.singles.push(keys[keys.length - 1]);
    } else if (team != null) {
      const b = g.teamBuckets.get(team) || []; b.push(keys[0]); g.teamBuckets.set(team, b);
    } else g.singles.push(keys[0]);
  });

  // Settle "class b"-style headings: the most common matching level among the players
  // (their notes in the file, else their roster level), else the letter's lower grade.
  const settled = new Map();
  [...groups.values()].sort((a, b) => a.order - b.order).forEach(g => {
    if (!g.grade) {
      const keys = [...g.pairs.flatMap(p => p.keys), ...g.singles, ...[...g.teamBuckets.values()].flat()];
      const tally = {};
      keys.forEach(k => {
        const p = people[k];
        const lv = p.level || (p.match.id && opts.gradeOf ? opts.gradeOf(p.match.id) : null);
        if (lv && lv[0] === g.letter) tally[lv] = (tally[lv] || 0) + 1;
      });
      const best = Object.entries(tally).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? 1 : -1))[0];
      g.grade = best ? best[0] : `${g.letter}2`;
      g.gradeGuess = true;
      keys.forEach(k => people[k].grades.add(g.grade));
      g.key = divKey(g);
    }
    const prev = settled.get(g.key);
    if (!prev) { settled.set(g.key, g); return; }
    prev.pairs.push(...g.pairs); prev.singles.push(...g.singles);
    g.teamBuckets.forEach((b, t) => prev.teamBuckets.set(t + "#" + g.order, b));
    prev.callTime = prev.callTime || g.callTime;
  });

  const outGroups = [...settled.values()].filter(g => g.pairs.length || g.singles.length || g.teamBuckets.size).map(g => {
    const teams = [], seen = new Set(), loose = [];
    const base = { key: g.key, category: g.category, discipline: g.discipline, grade: g.grade, callTime: g.callTime || null, gradeGuess: !!g.gradeGuess, letter: g.letter };
    const add = (keys, source) => {
      const k = keys.slice().sort().join("+");
      if (seen.has(k) || keys[0] === keys[1]) return;
      seen.add(k); teams.push({ names: keys, source, flag: null });
    };
    if (g.discipline === "singles") {
      [...new Set(g.singles)].forEach(k => teams.push({ names: [k], source: "row", flag: null }));
      return { ...base, teams, loose };
    }
    g.pairs.forEach(p => add(p.keys, p.source));
    g.teamBuckets.forEach(b => { if (b.length === 2) add(b, "team"); else loose.push(...b); });
    // A player named in two different teams of the same division — the partners don't agree.
    const count = {};
    teams.forEach(t => t.names.forEach(n => { count[n] = (count[n] || 0) + 1; }));
    teams.forEach(t => { if (t.names.some(n => count[n] > 1)) t.flag = "conflict"; });
    // Names on their own: skip anyone already in a team, then guess pairs from neighbouring rows.
    const inTeam = new Set(teams.flatMap(t => t.names));
    const solo = [...new Set(g.singles)].filter(k => !inTeam.has(k) && !loose.includes(k));
    for (let i = 0; i + 1 < solo.length; i += 2) teams.push({ names: [solo[i], solo[i + 1]], source: "guess", flag: null });
    if (solo.length % 2) loose.push(solo[solo.length - 1]);
    return { ...base, teams, loose: [...new Set(loose)] };
  });
  return { groups: outGroups, people, orphans: [...new Set(orphans)], rows: body.length };
}

// Gender rules for a team: returns null when fine, else { msg, moveTo? }.
// genders: array of "f" | "m" | null (unknown genders never raise an issue).
export function teamIssue(category, discipline, genders) {
  const f = genders.filter(g => g === "f").length, m = genders.filter(g => g === "m").length;
  if (category === "mixed" && discipline === "doubles") {
    if (f === 2) return { msg: "2 women in mixed", moveTo: "womens" };
    if (m === 2) return { msg: "2 men in mixed", moveTo: "mens" };
  }
  if (category === "womens" && m) return { msg: m === genders.length ? "men in a women's division" : "a man in a women's division", moveTo: m === genders.length ? "mens" : (discipline === "doubles" ? "mixed" : null) };
  if (category === "mens" && f) return { msg: f === genders.length ? "women in a men's division" : "a woman in a men's division", moveTo: f === genders.length ? "womens" : (discipline === "doubles" ? "mixed" : null) };
  return null;
}
