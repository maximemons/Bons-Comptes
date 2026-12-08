// Bons Comptes : rappel push quotidien des retours en retard.
// Chaque matin à 9 h (Europe/Paris), on cherche les prêts ouverts (consentis ou empruntés)
// dont la date de retour est passée et on prévient :
//  - l'auteur du prêt, sur tous ses comptes (même e-mail, uid différents : Google, e-mail…) ;
//  - l'ami avec qui le prêt est partagé (sharedWith), s'il s'est connecté avec cet e-mail,
//    avec le texte vu de son côté (sens inversé).
// Les appareils sont rangés dans users/{uid}/devices/{id}, l'e-mail vérifié dans users/{uid}.email.
// Les jetons périmés sont supprimés au passage.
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

    // Destinataires : "e:<email>" (toutes les connexions de cette personne) ou "u:<uid>"
    // pour les prêts créés avant le partage (pas encore d'ownerEmail).
    const buckets = new Map();
    const add = (key, loan) => {
      if (!buckets.has(key)) buckets.set(key, new Map());
      buckets.get(key).set(loan.id, loan);
    };
    snap.forEach(d => {
      const l = { id: d.id, ...d.data() };
      if (remaining(l) <= 0) return;
      const uid = d.ref.parent.parent.id;
      if (l.notify !== false) {
        add(l.ownerEmail ? `e:${l.ownerEmail}` : `u:${uid}`, l);
        if (l.ownerEmail) add(`u:${uid}`, l); // l'uid d'origine, même sans profil enregistré
      }
      if (l.sharedWith && l.sharedWith !== l.ownerEmail) {
        // Vu par l'ami : le sens s'inverse et « l'ami », c'est l'auteur
        add(`e:${l.sharedWith}`, {
          ...l,
          direction: l.direction === "borrowed" ? "lent" : "borrowed",
          friendName: l.ownerName || String(l.ownerEmail || "").split("@")[0]
        });
      }
    });

    // Une personne = l'ensemble de ses uid ; on fusionne les paquets qui se recoupent
    const emailUids = new Map();
    async function uidsFor(email) {
      if (!emailUids.has(email)) {
        const q = await db.collection("users").where("email", "==", email).get();
        emailUids.set(email, q.docs.map(x => x.id));
      }
      return emailUids.get(email);
    }
    const people = new Map(); // uid principal → { uids:Set, loans:Map }
    const owner = new Map();  // uid → uid principal
    for (const [key, loans] of buckets) {
      const uids = key.startsWith("e:") ? await uidsFor(key.slice(2)) : [key.slice(2)];
      if (!uids.length) continue;
      const roots = [...new Set(uids.map(u => owner.get(u)).filter(Boolean))];
      const root = roots[0] || uids[0];
      if (!people.has(root)) people.set(root, { uids: new Set(), loans: new Map() });
      const p = people.get(root);
      for (const other of roots.slice(1)) {
        const o = people.get(other);
        o.uids.forEach(u => { p.uids.add(u); owner.set(u, root); });
        o.loans.forEach((v, k) => { if (!p.loans.has(k)) p.loans.set(k, v); });
        people.delete(other);
      }
      uids.forEach(u => { p.uids.add(u); owner.set(u, root); });
      // À l'auteur, son propre point de vue l'emporte sur celui « vu par l'ami »
      loans.forEach((v, k) => { if (!p.loans.has(k) || key.startsWith("u:")) p.loans.set(k, v); });
    }

    let sent = 0;
    for (const { uids, loans: loanMap } of people.values()) {
      const devices = (await Promise.all([...uids].map(u => db.collection("users").doc(u).collection("devices").get())))
        .flatMap(q => q.docs).filter(x => x.get("token"));
      // Un même appareil peut être rangé sous deux uid : un seul message par jeton
      const seen = new Set();
      const docs = devices.filter(x => !seen.has(x.get("token")) && seen.add(x.get("token")));
      if (!docs.length) continue;
      const loans = [...loanMap.values()].sort((a, b) => (a.dueDay < b.dueDay ? -1 : 1));
      const data = messageFor(loans, today);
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
    logger.info(`Rappels de retard : ${people.size} personne(s), ${sent} message(s) envoyé(s).`);
  }
);
