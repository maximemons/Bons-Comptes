// Rappels de retours en retard.
// Trois mécanismes se relaient, sans doublon (même "tag" et un rappel par jour au plus) :
//  1. Push serveur (si VAPID_KEY est renseignée et la Cloud Function déployée) : chaque matin à 9 h,
//     même appli fermée.
//  2. Appli ouverte ou en arrière-plan : vérification à l'ouverture et minuteur.
//  3. Appli installée sur Chrome/Android : synchronisation périodique du service worker (sw.js).

import { app, db, VAPID_KEY } from "./firebase-config.js";
import "./loans-core.js";
import { doc, setDoc, deleteDoc, serverTimestamp } from "https://www.gstatic.com/firebasejs/11.0.0/firebase-firestore.js";

const L = globalThis.BCLoans;
const PREF_KEY = "bc:notifications";
const DEVICE_KEY = "bc:device";
const MAX_DELAY = 6 * L.HOUR;
const MESSAGING_URL = "https://www.gstatic.com/firebasejs/11.0.0/firebase-messaging.js";

let snapshot = [];
let timer = null;
let regPromise = null;
let uid = null;

export const notifSupported = () => "Notification" in window && "serviceWorker" in navigator;
export const pushConfigured = () => !!VAPID_KEY;

// "unsupported" | "denied" | "on" | "off"
export function notifStatus() {
  if (!notifSupported()) return "unsupported";
  if (Notification.permission === "denied") return "denied";
  if (Notification.permission === "granted" && localStorage.getItem(PREF_KEY) === "on") return "on";
  return "off";
}

export function registration() {
  if (!("serviceWorker" in navigator)) return Promise.resolve(null);
  if (!regPromise) {
    regPromise = navigator.serviceWorker.register("./sw.js")
      .then(() => navigator.serviceWorker.ready)
      .catch(err => { console.warn("Service worker indisponible", err); return null; });
  }
  return regPromise;
}

export function setNotifUser(id) { uid = id; }

async function sha(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, "0")).join("").slice(0, 40);
}

// Abonnement push FCM : le jeton est rangé dans users/{uid}/devices/{id}
async function registerPush() {
  if (!VAPID_KEY || !uid) return false;
  try {
    const { getMessaging, getToken, isSupported } = await import(MESSAGING_URL);
    if (!(await isSupported())) return false;
    const reg = await registration();
    if (!reg) return false;
    const token = await getToken(getMessaging(app), { vapidKey: VAPID_KEY, serviceWorkerRegistration: reg });
    if (!token) return false;
    const id = await sha(token);
    await setDoc(doc(db, "users", uid, "devices", id), { token, updatedAt: serverTimestamp() });
    localStorage.setItem(DEVICE_KEY, id);
    return true;
  } catch (err) {
    console.warn("Push indisponible, rappels locaux seulement", err);
    return false;
  }
}

async function unregisterPush() {
  const id = localStorage.getItem(DEVICE_KEY);
  try {
    if (VAPID_KEY) {
      const { getMessaging, deleteToken } = await import(MESSAGING_URL);
      await deleteToken(getMessaging(app)).catch(() => {});
    }
    if (id && uid) await deleteDoc(doc(db, "users", uid, "devices", id));
  } catch (err) { console.warn(err); }
  localStorage.removeItem(DEVICE_KEY);
}

async function registerPeriodicSync() {
  const reg = await registration();
  if (!reg || !("periodicSync" in reg)) return;
  try {
    const perm = await navigator.permissions.query({ name: "periodic-background-sync" });
    if (perm.state === "granted") await reg.periodicSync.register("bc-late", { minInterval: 12 * L.HOUR });
  } catch { /* non pris en charge : la vérification à l'ouverture suffit */ }
}

async function unregisterPeriodicSync() {
  const reg = await registration();
  try { if (reg && "periodicSync" in reg) await reg.periodicSync.unregister("bc-late"); } catch { /* rien */ }
}

async function show(title, options) {
  const reg = await registration();
  if (reg?.showNotification) return reg.showNotification(title, options);
  return new Notification(title, options);
}

// Renvoie { status, push } : push = true si les notifications serveur sont actives
export async function enableNotifications() {
  if (!notifSupported()) return { status: "unsupported", push: false };
  const perm = await Notification.requestPermission();
  if (perm !== "granted") return { status: notifStatus(), push: false };
  localStorage.setItem(PREF_KEY, "on");
  const push = await registerPush();
  await registerPeriodicSync();
  await checkNow();
  schedule();
  return { status: notifStatus(), push };
}

export async function disableNotifications() {
  localStorage.setItem(PREF_KEY, "off");
  clearTimeout(timer);
  await unregisterPush();
  await unregisterPeriodicSync();
  return notifStatus();
}

// Au retour sur l'appli, le jeton FCM peut avoir changé : on le rafraîchit
export async function refreshPush() {
  if (notifStatus() === "on" && VAPID_KEY) await registerPush();
}

export async function testNotification() {
  await show("Retour en retard : Perceuse", {
    body: "Alex devait rendre depuis 3 jours. Voilà à quoi ressemblera un rappel.",
    tag: "bc-test",
    icon: "icons/icon-192.png",
    badge: "icons/badge-96.png",
    data: { url: "./#/" }
  });
}

export async function checkNow() {
  if (notifStatus() !== "on" || !snapshot.length) return;
  let seen;
  try { seen = new Set((await L.kvGet("seen")) || []); } catch { seen = new Set(); }
  const due = L.dueReminder(snapshot, Date.now(), seen);
  if (!due) return;
  seen.add(due.key);
  try { await show(due.notification.title, due.notification.options); } catch (err) { console.warn(err); }
  try { await L.kvSet("seen", [...seen].slice(-60)); } catch { /* rien */ }
}

// Prochaine vérification : demain 9 h (ou dans 6 h au plus)
function schedule() {
  clearTimeout(timer);
  if (notifStatus() !== "on") return;
  const next = L.dayToDate(L.addDaysKey(L.dayKey(), 1)).getTime() + 9 * L.HOUR;
  const delay = Math.min(Math.max(next - Date.now(), 60_000), MAX_DELAY);
  timer = setTimeout(async () => { await checkNow(); schedule(); }, delay);
}

// Appelée à chaque changement des prêts : mémorise la liste pour la page et le service worker
export async function syncLoans(list) {
  snapshot = list.map(L.slim);
  try { await L.kvSet("snapshot", snapshot); } catch { /* rien */ }
  if (notifStatus() === "on") {
    registration();
    await checkNow();
  }
  schedule();
}

export function stopNotificationsForLogout() {
  clearTimeout(timer);
  snapshot = [];
  uid = null;
  return L.kvSet("snapshot", []).catch(() => {});
}

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") { checkNow(); schedule(); }
});
