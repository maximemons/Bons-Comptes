// Bons Comptes : calculs sur les prêts (commun à l'appli et au service worker).
// Script classique : il expose globalThis.BCLoans, chargé par import dans la page
// et par importScripts() dans sw.js.

(function (g) {
  const DAY = 864e5;
  const HOUR = 36e5;

  const money = new Intl.NumberFormat("fr-FR", { style: "currency", currency: "EUR" });
  const nf = new Intl.NumberFormat("fr-FR");
  const fmtMoney = cents => money.format((cents || 0) / 100);
  const fmtInt = n => nf.format(n);

  /* ------------------------------------------------ Jours (calendrier local, "AAAA-MM-JJ") */

  const pad = n => String(n).padStart(2, "0");
  function dayKey(t = Date.now()) {
    const d = new Date(t);
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  }
  function dayToDate(key) {
    const [y, m, d] = String(key).split("-").map(Number);
    return new Date(y, m - 1, d);
  }
  function addDaysKey(key, n) {
    const d = dayToDate(key);
    d.setDate(d.getDate() + n);
    return dayKey(d.getTime());
  }
  function addMonthsKey(key, n) {
    const d = dayToDate(key);
    const day = d.getDate();
    d.setDate(1);
    d.setMonth(d.getMonth() + n);
    const last = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
    d.setDate(Math.min(day, last));
    return dayKey(d.getTime());
  }
  // Nombre de jours entre deux clés (b - a), insensible aux changements d'heure
  function daysBetween(a, b) {
    const [y1, m1, d1] = a.split("-").map(Number);
    const [y2, m2, d2] = b.split("-").map(Number);
    return Math.round((Date.UTC(y2, m2 - 1, d2) - Date.UTC(y1, m1 - 1, d1)) / DAY);
  }

  /* ------------------------------------------------ Prêts */

  // Montants en centimes (argent) ou nombre d'éléments (objets)
  const total = loan => (loan.nature === "money" ? loan.amount || 0 : loan.quantity || 1);
  const returnedValue = loan => (loan.returns || []).reduce((s, r) => s + (r.value || 0), 0);
  const remaining = loan => Math.max(0, total(loan) - returnedValue(loan));
  const isOpen = loan => loan.status !== "closed" && remaining(loan) > 0;

  // En retard : la date de retour est passée (le jour même compte encore)
  function isLate(loan, now = Date.now()) {
    return isOpen(loan) && !!loan.dueDay && loan.dueDay < dayKey(now);
  }
  function daysLate(loan, now = Date.now()) {
    return loan.dueDay ? Math.max(0, daysBetween(loan.dueDay, dayKey(now))) : 0;
  }
  // Jours restants avant la date de retour (0 = aujourd'hui, négatif = retard)
  function daysLeft(loan, now = Date.now()) {
    return loan.dueDay ? daysBetween(dayKey(now), loan.dueDay) : null;
  }

  function fmtValue(loan, v) {
    if (loan.nature === "money") return fmtMoney(v);
    const t = total(loan);
    if (t === 1) return v ? "l’objet" : "rien";
    return `${fmtInt(v)} ${v > 1 ? "éléments" : "élément"}`;
  }

  const verbReturn = loan => (loan.nature === "money" ? "rembourser" : "rendre");

  // Sens : "lent" (je prête, on me doit) ou "borrowed" (j'emprunte, je dois).
  // Les prêts créés avant l'ajout du champ sont des prêts consentis.
  const isBorrowed = loan => loan.direction === "borrowed";
  const direction = loan => (isBorrowed(loan) ? "borrowed" : "lent");

  // Ce que la page transmet au service worker (pas de photo ni de signature)
  function slim(loan) {
    return {
      id: loan.id, title: loan.title, friendName: loan.friendName || "",
      kind: loan.kind, direction: direction(loan), nature: loan.nature, amount: loan.amount || 0, quantity: loan.quantity || 1,
      returns: (loan.returns || []).map(r => ({ value: r.value || 0 })),
      status: loan.status, dueDay: loan.dueDay || null, notify: loan.notify !== false
    };
  }

  /* ------------------------------------------------ Notifications de retard */

  function lateLoans(list, now = Date.now()) {
    return list
      .filter(l => l.notify !== false && isLate(l, now))
      .sort((a, b) => (a.dueDay < b.dueDay ? -1 : 1));
  }

  function notificationFor(late, now = Date.now()) {
    const base = { tag: "bc-late", icon: "icons/icon-192.png", badge: "icons/badge-96.png" };
    if (late.length === 1) {
      const l = late[0];
      const n = daysLate(l, now);
      const since = `${n} jour${n > 1 ? "s" : ""}`;
      return {
        title: isBorrowed(l) ? `À ${verbReturn(l)} : ${l.title}` : `Retour en retard : ${l.title}`,
        options: {
          ...base,
          body: isBorrowed(l)
            ? `Tu devais ${verbReturn(l)} à ${l.friendName || "ton ami"} depuis ${since}. Reste ${fmtValue(l, remaining(l))}.`
            : `${l.friendName || "Ton ami"} devait ${verbReturn(l)} depuis ${since}. Reste ${fmtValue(l, remaining(l))}.`,
          data: { url: `./#/l/${l.id}` }
        }
      };
    }
    const names = late.slice(0, 3).map(l => `${l.title} (${l.friendName || "?"})`).join(", ");
    return {
      title: `${late.length} retours en retard`,
      options: { ...base, body: names + (late.length > 3 ? "…" : ""), data: { url: "./#/" } }
    };
  }

  // Au plus un rappel par jour et par appareil
  function dueReminder(list, now, seen) {
    const key = dayKey(now);
    if (seen.has(key)) return null;
    const late = lateLoans(list, now);
    if (!late.length) return null;
    return { key, notification: notificationFor(late, now) };
  }

  /* ------------------------------------------------ Petit stockage IndexedDB (page et SW) */

  function idb() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open("bons-comptes", 1);
      req.onupgradeneeded = () => req.result.createObjectStore("kv");
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  async function kvGet(key) {
    const db = await idb();
    return new Promise((resolve, reject) => {
      const req = db.transaction("kv").objectStore("kv").get(key);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  async function kvSet(key, value) {
    const db = await idb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction("kv", "readwrite");
      tx.objectStore("kv").put(value, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  g.BCLoans = {
    DAY, HOUR, fmtMoney, fmtInt,
    dayKey, dayToDate, addDaysKey, addMonthsKey, daysBetween,
    total, returnedValue, remaining, isOpen, isLate, daysLate, daysLeft, fmtValue, verbReturn, slim,
    isBorrowed, direction,
    lateLoans, notificationFor, dueReminder,
    kvGet, kvSet
  };
})(globalThis);
