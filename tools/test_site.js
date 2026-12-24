// Run: node tools/test_site.js      Add --shots <folder> to save screenshots.
// Mailchimp and Supabase are stand-ins here. A pass says nothing about the live accounts.
const path = require("path"), fs = require("fs");
const { chromium } = require("playwright");
const { fakeMailchimp, fakeDatabase } = require("./fakes.js");
const serve = require("./serve.js");

const shots = process.argv.includes("--shots") ? process.argv[process.argv.indexOf("--shots") + 1] : null;
const KEY = "0123456789abcdef".repeat(2) + "-us5";
let passed = 0; const failed = [];
const ok = (name, yes, saw) => { if (yes) passed++; else { failed.push(name); console.log("FAIL", name, saw === undefined ? "" : "saw: " + JSON.stringify(saw)); } };
const same = (name, a, b) => ok(name, JSON.stringify(a) === JSON.stringify(b), a);

const realFetch = global.fetch, realError = console.error;
let mc, logs = [];
function reset() {
  mc = fakeMailchimp(); logs = []; process.env.MAILCHIMP_API_KEY = KEY;
  global.fetch = (u, o) => String(u).includes("api.mailchimp.com") ? mc.fetch(u, o) : realFetch(u, o);
  console.error = (...a) => logs.push(a.join(" "));
}

async function functionTests(url) {
  const post = async (body, headers = { Origin: url }) => {
    const r = await realFetch(url + "/api/signup", { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) });
    return { status: r.status, ...(await r.json()) };
  };
  const member = e => mc.members[mc.hash(e)];

  reset();
  same("new address: accepted", await post({ email: "New.Player@Example.com" }), { status: 200, ok: true });
  same("new address: pending until confirmed", member("new.player@example.com").status, "pending");
  same("new address: confirmation asked for", mc.confirmations, ["New.Player@Example.com"]);
  same("new address: player tag only", member("new.player@example.com").tags, ["no-bull-bingo"]);
  ok("new address: email permission on", member("new.player@example.com").marketing_permissions[0].enabled);
  ok("goes to the right audience on us5", mc.calls.every(c => c.url.startsWith("https://us5.api.mailchimp.com/3.0/lists/7ed36e13c8/members/")));
  ok("required names are skipped", mc.calls.find(c => c.method === "PUT").url.includes("skip_merge_validation=true"));
  same("nothing logged when all is well", logs, []);

  reset(); await post({ email: "host@example.com", host: true });
  same("host: both tags", member("host@example.com").tags, ["no-bull-bingo", "no-bull-bingo-host"]);

  reset(); mc.add("old@example.com", "subscribed");
  same("already on the list: same answer as a new address", await post({ email: "old@example.com" }), { status: 200, ok: true });
  same("already on the list: stays subscribed", member("old@example.com").status, "subscribed");
  same("already on the list: tagged", member("old@example.com").tags, ["no-bull-bingo"]);
  same("already on the list: no confirmation", mc.confirmations, []);

  for (const was of ["unsubscribed", "archived", "pending"]) {
    reset(); mc.add("back@example.com", was); await post({ email: "back@example.com" });
    same(was + ": has to confirm", member("back@example.com").status, "pending");
  }

  reset();
  for (const bad of ["", "nope", "a@b", "a b@c.com", "a@b..com", "x".repeat(250) + "@a.com", 7, null]) same("bad address refused: " + String(bad).slice(0, 12), (await post({ email: bad })).status, 400);
  same("broken JSON refused", (await post("{")).status, 400);
  same("robot trap refused", (await post({ email: "bot@example.com", website: "x" })).status, 400);
  same("another site refused", (await post({ email: "a@example.com" }, { Origin: "https://evil.example" })).status, 403);
  same("no origin refused", (await post({ email: "a@example.com" }, {})).status, 403);
  same("GET refused", (await realFetch(url + "/api/signup")).status, 405);
  same("none of those reached Mailchimp", mc.calls.length, 0);

  reset(); delete process.env.MAILCHIMP_API_KEY;
  same("no key: says it failed", (await post({ email: "a@example.com" })).status, 503);
  ok("no key: logged", logs.join().includes("MAILCHIMP_API_KEY"));
  for (const [what, method, code, status] of [["wrong key", "GET", 401, 502], ["Mailchimp unreachable", "GET", "network", 502], ["Mailchimp down on write", "PUT", 500, 502], ["address refused by Mailchimp", "PUT", 400, 400]]) {
    reset(); mc.fail[method] = code;
    const r = await post({ email: "secret@example.com" });
    ok(what + ": never reported as a success", r.status === status && r.ok === false, r);
    ok(what + ": logged without the address or key", logs.length === 1 && !/secret|0123456789abcdef/.test(logs.join()), logs);
  }
  reset(); mc.fail.POST = 500;
  same("tags fail: sign-up still stands", (await post({ email: "a@example.com" })).status, 200);
  ok("tags fail: logged", logs.join().includes("tags failed"), logs);
  reset(); mc.add("a@example.com", "pending").marketing_permissions = [];
  await post({ email: "a@example.com" });
  ok("no Email permission on the audience: logged", logs.join().includes("no Email marketing permission"), logs);
}

