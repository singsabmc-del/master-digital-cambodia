// Telegram alerts for Master Digital.
// The bot token and chat ID are saved by the admin panel in Firestore at private/telegram,
// which the app can never read. These functions read it with admin access.
const { onDocumentCreated, onDocumentUpdated, onDocumentWritten } = require("firebase-functions/v2/firestore");
const { setGlobalOptions, logger } = require("firebase-functions/v2");
const { initializeApp } = require("firebase-admin/app");
const { getFirestore } = require("firebase-admin/firestore");

initializeApp();
const db = getFirestore();
setGlobalOptions({ region: "us-central1", maxInstances: 3 });

const esc = (v) => String(v == null ? "" : v).replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]));
const PDOM = "@phone.saray.app";
const showPhone = (em) => (em && em.endsWith(PDOM) ? "0" + em.slice(3, -PDOM.length) : em || "");

async function settings() {
  const d = await db.doc("private/telegram").get();
  return d.exists ? d.data() : null;
}

async function send(text, cfg) {
  cfg = cfg || (await settings());
  if (!cfg || !cfg.token || !cfg.chatId) return;
  const r = await fetch(`https://api.telegram.org/bot${cfg.token}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: cfg.chatId, text, parse_mode: "HTML", disable_web_page_preview: true }),
  });
  if (!r.ok) logger.warn("Telegram send failed", r.status, await r.text());
}

const on = (cfg, ev) => cfg && (!cfg.events || cfg.events[ev] !== false);

exports.alertSignup = onDocumentCreated("users/{uid}", async (e) => {
  const cfg = await settings();
  if (!on(cfg, "signup")) return;
  const u = e.data.data() || {};
  await send(`🆕 <b>សិស្សថ្មី</b>\n👤 ${esc(u.name)}\n📱 ${esc(u.phone || showPhone(u.email))}`, cfg);
});

exports.alertOrder = onDocumentCreated("orders/{id}", async (e) => {
  const cfg = await settings();
  if (!on(cfg, "order")) return;
  const o = e.data.data() || {};
  await send(
    `💰 <b>ការបញ្ជាទិញថ្មី (រង់ចាំអនុម័ត)</b>\n📚 ${esc(o.course || o.courseId)}\n💵 $${esc(o.amount)} (${esc(o.plan)})\n👤 ${esc(o.name)} · ${esc(o.phone)}` +
      (o.ref ? `\n🧾 ${esc(o.ref)}` : "") +
      `\n\nអនុម័តនៅ https://masterdigitalcambodia.com/admin`,
    cfg
  );
});

exports.alertApproved = onDocumentUpdated("orders/{id}", async (e) => {
  const b = e.data.before.data() || {}, a = e.data.after.data() || {};
  if (b.status === a.status || a.status !== "approved") return;
  const cfg = await settings();
  if (!on(cfg, "approved")) return;
  await send(`✅ <b>បានអនុម័ត</b>\n📚 ${esc(a.course || a.courseId)}\n💵 $${esc(a.amount)}\n👤 ${esc(a.name)} · ${esc(a.phone)}`, cfg);
});

// The "send test message" button in the admin panel sets testAt.
exports.alertTest = onDocumentWritten("private/telegram", async (e) => {
  const b = e.data.before.exists ? e.data.before.data() : {};
  const a = e.data.after.exists ? e.data.after.data() : null;
  if (!a || !a.testAt || (b.testAt && b.testAt.isEqual(a.testAt))) return;
  await send("👋 សារសាកល្បងពី Master Digital។ Telegram Alert ដំណើរការហើយ!", a);
});

// ---------------------------------------------------------------------------
// Bakong KHQR automatic approval (NOT deployed yet: needs the Blaze plan and a
// Bakong Open API token saved by the admin panel at private/bakong).
// Every 2 minutes, pending orders paid by "Bakong KHQR" during the last 24 hours
// are checked with Bakong's check_transaction_by_md5. When the payment is found
// for the right account and amount, the order is approved and the course unlocked.
// Note: Bakong's API may only accept requests from Cambodian IP addresses; if so,
// this check has to run through a server in Cambodia instead.
const { onSchedule } = require("firebase-functions/v2/scheduler");
const crypto = require("crypto");
const PLAN_DAYS = { m1: 30, m3: 90, m6: 180, y1: 365 };

exports.bakongAutoApprove = onSchedule("every 2 minutes", async () => {
  const [sec, pub] = await Promise.all([db.doc("private/bakong").get(), db.doc("config/public").get()]);
  const token = sec.exists && sec.data().token;
  const B = (pub.exists && pub.data().bakong) || {};
  if (!token || !B.on || !B.acc) return;
  const since = Date.now() - 24 * 3600e3;
  const q = await db.collection("orders").where("status", "==", "pending").where("method", "==", "bakong").get();
  for (const doc of q.docs) {
    const o = doc.data();
    const created = o.created && o.created.toMillis ? o.created.toMillis() : 0;
    if (!o.khqr || created < since) continue;
    const md5 = crypto.createHash("md5").update(o.khqr).digest("hex");
    try {
      const r = await fetch("https://api-bakong.nbc.gov.kh/v1/check_transaction_by_md5", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
        body: JSON.stringify({ md5 }),
      });
      const j = await r.json();
      if (j.responseCode !== 0 || !j.data) continue;
      const t = j.data;
      const want = B.cur === "KHR" ? Math.round(((+o.amount || 0) - (+o.paid || 0)) * (+B.rate || 4100) / 100) * 100 : (+o.amount || 0) - (+o.paid || 0);
      if (t.toAccountId && t.toAccountId !== B.acc) { logger.warn("Bakong: wrong receiver", doc.id, t.toAccountId); continue; }
      if (+t.amount + 1e-9 < want) { logger.warn("Bakong: amount too low", doc.id, t.amount, want); continue; }
      const batch = db.batch();
      batch.update(doc.ref, { status: "approved", paid: +o.amount || 0, decidedAt: new Date(), decidedBy: "bakong", bakongHash: t.hash || md5 });
      const days = PLAN_DAYS[o.plan];
      batch.set(db.doc("users/" + o.uid), { paid: { [o.courseId]: { plan: o.plan, at: Date.now(), exp: days ? Date.now() + days * 864e5 : 0, order: doc.id } } }, { merge: true });
      await batch.commit();
      logger.info("Bakong: auto-approved", doc.id);
    } catch (err) {
      logger.warn("Bakong check failed", doc.id, err.message);
    }
  }
});
