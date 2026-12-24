// Sends a player's email address to the Presentation Guru Newsletter in Mailchimp.
// Mailchimp then emails them a link to confirm (double opt-in).
// Needs MAILCHIMP_API_KEY in Vercel. Never log an email address or the key.
const crypto = require("crypto");

const AUDIENCE = process.env.MAILCHIMP_AUDIENCE_ID || "7ed36e13c8";
const TAG = "no-bull-bingo";
const HOST_TAG = "no-bull-bingo-host";
const EMAIL_RE = /^[^\s@<>(),;:"[\]\\]+@[^\s@.<>(),;:"[\]\\]+(\.[^\s@.<>(),;:"[\]\\]+)+$/;

const SAY = {
  email: "That email address doesn't look right. Check it and try again.",
  refused: "The list won't take that address. Check it, or try another one.",
  down: "We can't reach the list at the moment. Try again in a few minutes."
};

async function mailchimp(key, method, path, body) {
  const dc = key.split("-").pop();
  const r = await fetch(`https://${dc}.api.mailchimp.com/3.0/lists/${AUDIENCE}/members/${path}`, {
    method,
    headers: { Authorization: "Basic " + Buffer.from("any:" + key).toString("base64"), "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(8000)
  });
  const text = await r.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch (e) { /* not JSON: leave data null */ }
  return { ok: r.ok, status: r.status, data };
}

// Mailchimp's "detail" can quote the address back, so only the title is logged.
const why = r => `${r.status} ${(r.data && r.data.title) || "no title"}`;

module.exports = async (req, res) => {
  const reply = (status, error) => res.status(status).json(error ? { ok: false, error } : { ok: true });

  if (req.method !== "POST") { res.setHeader("Allow", "POST"); return reply(405, "Send this as a POST."); }

  // Only our own pages may use this.
  let from = "";
  try { from = new URL(req.headers.origin).host; } catch (e) { /* no origin: refused below */ }
  if (!from || from !== req.headers.host) return reply(403, SAY.down);

  let body;
  try { body = req.body; } catch (e) { return reply(400, SAY.email); }
  const email = body && typeof body.email === "string" ? body.email.trim() : "";
  // "website" is a hidden box. People never see it; form-filling robots complete it.
  if (!email || email.length > 254 || !EMAIL_RE.test(email) || body.website) return reply(400, SAY.email);

  const key = (process.env.MAILCHIMP_API_KEY || "").trim();
  if (!/^\w+-[a-z]+\d+$/.test(key)) {
    console.error("signup: MAILCHIMP_API_KEY is missing or is not a Mailchimp key");
    return reply(503, SAY.down);
  }

  const id = crypto.createHash("md5").update(email.toLowerCase()).digest("hex");
  try {
    const found = await mailchimp(key, "GET", id + "?fields=status,marketing_permissions");
    if (!found.ok && found.status !== 404) {
      console.error("signup: lookup failed:", why(found));
      return reply(502, SAY.down);
    }

    let member = found.data;
    // Someone already on the list stays on it: "pending" would take them off until they confirmed again.
    if (!found.ok || member.status !== "subscribed") {
      // The audience insists on names and a profession. We ask for neither, hence skip_merge_validation.
      const put = await mailchimp(key, "PUT", id + "?skip_merge_validation=true", {
        email_address: email, status_if_new: "pending", status: "pending"
      });
      if (!put.ok) {
        console.error("signup: Mailchimp refused the address:", why(put));
        return put.status === 400 ? reply(400, SAY.refused) : reply(502, SAY.down);
      }
      member = put.data;
    }

    // The address is in. A fault from here on loses a label, so log it and still say yes.
    const extras = [mailchimp(key, "POST", id + "/tags", {
      tags: [TAG].concat(body.host === true ? HOST_TAG : []).map(name => ({ name, status: "active" }))
    }).then(r => { if (!r.ok) console.error("signup: tags failed:", why(r)); })];

    // The audience has an "Email" marketing permission, and newsletters may go only to people who gave it.
    const all = (member && member.marketing_permissions) || [];
    const perm = all.find(p => /^e-?mail$/i.test((p.text || "").trim()));
    if (!perm) console.error("signup: no Email marketing permission found on the audience");
    else if (!perm.enabled) extras.push(mailchimp(key, "PATCH", id + "?skip_merge_validation=true", {
      marketing_permissions: [{ marketing_permission_id: perm.marketing_permission_id, enabled: true }]
    }).then(r => { if (!r.ok) console.error("signup: email permission failed:", why(r)); }));

    for (const x of await Promise.allSettled(extras)) if (x.status === "rejected") console.error("signup: follow-up failed:", x.reason && x.reason.name);

    // The same answer for everyone, so nobody can use this to find out who is on the list.
    return reply(200);
  } catch (e) {
    console.error("signup: could not reach Mailchimp:", e && e.name);
    return reply(502, SAY.down);
  }
};
