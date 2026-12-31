// ajcl-live: instant league data for the AJCL website.
//
//   PUT /league        (bot only, Authorization: Bearer <LIVE_SECRET>)  store + broadcast new data
//   GET /league.json   latest data, never cached
//   GET /ws            WebSocket: receives the full league JSON whenever it changes
//
// One Durable Object ("League") holds the data and the open WebSockets. It uses the
// WebSocket Hibernation API, so idle connections cost nothing on the free plan.

//   PUT /private       (bot only)  staff-only data: { staffIds, tickets, updatedAt }
//   GET /private/modmail  staff only: Authorization: Bearer <Discord access token>.
//                      The Worker asks Discord who the token belongs to and only
//                      answers if that user ID is in the bot's staff list.
//   POST /private/8s-winner  staff only (same check): { queue, match, winner: 'A'|'B' }
//                      queues a staff override; GET ?id= shows how it went.
//   POST /private/ticket-action  staff only: { op: 'reply' | 'claim', ticket: <channel id>, text }
//                      queues a ticket reply / claim for the bot; GET ?id= shows how it went.
//   GET  /private/actions        (bot only) pending staff actions
//   POST /private/actions/done   (bot only) { id, status, message }

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};
const MAX_BYTES = 1024 * 1024;
// Only the AJCL website may call the staff-only endpoint from a browser.
const PRIVATE_ORIGINS = ['https://averagejoescodleague.com', 'https://www.averagejoescodleague.com', 'https://cameronabrooks.github.io', 'http://localhost:3000'];
function privateCors(request) {
  const origin = request.headers.get('Origin') || '';
  return {
    'Access-Control-Allow-Origin': PRIVATE_ORIGINS.includes(origin) ? origin : PRIVATE_ORIGINS[0],
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type',
    'Vary': 'Origin',
    'Cache-Control': 'no-store',
  };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: url.pathname.startsWith('/private') ? privateCors(request) : CORS });
    }
    if (url.pathname === '/') return new Response('AJCL live data feed', { headers: { 'content-type': 'text/plain', ...CORS } });
    if (!['/league', '/league.json', '/ws', '/private', '/private/modmail', '/private/me', '/private/pb-action', '/private/8s-winner', '/private/8s-action', '/private/ticket-action', '/private/actions', '/private/actions/done'].includes(url.pathname)) return new Response('Not found', { status: 404, headers: CORS });
    const stub = env.LEAGUE.get(env.LEAGUE.idFromName('ajcl'));
    return stub.fetch(request);
  },
};

function timingSafeEqual(a, b) {
  const enc = new TextEncoder();
  const x = enc.encode(a), y = enc.encode(b);
  if (x.length !== y.length) return false;
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

// Same one-way member ID the bot puts in the league data (sha256("ajcl:<id>"), 20 hex).
async function memberHash(userId) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('ajcl:' + userId));
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('').slice(0, 20);
}

// Map results go straight onto the live data (the overlay updates at once) instead of
// waiting for the bot's next poll; the bot saves them and checks again when it gets
// there. Allowed here: the match's caster, staff, or a Team GM of either team.
function canMarkMap(data, match, hash) {
  if (match.caster && match.caster.hash === hash) return true;
  if ((data.staff || []).some(g => (g.members || []).some(m => m.hash === hash))) return true;
  const me = (data.members || {})[hash];
  return !!(me && (me.roles || []).includes('pickban') && (me.team === match.home || me.team === match.away));
}
function applyMapResult(data, action) {
  const m = (data.matches || []).find(x => x.key === action.match);
  if (!m) return false;
  const num = Number(action.map);
  if (!Number.isInteger(num) || num < 1 || num > 5) return false;
  const side = action.winner === 'A' ? m.sideA : action.winner === 'B' ? (m.sideA === 'away' ? 'home' : 'away') : null;
  const res = { ...(m.mapResults || {}) };
  if (side) res[num] = side; else delete res[num];
  if (Object.keys(res).length) m.mapResults = res; else delete m.mapResults;
  // Optional score of the map (action.scoreA = bot's Team A), stored home first.
  const sc = { ...(m.mapScores || {}) };
  const a = action.scoreA === '' || action.scoreA == null ? NaN : Number(action.scoreA), b = action.scoreB === '' || action.scoreB == null ? NaN : Number(action.scoreB);
  if (side && Number.isFinite(a) && Number.isFinite(b)) sc[num] = m.sideA === 'away' ? { home: b, away: a } : { home: a, away: b }; else delete sc[num];
  if (Object.keys(sc).length) m.mapScores = sc; else delete m.mapScores;
  return true;
}

