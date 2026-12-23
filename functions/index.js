// Telegram alerts & per-course group auto-invite for Master Digital.
// Bot token and default chat ID are read from private/telegram (preferred) with fallback to config/public.telegram.
// Each course can configure its own separate Telegram group (tgChatId, tgInvite, tgAutoJoin).
const { onDocumentCreated, onDocumentUpdated, onDocumentWritten } = require("firebase-functions/v2/firestore");
const { setGlobalOptions, logger } = require("firebase-functions/v2");
const { initializeApp } = require("firebase-admin/app");
const { getFirestore } = require("firebase-admin/firestore");

initializeApp();
const db = getFirestore();
setGlobalOptions({ region: "us-central1", maxInstances: 3 });

const esc = (v) => String(v == null ? "" : v).replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]));
const safeTgUrl = (u) => {
  const s = String(u || "").trim();
  return /^https:\/\/t\.me\/[A-Za-z0-9_+/-]+$/i.test(s) ? s : "";
};
const PDOM = "@phone.saray.app";
const showPhone = (em) => (em && em.endsWith(PDOM) ? "0" + em.slice(3, -PDOM.length) : em || "");

async function settings() {
  const priv = await db.doc("private/telegram").get();
  if (priv.exists && priv.data().token) return priv.data();
  const pub = await db.doc("config/public").get();
  return pub.exists && pub.data().telegram ? pub.data().telegram : null;
}

async function courseOf(courseId) {
  if (!courseId || String(courseId).startsWith("svc_")) return null;
  const snap = await db.doc("courses/" + courseId).get();
  return snap.exists ? snap.data() : null;
}

async function sendToChat(chatId, text, cfg) {
  cfg = cfg || (await settings());
  if (!cfg || !cfg.token || !chatId) return;
  const r = await fetch(`https://api.telegram.org/bot${cfg.token}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: String(chatId), text, parse_mode: "HTML", disable_web_page_preview: true }),
  });
  if (!r.ok) logger.warn("Telegram send failed", chatId, r.status, await r.text());
}

async function send(text, cfg, extraChatId) {
  cfg = cfg || (await settings());
  if (!cfg || !cfg.token) return;
  const targets = [];
  if (cfg.chatId) targets.push(String(cfg.chatId).trim());
  const extra = extraChatId ? String(extraChatId).trim() : "";
  if (extra && !targets.includes(extra)) targets.push(extra);
  await Promise.all(targets.map((cid) => sendToChat(cid, text, cfg)));
}

async function createCourseInvite(course, studentName, cfg) {
  if (!course) return "";
  const fallback = safeTgUrl(course.tgInvite);
  if (course.tgAutoJoin === false || !course.tgChatId) return fallback;
  cfg = cfg || (await settings());
  if (!cfg || !cfg.token) return fallback;
  try {
    const r = await fetch(`https://api.telegram.org/bot${cfg.token}/createChatInviteLink`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: String(course.tgChatId).trim(),
        member_limit: 1,
        name: String(studentName || "Student").slice(0, 32),
      }),
    });
    const j = await r.json();
    if (j && j.ok && j.result && safeTgUrl(j.result.invite_link)) return j.result.invite_link;
    logger.warn("createChatInviteLink fallback", j && j.description);
  } catch (err) {
    logger.warn("createChatInviteLink failed", err.message);
  }
  return fallback;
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
  const course = await courseOf(o.courseId);
  await send(
    `💰 <b>ការបញ្ជាទិញថ្មី (រង់ចាំអនុម័ត)</b>\n📚 ${esc(o.course || o.courseId)}\n💵 $${esc(o.amount)} (${esc(o.plan)})\n👤 ${esc(o.name)} · ${esc(o.phone)}` +
      (o.ref ? `\n🧾 ${esc(o.ref)}` : "") +
      `\n\nអនុម័តនៅ https://masterdigitalcambodia.com/admin`,
    cfg,
    course && course.tgChatId
  );
});

exports.alertApproved = onDocumentUpdated("orders/{id}", async (e) => {
  const b = e.data.before.data() || {}, a = e.data.after.data() || {};
  if (b.status === a.status || a.status !== "approved") return;
  const cfg = await settings();
  const course = await courseOf(a.courseId);
  let tgLink = safeTgUrl(a.tgLink);
  // Ensure a single-use invite link is created and stored if approval happened without one.
  if (course && a.kind !== "service" && !tgLink) {
    tgLink = await createCourseInvite(course, a.name, cfg);
    if (tgLink) {
      const batch = db.batch();
      batch.update(e.data.after.ref, { tgLink });
      batch.set(db.doc("users/" + a.uid), { paid: { [a.courseId]: { tgLink } } }, { merge: true });
      await batch.commit();
    }
  }
  if (!on(cfg, "approved")) return;
  await send(
    `✅ <b>បានអនុម័ត</b>\n📚 ${esc(a.course || a.courseId)}\n💵 $${esc(a.amount)}\n👤 ${esc(a.name)} · ${esc(a.phone)}` +
      (tgLink ? `\n✈️ តំណចូល Group: បានបង្កើត` : ""),
    cfg,
    course && course.tgChatId
  );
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
const { onSchedule } = require("firebase-functions/v2/scheduler");
const crypto = require("crypto");
const PLAN_DAYS = { m1: 30, m3: 90, m6: 180, y1: 365 };

exports.bakongAutoApprove = onSchedule("every 2 minutes", async () => {
  const [sec, pub, tgCfg] = await Promise.all([db.doc("private/bakong").get(), db.doc("config/public").get(), settings()]);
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
      const course = await courseOf(o.courseId);
      const tgLink = course && o.kind !== "service" ? await createCourseInvite(course, o.name, tgCfg) : "";
      const batch = db.batch();
      const orderUp = { status: "approved", paid: +o.amount || 0, decidedAt: new Date(), decidedBy: "bakong", bakongHash: t.hash || md5 };
      if (tgLink) orderUp.tgLink = tgLink;
      batch.update(doc.ref, orderUp);
      const days = PLAN_DAYS[o.plan];
      const paidObj = { plan: o.plan, at: Date.now(), exp: days ? Date.now() + days * 864e5 : 0, order: doc.id };
      if (tgLink) paidObj.tgLink = tgLink;
      batch.set(db.doc("users/" + o.uid), { paid: { [o.courseId]: paidObj } }, { merge: true });
      await batch.commit();
      logger.info("Bakong: auto-approved", doc.id);
    } catch (err) {
      logger.warn("Bakong check failed", doc.id, err.message);
    }
  }
});
