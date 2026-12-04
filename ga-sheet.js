// Reads the league's GA list Google Sheet (content.json "gaSheet": { id, gid }) and
// writes data/ga_list.json, which build.js uses for the GA List page. Runs in the
// GitHub Actions build before build.js. The sheet must be viewable by anyone with
// the link. If it can't be read or doesn't look right, nothing is written and the
// page keeps the copy in content.json "gaList".
const fs = require('fs');
const path = require('path');

const OUT = path.join(__dirname, 'data', 'ga_list.json');

// CSV -> rows of cells (handles quotes, commas and newlines inside quotes).
function parseCsv(text) {
  const rows = [];
  let row = [], cell = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) {
      if (ch === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (ch === '"') q = false;
      else cell += ch;
    } else if (ch === '"') q = true;
    else if (ch === ',') { row.push(cell); cell = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(cell); rows.push(row); row = []; cell = '';
    } else cell += ch;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows.map(r => r.map(c => c.trim()));
}

// The sheet is in capitals: "ALL SHORT BARREL" -> "All Short Barrel", keeping
// names and abbreviations ("HAN 86", "IOTA-O", "SND", "9MM") as they are.
const KEEP = new Set(['AR', "AR'S", 'ARS', 'SMG', 'SND', 'DDOS', 'CDL', 'HAN', 'VEL', 'ZLR', 'SZ', 'FSS', 'IOTA-O', 'EST', 'HP', 'ISO', 'AJCL', 'MW4']);
const FIX = { SMGS: 'SMGs', BLACKCELL: 'BlackCell' };
function nice(s) {
  return String(s || '').replace(/\s+/g, ' ').trim().split(' ').map(w => {
    const bare = w.replace(/^[(]|[).,:]$/g, '');
    if (FIX[bare.toUpperCase()]) return w.replace(bare, FIX[bare.toUpperCase()]);
    if (KEEP.has(bare.toUpperCase()) || /^\d+[A-Za-z]{0,3}$/.test(bare)) return w.toUpperCase().replace("AR'S", 'ARs');
    if (w !== w.toUpperCase()) return w; // already mixed case: leave it
    return w.toLowerCase().replace(/(^|[(\-/])([a-z])/g, (m, a, b) => a + b.toUpperCase());
  }).join(' ').replace(/\bAll\b/g, 'All').replace(/\(Snd Only\)/i, '(SND only)').replace(/\(Base Mag\)/i, '(Base Mag)');
}
const sentence = s => nice(s);
// Longer text in capitals -> normal sentence case (abbreviations and names kept).
function prose(s) {
  const t = String(s || '').replace(/\s+/g, ' ').trim();
  const out = t.split(' ').map(w => {
    const bare = w.replace(/^[(]|[).,:*]$/g, '').toUpperCase();
    if (FIX[bare]) return FIX[bare] + w.slice(bare.length);
    if (bare === "AR'S") return 'ARs' + w.slice(4);
    if (KEEP.has(bare) || /\d/.test(bare)) return w;
    return w === w.toUpperCase() ? w.toLowerCase() : w;
  }).join(' ');
  return out.charAt(0).toUpperCase() + out.slice(1);
}

const ATTACHMENT_TYPES = ['OPTIC', 'BARREL', 'MUZZLE', 'UNDERBARREL', 'MAGAZINE', 'AMMUNITION', 'REAR GRIP', 'STOCK', 'LASER', 'FIRE MODS'];
const isType = s => ATTACHMENT_TYPES.includes(String(s).toUpperCase());

function parseGa(rows) {
  const cell = (r, c) => ((rows[r] || [])[c] || '').trim();
  const find = (re, col) => { for (let r = 0; r < rows.length; r++) for (let c = 0; c < (rows[r] || []).length; c++) if ((col == null || c === col) && re.test(cell(r, c))) return { r, c }; return null; };

  const out = { updated: null, intro: [], weapons: [], loadout: [], exceptions: [], banned: [], changes: [] };
  const upd = find(/^last updated/i);
  if (upd) out.updated = cell(upd.r, upd.c).replace(/^last updated\s*/i, '').replace(/p\.m\./i, 'PM').replace(/a\.m\./i, 'AM');
  for (let r = 0; r < (upd ? upd.r : 3); r++) if (cell(r, 0)) out.intro.push(prose(cell(r, 0)).replace(/([^.])$/, '$1.'));

  // Weapon columns: a class header ("ASSAULT RIFLES", "SMGs", "PISTOL/MELEE") with its
  // weapons below, then attachment types ("OPTIC", "BARREL", ...) each with its list.
  const head = find(/^ASSAULT RIFLES$/i);
  if (!head) throw new Error('no "ASSAULT RIFLES" header');
  for (let c = head.c; cell(head.r, c); c++) {
    const w = { name: nice(cell(head.r, c)).replace(/^Smgs$/, 'SMGs').replace('Pistol/Melee', 'Pistol / Melee'), weapons: [], attachments: [] };
    let cur = null;
    for (let r = head.r + 1; r < rows.length; r++) {
      const v = cell(r, c);
      if (!v || /^-+$/.test(v)) { continue; }
      if (/^(\*|ALL AR'?S MUST|THE BELOW|EXCEPTIONS|RECENT CHANGES)/i.test(v)) break;
      if (isType(v)) { cur = [nice(v), []]; w.attachments.push(cur); continue; }
      if (cur) cur[1].push(nice(v)); else w.weapons.push(nice(v));
    }
    out.weapons.push(w);
  }

  // Equipment / perks: header rows ("FIELD UPGRADE, TACTICAL, ...", "PERK 1, PERK 2, ...")
  // with items below each header until the next header row or a gap.
  const loadoutHeads = [];
  const fu = find(/^FIELD UPGRADE$/i);
  if (fu) loadoutHeads.push(fu.r);
  const p1 = find(/^PERK 1$/i);
  if (p1) loadoutHeads.push(p1.r);
  const startCol = fu ? fu.c : p1 ? p1.c : 0;
  for (const hr of loadoutHeads) {
    for (let c = startCol; cell(hr, c); c++) {
      const items = [];
      for (let r = hr + 1; r < rows.length; r++) {
        const v = cell(r, c);
        if (!v || loadoutHeads.includes(r) || /^(PERK \d|THE BELOW|OPERATORS|EXCEPTIONS|RECENT CHANGES)/i.test(v)) break;
        items.push(nice(v));
      }
      out.loadout.push([nice(cell(hr, c)), items]);
    }
  }

  // Banned operators / skins: "OPERATORS" and "WEAPON SKINS" headers with lists below.
  const ops = find(/^OPERATORS$/i);
  if (ops) for (let c = ops.c; c < (rows[ops.r] || []).length; c++) {
    if (!cell(ops.r, c)) continue;
    const items = [];
    for (let r = ops.r + 1; r < rows.length && cell(r, c) && !/^(EXCEPTIONS|RECENT CHANGES)/i.test(cell(r, c)); r++) items.push(prose(cell(r, c)));
    out.banned.push([nice(cell(ops.r, c)), items]);
  }

  // Exceptions: lines under "Exceptions" until "Recent Changes".
  const ex = find(/^EXCEPTIONS$/i);
  if (ex) for (let r = ex.r + 1; r < rows.length && !/^RECENT CHANGES$/i.test(cell(r, ex.c)); r++) if (cell(r, ex.c)) out.exceptions.push(prose(cell(r, ex.c)).replace(/([^.])$/, '$1.'));

  // Recent changes: date + text rows under the first "Recent Changes", newest first.
  const rc = find(/^RECENT CHANGES$/i);
  if (rc) {
    for (let r = rc.r + 1; r < rows.length && cell(r, rc.c); r++) out.changes.push([cell(r, rc.c), sentence(cell(r, rc.c + 1))]);
    const t = d => { const m = /^(\d+)\/(\d+)(?:\/(\d+))?/.exec(d); return m ? (+(m[3] || 0)) * 10000 + +m[1] * 100 + +m[2] : 0; };
    const year = (out.changes.find(([d]) => /\/\d{4}$/.test(d)) || [''])[0].split('/')[2];
    out.changes = out.changes.map(([d, x]) => [/^\d+\/\d+$/.test(d) && year ? `${d}/${year}` : d, x]).sort((a, b) => t(b[0]) - t(a[0]));
  }

  if (!out.weapons.length || !out.weapons.some(w => w.weapons.length) || !out.loadout.length) throw new Error('sheet layout not recognised');
  return out;
}

async function main() {
  const content = JSON.parse(fs.readFileSync(path.join(__dirname, 'content.json'), 'utf8'));
  const sheet = content.gaSheet;
  if (!sheet || !sheet.id) return console.log('ga-sheet: no gaSheet in content.json');
  // The CSV download works only if viewers may download; the visualisation feed works
  // for any sheet shared as "anyone with the link" (headers=0: no header row guessing).
  const urls = [
    `https://docs.google.com/spreadsheets/d/${sheet.id}/export?format=csv&gid=${sheet.gid || 0}`,
    `https://docs.google.com/spreadsheets/d/${sheet.id}/gviz/tq?tqx=out:csv&headers=0&gid=${sheet.gid || 0}`,
  ];
  let text = null, last = '';
  for (const url of urls) {
    const res = await fetch(url, { redirect: 'follow' });
    const type = res.headers.get('content-type') || '';
    if (res.ok && /csv/i.test(type)) { text = await res.text(); break; }
    last = `${res.status} ${type.split(';')[0]}`;
  }
  if (text == null) throw new Error(`sheet not readable (${last}): it must be shared as "anyone with the link"`);
  const ga = parseGa(parseCsv(text));
  ga.source = content.gaList && content.gaList.source;
  ga.fetchedAt = Date.now();
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(ga, null, 2));
  console.log(`ga-sheet: ${ga.weapons.length} weapon classes, ${ga.loadout.length} loadout groups, ${ga.changes.length} changes (updated ${ga.updated})`);
}

if (require.main === module) main().catch(err => { console.log('ga-sheet: skipped -', err.message); });
module.exports = { parseCsv, parseGa };
