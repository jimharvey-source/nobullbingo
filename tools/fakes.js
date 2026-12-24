// Stand-ins for the services the game talks to, so tests send nothing and touch no real data.
const crypto = require("crypto");

/* Mailchimp: one audience with an "Email" marketing permission, as the real one has. */
function fakeMailchimp() {
  const mc = { members: {}, calls: [], fail: {}, confirmations: [] };
  const json = (status, data) => new Response(data ? JSON.stringify(data) : null, { status, headers: { "Content-Type": "application/json" } });
  mc.hash = email => crypto.createHash("md5").update(email.toLowerCase()).digest("hex");
  mc.add = (email, status) => (mc.members[mc.hash(email)] = { email_address: email, status, tags: [], marketing_permissions: [{ marketing_permission_id: "p1", text: "Email", enabled: false }] });
  mc.fetch = async (url, opts) => {
    const u = new URL(url), [, id, sub] = u.pathname.match(/members\/([0-9a-f]{32})(\/tags)?$/) || [];
    const body = opts.body ? JSON.parse(opts.body) : null;
    mc.calls.push({ method: opts.method, url, body, auth: opts.headers.Authorization });
    if (mc.fail[opts.method] === "network") throw new TypeError("fetch failed");
    if (mc.fail[opts.method]) return json(mc.fail[opts.method], { title: "Invalid Resource", detail: "x looks fake" });
    const m = mc.members[id];
    if (opts.method === "GET") return m ? json(200, m) : json(404, { title: "Resource Not Found" });
    if (opts.method === "PUT") {
      const now = m || mc.add(body.email_address, body.status_if_new);
      now.status = m ? body.status : body.status_if_new;
      if (now.status === "pending") mc.confirmations.push(now.email_address);
      return json(200, now);
    }
    if (opts.method === "POST" && sub) {
      for (const t of body.tags) if (t.status === "active" && !m.tags.includes(t.name)) m.tags.push(t.name);
      return new Response(null, { status: 204 });
    }
    if (opts.method === "PATCH") {
      for (const p of body.marketing_permissions) m.marketing_permissions.find(x => x.marketing_permission_id === p.marketing_permission_id).enabled = p.enabled;
      return json(200, m);
    }
    throw new Error("fake Mailchimp has no answer for " + opts.method + " " + url);
  };
  return mc;
}

/* The game's database functions, with the same rules as the live ones (read from Supabase on 24 December 2026). */
function fakeDatabase(packs) {
  const events = {}, players = {};
  const now = () => new Date().toISOString();
  const fail = m => { throw new Error(m); };
  const of = code => Object.values(players).filter(p => p.code === code);
  const fns = {
    create_event({ p_pack, p_words }) {
      if (!packs[p_pack]) fail("bad pack");
      if (![12, 15].includes(p_words.length)) fail("need 12 words");
      const abc = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
      const code = p_pack + "-" + Array.from({ length: 4 }, () => abc[Math.floor(Math.random() * abc.length)]).join("");
      events[code] = { code, pack: p_pack, words: p_words, host_token: crypto.randomUUID(), started_at: null, ended_at: null };
      return { code, host_token: events[code].host_token };
    },
    join_event({ p_code, p_nick, p_speaker }) {
      const e = events[p_code.toUpperCase()] || fail("no such game");
      if (e.ended_at) fail("game closed");
      if (of(e.code).length >= 50) fail("game full");
      const base = p_nick.trim().replace(/\s+/g, " ").slice(0, 20) || "Player";
      let nick = base, n = 1;
      while (of(e.code).some(p => p.nick.toLowerCase() === nick.toLowerCase())) nick = base.slice(0, 17) + " " + ++n;
      const id = crypto.randomUUID();
      const p = players[id] = { id, code: e.code, token: crypto.randomUUID(), nick, is_speaker: !!p_speaker && !of(e.code).some(x => x.is_speaker), picks: [], ticked: [], lines: 0, full_ms: null, need: null };
      return { player_id: id, token: p.token, nick, is_speaker: p.is_speaker, pack: e.pack, words: e.words, started_at: e.started_at, ended_at: e.ended_at, server_now: now() };
    },
    set_picks({ p_id, p_token, p_picks }) {
      const p = players[p_id]; if (!p || p.token !== p_token) fail("not allowed");
      const e = events[p.code];
      if (p.is_speaker) fail("speaker has no card");
      if (e.ended_at) fail("game closed");
      if (e.started_at && (p.picks.length === 4 || p.ticked.length)) fail("picks locked");
      if (p_picks.length !== 4 || new Set(p_picks).size !== 4) fail("need 4 picks");
      if (p_picks.some(w => e.words.includes(w) || !(w === "be brief" || packs[e.pack].includes(w)))) fail("bad pick");
      p.picks = p_picks; return { ok: true, picks: p_picks };
    },
    start_event({ p_code, p_host_token }) {
      const e = events[p_code]; if (!e || e.host_token !== p_host_token || e.ended_at) fail("not allowed");
      e.started_at = e.started_at || now(); return { started_at: e.started_at, server_now: now() };
    },
    end_event({ p_code, p_host_token }) {
      const e = events[p_code]; if (!e || e.host_token !== p_host_token) fail("not allowed");
      e.ended_at = e.ended_at || now(); return { ended_at: e.ended_at };
    },
    update_player({ p_id, p_token, p_ticked, p_lines, p_full_ms, p_need }) {
      const p = players[p_id]; if (!p || p.token !== p_token) fail("not allowed");
      const e = events[p.code]; if (!e.started_at || e.ended_at) return { ok: false };
      const all = e.words.concat(p.picks);
      p.ticked = [...new Set(p_ticked)].filter(w => all.includes(w));
      p.lines = p_lines; p.need = all.includes(p_need) ? p_need : null;
      if (all.length >= 15 && p.ticked.length === all.length && p_full_ms != null && p.full_ms == null) {
        p.full_ms = p_full_ms; e.ended_at = now(); return { ok: true, won: true };
      }
      return { ok: true };
    },
    get_board({ p_code }) {
      const e = events[p_code.toUpperCase()]; if (!e) return null;
      const hits = p => p.ticked.filter(w => p.picks.includes(w)).length, counts = {};
      for (const p of of(e.code)) for (const w of p.ticked) if (e.words.includes(w)) counts[w] = (counts[w] || 0) + 1;
      const list = of(e.code).sort((a, b) => (a.full_ms == null) - (b.full_ms == null) || a.full_ms - b.full_ms || b.lines - a.lines || b.ticked.length - a.ticked.length || hits(b) - hits(a));
      return { code: e.code, pack: e.pack, started_at: e.started_at, ended_at: e.ended_at, server_now: now(), word_counts: counts,
        players: list.map(p => ({ nick: p.nick, is_speaker: p.is_speaker, count: p.ticked.length, size: e.words.length === 12 ? 16 : 15, picked: p.picks.length === 4, picks_hit: hits(p), lines: p.lines, full_ms: p.full_ms, need: p.need })) };
    }
  };
  return (fn, args) => fns[fn](args);
}

module.exports = { fakeMailchimp, fakeDatabase };