export class League {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.tokenCache = new Map(); // sha256(token) -> { id, exp } so Discord isn't asked every poll
  }

  // Which Discord user owns this access token (null if invalid). Cached 5 minutes.
  async discordUserId(token) {
    const key = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token))))
      .map(b => b.toString(16).padStart(2, '0')).join('');
    const hit = this.tokenCache.get(key);
    if (hit && hit.exp > Date.now()) return hit.id;
    const res = await fetch('https://discord.com/api/v10/users/@me', { headers: { Authorization: `Bearer ${token}` } });
    const id = res.ok ? (await res.json()).id : null;
    this.tokenCache.set(key, { id, exp: Date.now() + 5 * 60 * 1000 });
    if (this.tokenCache.size > 500) this.tokenCache.delete(this.tokenCache.keys().next().value);
    return id;
  }

  // The staff member making this request, or a Response explaining why not.
  async staffUser(request, headers) {
    const token = (request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '').trim();
    if (!token) return new Response('{"error":"login required"}', { status: 401, headers });
    const userId = await this.discordUserId(token);
    if (!userId) return new Response('{"error":"login expired"}', { status: 401, headers });
    const text = await this.state.storage.get('private');
    const data = text ? JSON.parse(text) : { staffIds: [] };
    if (!data.staffIds.includes(userId)) return new Response('{"error":"staff only"}', { status: 403, headers });
    return userId;
  }

  isBot(request) {
    const auth = request.headers.get('Authorization') || '';
    return !!this.env.LIVE_SECRET && timingSafeEqual(auth, `Bearer ${this.env.LIVE_SECRET}`);
  }

  async fetch(request) {
    const url = new URL(request.url);

    // Picks/bans from the website. Any logged-in Discord user may send one; the bot
    // checks they're the team GM whose turn it is (or a Commissioner/MFIC).
    if (url.pathname === '/private/pb-action') {
      const headers = { ...privateCors(request), 'content-type': 'application/json; charset=utf-8' };
      const token = (request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '').trim();
      if (!token) return new Response('{"error":"login required"}', { status: 401, headers });
      const userId = await this.discordUserId(token);
      if (!userId) return new Response('{"error":"login expired"}', { status: 401, headers });
      const actions = (await this.state.storage.get('actions')) || [];
      if (request.method === 'GET') {
        const a = actions.find(x => x.id === url.searchParams.get('id') && x.by === userId);
        return new Response(JSON.stringify(a ? { status: a.status, message: a.message || '' } : { status: 'unknown' }), { headers });
      }
      if (request.method !== 'POST') return new Response('{"error":"method"}', { status: 405, headers });
      const text = await request.text();
      if (text.length > 9000) return new Response('{"error":"too large"}', { status: 413, headers });
      let body;
      try { body = JSON.parse(text); } catch { return new Response('{"error":"bad json"}', { status: 400, headers }); }
      // Match actions: picks/bans (sides, map), scheduling (propose, confirm, reschedule),
      // results (report) and staff fixes. The bot checks who may do each one.
      const OPS = ['sides', 'map', 'map_result', 'propose', 'confirm', 'reschedule', 'report', 'set_time', 'set_deadline', 'reset_pb', 'start_pb', 'cmd'];
      // 'cmd' = GM / staff / player roster tools; the bot runs the real Discord command.
      const CMDS = ['offer', 'drop', 'trade', 'esub', 'commoffer', 'commdrop', 'clearteamneeds', 'removesuspension',
        'trade_accept', 'trade_decline', 'offer_accept', 'offer_decline', 'esub_accept', 'esub_backout', 'announce'];
      const op = body && body.op, match = String((body && body.match) || (op === 'cmd' ? 'roster' : '')).slice(0, 120);
      if (!match || !OPS.includes(op)) return new Response('{"error":"bad request"}', { status: 400, headers });
      if (op === 'cmd' && !CMDS.includes(body.command)) return new Response('{"error":"unknown tool"}', { status: 400, headers });
      if (op === 'sides' && body.side !== 'a' && body.side !== 'b') return new Response('{"error":"bad side"}', { status: 400, headers });
      // One pending request per person at a time.
      // (Map results are exempt: a caster may mark several maps in a row.)
      if (op !== 'map_result' && actions.some(x => x.status === 'pending' && x.type === 'pb' && x.op !== 'map_result' && x.by === userId)) return new Response('{"error":"still working on your last choice"}', { status: 409, headers });
      const action = { id: crypto.randomUUID(), type: 'pb', op, match, by: userId, at: Date.now(), status: 'pending' };
      if (op === 'sides') action.side = body.side;
      else if (op === 'map') action.map = String(body.map || '').slice(0, 60);
      // Map result while the series is played: map number + winner (bot's Team A/B, or '' to clear).
      else if (op === 'map_result') { action.map = String(body.map || '').slice(0, 2); action.winner = body.winner === 'A' || body.winner === 'B' ? body.winner : ''; }
      for (const k of ['date', 'time', 'tz', 'scoreA', 'scoreB', 'forfeit', 'restart']) {
        if (body[k] != null) action[k] = typeof body[k] === 'boolean' ? body[k] : String(body[k]).slice(0, 40);
      }
      if (op === 'cmd') {
        action.command = body.command;
        const opts = JSON.stringify(body.options && typeof body.options === 'object' ? body.options : {});
        if (opts.length > (body.command === 'announce' ? 8000 : 1500)) return new Response('{"error":"too large"}', { status: 413, headers });
        action.options = opts;
      }
      // Map result: show it on the live data now (if this person may mark it).
      if (op === 'map_result') {
        try {
          const text = await this.state.storage.get('league');
          const data = text && JSON.parse(text);
          const m = data && (data.matches || []).find(x => x.key === match);
          if (m && canMarkMap(data, m, await memberHash(userId)) && applyMapResult(data, action)) {
            action.live = true;
            // Pages only redraw for newer data: 1 ms newer is enough, and stays older
            // than the bot's next publish (stamped with its own clock, seconds later).
            data.generatedAt = (Number(data.generatedAt) || 0) + 1;
            const out = JSON.stringify(data);
            await this.state.storage.put('league', out);
            for (const ws of this.state.getWebSockets()) { try { ws.send(out); } catch { /* client gone */ } }
          }
        } catch (err) { action.liveError = String(err && err.message || err).slice(0, 120); /* the bot still applies it */ }
      }
      actions.push(action);
      await this.state.storage.put('actions', actions.slice(-50));
      return new Response(JSON.stringify({ ok: true, id: action.id, ...(op === 'map_result' ? { live: !!action.live, liveError: action.liveError } : {}) }), { headers });
    }

    // Is the logged-in visitor staff? The website only shows staff tools on a yes.
    if (url.pathname === '/private/me' && request.method === 'GET') {
      const headers = { ...privateCors(request), 'content-type': 'application/json; charset=utf-8' };
      const who = await this.staffUser(request, headers);
      if (who instanceof Response) return who;
      return new Response('{"staff":true}', { headers });
    }

    // 8s staff tools (start/stop/lock queues, match controls, bans, ratings).
    // Same staff check; the bot validates each op again before doing anything.
    if (url.pathname === '/private/8s-action') {
      const headers = { ...privateCors(request), 'content-type': 'application/json; charset=utf-8' };
      const who = await this.staffUser(request, headers);
      if (who instanceof Response) return who;
      const actions = (await this.state.storage.get('actions')) || [];
      if (request.method === 'GET') {
        const a = actions.find(x => x.id === url.searchParams.get('id'));
        return new Response(JSON.stringify(a ? { status: a.status, message: a.message || '' } : { status: 'unknown' }), { headers });
      }
      if (request.method !== 'POST') return new Response('{"error":"method"}', { status: 405, headers });
      const text = await request.text();
      if (text.length > 2000) return new Response('{"error":"too large"}', { status: 413, headers });
      let body;
      try { body = JSON.parse(text); } catch { return new Response('{"error":"bad json"}', { status: 400, headers }); }
      const OPS = ['start', 'stop', 'lock', 'unlock', 'rename', 'testmode', 'clear', 'kick', 'add', 'remove', 'decide_method', 'decide_format', 'end_captain_vote',
        'random_captains', 'winner', 'cancel_match', 'post_result', 'sub', 'ban', 'unban', 'ban_check', 'view_stats', 'set_stats', 'add_stats', 'reset_player', 'reset_all'];
      if (!body || !OPS.includes(body.op)) return new Response('{"error":"unknown tool"}', { status: 400, headers });
      const action = { id: crypto.randomUUID(), type: '8s', by: who, at: Date.now(), status: 'pending' };
      for (const k of ['op', 'queue', 'player', 'substitute', 'name', 'winner', 'reason', 'duration', 'unit', 'mmr', 'wins', 'losses', 'streak', 'mmrOnly', 'confirm']) {
        if (body[k] != null) action[k] = typeof body[k] === 'boolean' ? body[k] : String(body[k]).slice(0, 300);
      }
      actions.push(action);
      await this.state.storage.put('actions', actions.slice(-50));
      return new Response(JSON.stringify({ ok: true, id: action.id }), { headers });
    }

    // Ticket replies and claims from the website's staff ticket view. Staff only here;
    // the bot checks again that the sender is staff and the ticket still exists.
    if (url.pathname === '/private/ticket-action') {
      const headers = { ...privateCors(request), 'content-type': 'application/json; charset=utf-8' };
      const who = await this.staffUser(request, headers);
      if (who instanceof Response) return who;
      const actions = (await this.state.storage.get('actions')) || [];
      if (request.method === 'GET') {
        const a = actions.find(x => x.id === url.searchParams.get('id') && x.by === who);
        return new Response(JSON.stringify(a ? { status: a.status, message: a.message || '' } : { status: 'unknown' }), { headers });
      }
      if (request.method !== 'POST') return new Response('{"error":"method"}', { status: 405, headers });
      const text = await request.text();
      if (text.length > 6000) return new Response('{"error":"too large"}', { status: 413, headers });
      let body;
      try { body = JSON.parse(text); } catch { return new Response('{"error":"bad json"}', { status: 400, headers }); }
      const ticket = String((body && body.ticket) || '');
      if (!body || !['reply', 'claim'].includes(body.op) || !/^\d{15,22}$/.test(ticket)) return new Response('{"error":"bad request"}', { status: 400, headers });
      const reply = String(body.text || '').trim().slice(0, 1800);
      if (body.op === 'reply' && !reply) return new Response('{"error":"type a reply first"}', { status: 400, headers });
      // One reply at a time per person and ticket (a double click must not send twice).
      if (actions.some(x => x.status === 'pending' && x.type === 'ticket' && x.by === who && x.ticket === ticket)) return new Response('{"error":"still sending your last one"}', { status: 409, headers });
      const action = { id: crypto.randomUUID(), type: 'ticket', op: body.op, ticket, by: who, at: Date.now(), status: 'pending' };
      if (body.op === 'reply') action.text = reply;
      actions.push(action);
      await this.state.storage.put('actions', actions.slice(-50));
      return new Response(JSON.stringify({ ok: true, id: action.id }), { headers });
    }

    if (url.pathname === '/private/8s-winner') {
      const headers = { ...privateCors(request), 'content-type': 'application/json; charset=utf-8' };
      const who = await this.staffUser(request, headers);
      if (who instanceof Response) return who;
      const actions = (await this.state.storage.get('actions')) || [];
      if (request.method === 'GET') {
        const a = actions.find(x => x.id === url.searchParams.get('id'));
        return new Response(JSON.stringify(a ? { status: a.status, message: a.message || '' } : { status: 'unknown' }), { headers });
      }
      if (request.method !== 'POST') return new Response('{"error":"method"}', { status: 405, headers });
      let body;
      try { body = JSON.parse(await request.text()); } catch { return new Response('{"error":"bad json"}', { status: 400, headers }); }
      const queue = String(body.queue || '').slice(0, 100), match = Number(body.match), winner = body.winner;
      if (!queue || !Number.isInteger(match) || match < 1 || (winner !== 'A' && winner !== 'B')) return new Response('{"error":"bad request"}', { status: 400, headers });
      if (actions.some(x => x.status === 'pending' && x.queue === queue && x.match === match)) return new Response('{"error":"already sent, waiting for the bot"}', { status: 409, headers });
      const id = crypto.randomUUID();
      actions.push({ id, type: '8s-winner', queue, match, winner, by: who, at: Date.now(), status: 'pending' });
      await this.state.storage.put('actions', actions.slice(-50));
      return new Response(JSON.stringify({ ok: true, id }), { headers });
    }

    if (url.pathname === '/private/actions' && request.method === 'GET') {
      if (!this.isBot(request)) return new Response('Unauthorized', { status: 401 });
      const actions = (await this.state.storage.get('actions')) || [];
      // Drop stale ones (bot offline > 10 min) so an old click can't fire much later.
      const fresh = actions.filter(a => a.status !== 'pending' || Date.now() - a.at < 10 * 60 * 1000);
      for (const a of actions) if (a.status === 'pending' && !fresh.includes(a)) { a.status = 'expired'; a.message = 'The bot did not pick this up in time.'; fresh.push(a); }
      await this.state.storage.put('actions', fresh.slice(-50));
      return new Response(JSON.stringify({ actions: fresh.filter(a => a.status === 'pending') }), { headers: { 'content-type': 'application/json' } });
    }

    if (url.pathname === '/private/actions/done' && request.method === 'POST') {
      if (!this.isBot(request)) return new Response('Unauthorized', { status: 401 });
      let body;
      try { body = JSON.parse(await request.text()); } catch { return new Response('Invalid JSON', { status: 400 }); }
      const actions = (await this.state.storage.get('actions')) || [];
      const a = actions.find(x => x.id === body.id);
      if (a) { a.status = String(body.status || 'done').slice(0, 40); a.message = String(body.message || '').slice(0, 300); await this.state.storage.put('actions', actions); }
      return new Response('{"ok":true}', { headers: { 'content-type': 'application/json' } });
    }

    if (url.pathname === '/private' && request.method === 'PUT') {
      const auth = request.headers.get('Authorization') || '';
      if (!this.env.LIVE_SECRET || !timingSafeEqual(auth, `Bearer ${this.env.LIVE_SECRET}`)) return new Response('Unauthorized', { status: 401 });
      const text = await request.text();
      if (text.length > MAX_BYTES) return new Response('Too large', { status: 413 });
      let data;
      try { data = JSON.parse(text); } catch { return new Response('Invalid JSON', { status: 400 }); }
      if (!data || !Array.isArray(data.staffIds) || !Array.isArray(data.tickets)) return new Response('Invalid data', { status: 400 });
      await this.state.storage.put('private', text);
      return new Response('{"ok":true}', { headers: { 'content-type': 'application/json' } });
    }

    if (url.pathname === '/private/modmail' && request.method === 'GET') {
      const headers = { ...privateCors(request), 'content-type': 'application/json; charset=utf-8' };
      const token = (request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '').trim();
      if (!token) return new Response('{"error":"login required"}', { status: 401, headers });
      const userId = await this.discordUserId(token);
      if (!userId) return new Response('{"error":"login expired"}', { status: 401, headers });
      const text = await this.state.storage.get('private');
      const data = text ? JSON.parse(text) : { staffIds: [], tickets: [] };
      if (!data.staffIds.includes(userId)) return new Response('{"error":"staff only"}', { status: 403, headers });
      return new Response(JSON.stringify({ tickets: data.tickets, updatedAt: data.updatedAt || null }), { headers });
    }

    if (url.pathname === '/league' && request.method === 'PUT') {
      const auth = request.headers.get('Authorization') || '';
      if (!this.env.LIVE_SECRET || !timingSafeEqual(auth, `Bearer ${this.env.LIVE_SECRET}`)) {
        return new Response('Unauthorized', { status: 401 });
      }
      const text = await request.text();
      if (text.length > MAX_BYTES) return new Response('Too large', { status: 413 });
      let data;
      try { data = JSON.parse(text); } catch { return new Response('Invalid JSON', { status: 400 }); }
      if (!data || !Array.isArray(data.teams) || !Array.isArray(data.matches)) return new Response('Invalid league data', { status: 400 });
      // Map results the bot hasn't got to yet stay on (so a logo shown at once doesn't
      // blink off when the bot publishes something else first).
      let out = text;
      const pending = ((await this.state.storage.get('actions')) || []).filter(a => a.op === 'map_result' && a.live && a.status === 'pending').sort((a, b) => a.at - b.at);
      if (pending.length) { pending.forEach(a => applyMapResult(data, a)); out = JSON.stringify(data); }
      await this.state.storage.put('league', out);
      for (const ws of this.state.getWebSockets()) {
        try { ws.send(out); } catch { /* client gone */ }
      }
      return new Response(JSON.stringify({ ok: true, clients: this.state.getWebSockets().length }), { headers: { 'content-type': 'application/json' } });
    }

    if (url.pathname === '/league.json' && request.method === 'GET') {
      const text = await this.state.storage.get('league');
      if (!text) return new Response('No data yet', { status: 404, headers: { ...CORS, 'Cache-Control': 'no-store' } });
      return new Response(text, { headers: { ...CORS, 'content-type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } });
    }

    if (url.pathname === '/ws') {
      if (request.headers.get('Upgrade') !== 'websocket') return new Response('Expected WebSocket', { status: 426, headers: CORS });
      const { 0: client, 1: server } = new WebSocketPair();
      this.state.acceptWebSocket(server);
      return new Response(null, { status: 101, webSocket: client });
    }

    return new Response('Not found', { status: 404, headers: CORS });
  }

  // Clients never need to send anything; ignore any messages (pings are handled by the runtime).
  async webSocketMessage() {}
  async webSocketClose(ws, code) { try { ws.close(code, 'bye'); } catch {} }
  async webSocketError() {}
}