async function pageTests(url) {
  const browser = await chromium.launch();
  const errors = [];
  async function phone(db, opts = {}) {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, reducedMotion: "reduce", ...opts });
    await ctx.route(u => u.origin !== url && !(shots && /fonts\.g/.test(u.host)), r => r.abort());
    await ctx.route("**/_vercel/**", r => r.fulfill({ body: "" }));
    const page = await ctx.newPage();
    page.on("pageerror", e => errors.push(e.message));
    if (db) { await page.exposeFunction("nbbFake", (fn, args) => { try { return { v: db(fn, args) }; } catch (e) { return { e: e.message }; } });
      await page.addInitScript(() => { window.NBB_FAKE = async (fn, args) => { const r = await window.nbbFake(fn, args); if (r.e) throw new Error(r.e); return r.v; }; }); }
    await page.goto(url + "/");
    return page;
  }
  const shot = async (page, sel, name) => { if (shots) { fs.mkdirSync(shots, { recursive: true }); await page.locator(sel).screenshot({ path: path.join(shots, name + ".png") }); } };
  const wide = p => p.evaluate(() => document.documentElement.scrollWidth > innerWidth);

  /* sign-up form */
  reset();
  let p = await phone(null, { deviceScaleFactor: shots ? 2 : 1 });
  ok("home: sign-up shows", await p.locator("#signupHome form").isVisible());
  ok("home: no sideways scroll", !(await wide(p)));
  await shot(p, "#signupHome", "signup-home");
  await p.fill("#signupHomeIn", "nope"); await p.press("#signupHomeIn", "Enter");
  ok("bad address: told so", (await p.textContent("#signupHomeErr")).includes("doesn't look right"));
  same("bad address: nothing sent", mc.calls.length, 0);
  await shot(p, "#signupHome", "signup-error");
  mc.fail.GET = 500;
  await p.fill("#signupHomeIn", "me@example.com"); await p.click("#signupHome button");
  await p.waitForFunction(() => document.querySelector("#signupHomeErr").textContent);
  ok("list down: told so, form stays", (await p.textContent("#signupHomeErr")).includes("can't reach the list") && await p.inputValue("#signupHomeIn") === "me@example.com");
  mc.fail = {};
  await p.route("**/api/signup", r => r.abort());
  await p.click("#signupHome button"); await p.waitForFunction(() => /No connection/.test(document.querySelector("#signupHomeErr").textContent));
  ok("offline: told so", true);
  await p.unroute("**/api/signup");
  await p.click("#signupHome button"); await p.waitForSelector("#signupHome [data-resign]");
  ok("sent: check your inbox, with the address", /Check your inbox.*me@example\.com/s.test(await p.textContent("#signupHome")));
  same("sent: on the list as pending", mc.members[mc.hash("me@example.com")].status, "pending");
  await shot(p, "#signupHome", "signup-sent");
  await p.click("[data-resign]");
  ok("wrong address: the form comes back", await p.locator("#signupHome form").isVisible());
  await p.fill("#signupHomeIn", "me2@example.com"); await p.click("#signupHome button"); await p.waitForSelector("#signupHome [data-resign]");
  await p.reload();
  ok("next visit: the game stops asking", !(await p.locator("#signupHome").isVisible()));

  /* solo game */
  reset(); p = await phone(null, { deviceScaleFactor: shots ? 2 : 1 });
  await p.click("#v-home [data-go=setup]");
  same("solo: five packs", await p.locator("#packs .chip").count(), 5);
  await p.click("[data-pack=AI]");
  await p.click("#ownBox summary"); await p.fill("#ownIn", "my phrase"); await p.click("#ownAdd");
  ok("solo: own word is on the card", (await p.textContent("#preview")).includes("my phrase"));
  await p.click("#start");
  const words = await p.locator("#board .sq").allTextContents();
  ok("solo: 16 squares, all different, free square first", words.length === 16 && new Set(words).size === 16 && words[0] === "be brief", words);
  await p.click("#bossBtn"); ok("solo: hide my card", await p.locator("#boss").isVisible()); await p.click("#boss");
  for (const i of [1, 2, 3]) await p.click(`#board [data-i="${i}"]`);
  ok("solo: a line is called", (await p.textContent("#callBox")).includes("Line!"));
  for (let i = 4; i < 16; i++) await p.click(`#board [data-i="${i}"]`);
  await p.waitForSelector("#v-result:not([hidden])");
  same("solo: full house", await p.textContent("#rTitle"), "Full house");
  same("solo: a plainer line for every word", await p.locator("#rSwaps li").count(), 15);
  ok("results: sign-up shows", await p.locator("#signupResult form").isVisible());
  ok("results: no sideways scroll", !(await wide(p)));
  if (shots) await p.screenshot({ path: path.join(shots, "results-page.png"), fullPage: true });
  await p.fill("#signupResultIn", "solo@example.com"); await p.click("#signupResult button"); await p.waitForSelector("#signupResult [data-resign]");
  same("solo player: no host tag", mc.members[mc.hash("solo@example.com")].tags, ["no-bull-bingo"]);
  await p.click("#again"); ok("solo: play again", await p.locator("#v-setup").isVisible());
  await p.click("#homeBtn"); await p.click("#v-home [data-go=clean]");
  await p.fill("#draft", "We will leverage synergy."); await p.click("#checkBtn");
  ok("clean card test: two squares lit", (await p.textContent("#cleanOut")).includes("2 squares lit"));

  /* multiplayer: host, friend and speaker */
  reset();
  const html = fs.readFileSync(path.join(__dirname, "..", "index.html"), "utf8"), packs = {};
  for (const m of html.matchAll(/^([A-Z]{2}):\{name:"[^"]*",words:(\[.*?\])\}/gm)) packs[m[1]] = JSON.parse(m[2]);
  same("five packs read from the page", Object.keys(packs).length, 5);
  ok("pack words are one or two words", Object.values(packs).flat().every(w => w.split(" ").length <= 2));
  const db = fakeDatabase(packs);
  const host = await phone(db), friend = await phone(db), speaker = await phone(db);
  await host.click("#v-home [data-go=host] >> nth=0"); await host.fill("#hostNick", "Hana"); await host.click("#hostCreate");
  await host.waitForSelector("#v-lobby:not([hidden])");
  const code = await host.textContent("#lobbyCode");
  for (const [pg, nick, spk] of [[friend, "Femi", false], [speaker, "Sam", true]]) {
    await pg.goto(url + "/#" + code); await pg.waitForSelector("#joinPanel:visible");
    same(nick + ": the invite fills in the code", await pg.inputValue("#joinCode"), code);
    await pg.fill("#joinNick", nick); if (spk) await pg.check("#joinSpeaker");
    await pg.click("#joinBtn"); await pg.waitForSelector("#v-lobby:not([hidden])");
  }
  for (let i = 0; i < 4; i++) await friend.locator("#lobbyPick [aria-pressed=false]").first().click();
  await friend.waitForFunction(() => /Your 4 words are in/.test(document.querySelector("#pickMsg").textContent));
  ok("speaker: no words to choose", !(await speaker.locator("#pickBox").isVisible()));
  await host.click("#lobbyStart");
  for (const pg of [host, friend, speaker]) await pg.waitForSelector("#v-play:not([hidden])");
  ok("everyone starts together", true);
  const cards = [await host.locator("#board .sq").allTextContents(), await friend.locator("#board .sq").allTextContents()];
  ok("players: 16 squares each, 12 shared", cards.every(c => new Set(c).size === 16) && cards[0].filter(w => cards[1].includes(w)).length >= 12, cards);
  ok("speaker: the race, no card", await speaker.locator("#speakerView").isVisible() && !(await speaker.locator("#board").isVisible()));
  for (let i = 0; i < 16; i++) await friend.click(`#board [data-i="${i}"]`);
  for (const pg of [host, friend, speaker]) { await pg.waitForSelector("#v-result:not([hidden])"); await pg.waitForSelector("#winner:visible"); }
  ok("first full house ends it for everyone", (await host.textContent("#winner")).includes("Femi has won"), await host.textContent("#winner"));
  await host.fill("#signupResultIn", "hana@example.com"); await host.click("#signupResult button"); await host.waitForSelector("#signupResult [data-resign]");
  same("host at the results: host tag", mc.members[mc.hash("hana@example.com")].tags, ["no-bull-bingo", "no-bull-bingo-host"]);
  await friend.fill("#signupResultIn", "femi@example.com"); await friend.click("#signupResult button"); await friend.waitForSelector("#signupResult [data-resign]");
  same("friend at the results: no host tag", mc.members[mc.hash("femi@example.com")].tags, ["no-bull-bingo"]);

  /* the other pages, dark mode, small phone */
  p = await phone(null, { colorScheme: "dark", viewport: { width: 320, height: 640 }, deviceScaleFactor: shots ? 2 : 1 });
  ok("small phone: no sideways scroll", !(await wide(p)));
  await shot(p, "#signupHome", "signup-dark-small");
  await p.click("#signupHome a"); await p.waitForURL("**/privacy.html#newsletter");
  const priv = await p.textContent("body");
  ok("privacy page: covers the newsletter", /Mailchimp/.test(priv) && await p.locator("#newsletter").isVisible());
  ok("privacy page: no contractions", !/\b\w+(n't|'re|'ll|'ve)\b/.test(priv));
  ok("privacy page: no sideways scroll", !(await wide(p)));
  if (shots) await p.screenshot({ path: path.join(shots, "privacy.png"), fullPage: true });
  await p.goto(url + "/manifesto.html"); ok("manifesto opens", /good speech/.test(await p.textContent("body")));
  for (const f of ["index.html", "privacy.html", "manifesto.html"]) {
    const text = fs.readFileSync(path.join(__dirname, "..", f), "utf8");
    ok(f + ": no em dashes", !text.includes("\u2014"));
    ok(f + ": search engines let in", !/noindex/i.test(text));
  }

  same("no script errors on any page", errors, []);
  await browser.close();
}

(async () => {
  const site = await serve();
  try { await functionTests(site.url); await pageTests(site.url); }
  finally { console.error = realError; site.close(); }
  console.log(failed.length ? `${failed.length} FAILED, ${passed} passed` : `All ${passed} checks passed (against stand-ins for Mailchimp and Supabase)`);
  process.exit(failed.length ? 1 : 0);
})().catch(e => { console.error = realError; console.error(e); process.exit(1); });
