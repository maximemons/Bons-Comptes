// Bons Comptes : rappel push quotidien des retours en retard.
// Chaque matin à 9 h (Europe/Paris), on cherche les prêts ouverts (consentis ou empruntés)
// dont la date de retour est passée, on les regroupe par compte et on envoie un message aux appareils enregistrés
// (users/{uid}/devices/{id}). Les jetons périmés sont supprimés au passage.
// Nécessite l'offre Blaze (Cloud Scheduler) ; le reste de l'appli fonctionne sans.

const { onSchedule } = require("firebase-functions/v2/scheduler");
const { logger } = require("firebase-functions");
const admin = require("firebase-admin");

admin.initializeApp();
const db = admin.firestore();
const TZ = "Europe/Paris";

const money = new Intl.NumberFormat("fr-FR", { style: "currency", currency: "EUR" });

// "AAAA-MM-JJ" du jour dans le fuseau donné
const todayKey = () => new Intl.DateTimeFormat("en-CA", { timeZone: TZ }).format(new Date());

function daysBetween(a, b) {
  const [y1, m1, d1] = a.split("-").map(Number);
  const [y2, m2, d2] = b.split("-").map(Number);
  return Math.round((Date.UTC(y2, m2 - 1, d2) - Date.UTC(y1, m1 - 1, d1)) / 864e5);
}

const total = l => (l.nature === "money" ? l.amount || 0 : l.quantity || 1);
const remaining = l => Math.max(0, total(l) - (l.returns || []).reduce((s, r) => s + (r.value || 0), 0));

function fmtValue(l, v) {
  if (l.nature === "money") return money.format(v / 100);
  if (total(l) === 1) return "l’objet";
  return `${v} élément${v > 1 ? "s" : ""}`;
}

function messageFor(loans, today) {
  if (loans.length === 1) {
    const l = loans[0];
    const n = daysBetween(l.dueDay, today);
    const verb = l.nature === "money" ? "rembourser" : "rendre";
    const late = `${n} jour${n > 1 ? "s" : ""}`;
    const borrowed = l.direction === "borrowed";
    return {
      title: borrowed ? `À ${verb} : ${l.title}` : `Retour en retard : ${l.title}`,
      body: borrowed
        ? `Tu devais ${verb} à ${l.friendName || "ton ami"} depuis ${late}. Reste ${fmtValue(l, remaining(l))}.`
        : `${l.friendName || "Ton ami"} devait ${verb} depuis ${late}. Reste ${fmtValue(l, remaining(l))}.`,
      url: `./#/l/${l.id}`,
      tag: "bc-late"
    };
  }
  const names = loans.slice(0, 3).map(l => `${l.title} (${l.friendName || "?"})`).join(", ");
  return {
    title: `${loans.length} retours en retard`,
    body: names + (loans.length > 3 ? "…" : ""),
    url: "./#/",
    tag: "bc-late"
  };
}

exports.lateReturnsReminder = onSchedule(
  { schedule: "0 9 * * *", timeZone: TZ, region: "europe-west1", retryCount: 0 },
  async () => {
    const today = todayKey();
    const snap = await db.collectionGroup("loans")
      .where("status", "==", "open")
      .where("dueDay", "<", today)
      .get();

    const byUser = new Map();
    snap.forEach(d => {
      const l = { id: d.id, ...d.data() };
      if (l.notify === false || remaining(l) <= 0) return;
      const uid = d.ref.parent.parent.id;
      if (!byUser.has(uid)) byUser.set(uid, []);
      byUser.get(uid).push(l);
    });

    let sent = 0;
    for (const [uid, loans] of byUser) {
      const devices = await db.collection("users").doc(uid).collection("devices").get();
      if (devices.empty) continue;
      loans.sort((a, b) => (a.dueDay < b.dueDay ? -1 : 1));
      const data = messageFor(loans, today);
      const docs = devices.docs.filter(x => x.get("token"));
      const res = await admin.messaging().sendEachForMulticast({
        tokens: docs.map(x => x.get("token")),
        data,
        webpush: { headers: { Urgency: "normal", TTL: String(20 * 3600) } }
      });
      sent += res.successCount;
      // Nettoyage des jetons qui ne sont plus valides
      await Promise.all(res.responses.map((r, i) => {
        const code = r.error?.code;
        if (code === "messaging/registration-token-not-registered" || code === "messaging/invalid-registration-token") {
          return docs[i].ref.delete();
        }
        return null;
      }));
    }
    logger.info(`Rappels de retard : ${byUser.size} compte(s), ${sent} message(s) envoyé(s).`);
  }
);
