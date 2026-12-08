import { auth, db, googleProvider } from "./firebase-config.js";
import "./loans-core.js";
import { createSignaturePad } from "./signature-pad.js";
import { prepareImage } from "./images.js";
import { buildReceiptPdf } from "./receipt-pdf.js";
import {
  notifStatus, enableNotifications, disableNotifications, testNotification, pushConfigured,
  syncLoans, stopNotificationsForLogout, setNotifUser, refreshPush, registration
} from "./notifications.js";
import {
  onAuthStateChanged, signInWithPopup, signInWithRedirect, getRedirectResult, signOut,
  signInWithEmailAndPassword, createUserWithEmailAndPassword, sendPasswordResetEmail,
  sendEmailVerification, updateProfile
} from "https://www.gstatic.com/firebasejs/11.0.0/firebase-auth.js";
import {
  collection, collectionGroup, query, where, doc, onSnapshot, getDoc, getDocs, setDoc, updateDoc, writeBatch,
  arrayUnion, serverTimestamp
} from "https://www.gstatic.com/firebasejs/11.0.0/firebase-firestore.js";

const L = globalThis.BCLoans;

/* =========================================================
   Constantes
   ========================================================= */

// Adresse publique de l'appli, rappelée dans les e-mails et le reçu PDF
const APP_URL = "https://maximemons.github.io/Bons-Comptes/";

const KINDS = { loan: "Prêt", advance: "Avance" };
const NATURES = { item: "Objet", money: "Argent" };
const FILTERS = [
  ["all", "Tout"], ["lent", "Prêtés"], ["borrowed", "Empruntés"], ["money", "Argent"], ["item", "Objets"], ["advance", "Avances"]
];

/* =========================================================
   État et outils
   ========================================================= */

const state = {
  user: null,
  friends: [],
  loans: [],
  ready: {},
  // Ce que renvoie chaque écoute Firestore, avant fusion (voir subscribe)
  raw: {},
  unsub: [],
  filter: "all",
  pads: [],
  route: null
};

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, ch => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));
}
const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
const plural = (n, one, many) => (Math.abs(n) < 2 ? one : many);

const userCol = name => collection(db, "users", state.user.uid, name);
const userDoc = (name, id) => doc(db, "users", state.user.uid, name, id);
// Un prêt ou un ami peut être rangé sous un autre compte (autre uid, même e-mail, ou ami
// qui a noté le prêt) : on écrit toujours à son emplacement d'origine (_uid).
const loanRef = loan => doc(db, "users", loan._uid, "loans", loan.id);
const fileDoc = (loan, fileId) => doc(db, "users", loan._uid, "loans", loan.id, "files", fileId);
const filesCol = loan => collection(db, "users", loan._uid, "loans", loan.id, "files");
const friendRef = f => doc(db, "users", f._uid || state.user.uid, "friends", f.id);

const myName = () => state.user?.displayName || (state.user?.email || "moi").split("@")[0];

// On reconnaît une personne à son e-mail vérifié, pas à son uid : Google et e-mail + mot de
// passe peuvent donner deux uid différents pour la même adresse.
const normEmail = e => String(e || "").trim().toLowerCase();
const myEmail = () => (state.user?.email && state.user.emailVerified ? normEmail(state.user.email) : null);
const needsVerification = () => !!state.user?.email && !state.user.emailVerified;

const dfLong = new Intl.DateTimeFormat("fr-FR", { day: "numeric", month: "long", year: "numeric" });
const dfShort = new Intl.DateTimeFormat("fr-FR", { day: "numeric", month: "short" });
const fmtDay = key => (key ? dfLong.format(L.dayToDate(key)) : "");
const fmtDayShort = key => {
  if (!key) return "";
  const d = L.dayToDate(key);
  return d.getFullYear() === new Date().getFullYear() ? dfShort.format(d) : dfLong.format(d);
};

// "12,50" ou "12.5" → 1250 centimes
function parseAmount(v) {
  const n = Number(String(v).replace(/\s/g, "").replace(",", "."));
  return Number.isFinite(n) ? Math.round(n * 100) : NaN;
}
const amountInput = cents => (cents ? (cents / 100).toFixed(2).replace(".", ",") : "");

const friendById = id => state.friends.find(f => f.id === id);
const friendName = loan => friendById(loan.friendId)?.name || loan.friendName || "Ami supprimé";
const friendEmail = loan => friendById(loan.friendId)?.email || loan.friendEmail || "";

function initials(name) {
  return String(name || "?").trim().split(/\s+/).slice(0, 2).map(w => w[0]?.toUpperCase() || "").join("") || "?";
}

function loanIcon(loan) {
  if (loan.kind === "advance") return "hand-holding-dollar";
  return loan.nature === "money" ? "money-bill-wave" : "box-open";
}

/* Qui a noté le prêt. "owner" : moi (sous n'importe lequel de mes comptes) ;
   "friend" : un ami l'a noté avec mon e-mail, je le vois de mon point de vue (sens inversé). */
const isMine = loan => loan._role !== "friend";
const ownerLabel = loan => loan.ownerName || (loan.ownerEmail || "").split("@")[0] || "ton ami";
// Seul le prêteur dit que c'est rendu. Sur un prêt que j'ai noté, je garde la main dans les deux
// sens (en « J'emprunte », le prêteur signe sur mon téléphone) ; sur un prêt noté par un ami, il
// faut que je sois le prêteur.
const canRecordReturn = loan => isMine(loan) || !L.isBorrowed(loan);

/* Le sens d'un prêt : "lent" (je prête, on me doit) ou "borrowed" (j'emprunte, je dois) */
const isBorrowed = loan => L.isBorrowed(loan);
const dirClass = loan => `dir-${L.direction(loan)}`;
const dirIcon = loan => (isBorrowed(loan) ? "arrow-down" : "arrow-up");

function kindLabel(loan) {
  const b = isBorrowed(loan);
  if (loan.kind === "advance") return b ? "Avance reçue" : (loan.nature === "money" ? "Avance d’argent" : "Avance");
  if (b) return loan.nature === "money" ? "Emprunt d’argent" : "Emprunt d’objet";
  return loan.nature === "money" ? "Prêt d’argent" : "Prêt d’objet";
}

// « Prêté à », « Avancé à », « Emprunté à », « Avancé par », suivi du nom de l'ami
function whoLabel(loan) {
  if (isBorrowed(loan)) return loan.kind === "advance" ? "Avancé par" : "Emprunté à";
  return loan.kind === "advance" ? "Avancé à" : "Prêté à";
}

function dirLabel(loan) {
  if (isBorrowed(loan)) return loan.kind === "advance" ? "On t’a avancé" : "Tu as emprunté";
  return loan.kind === "advance" ? "Tu as avancé" : "Tu as prêté";
}

// Qui doit (et signe au départ), qui récupère (et signe au retour)
function parties(loan, friend) {
  const me = myName();
  return isBorrowed(loan) ? { debtor: me, creditor: friend } : { debtor: friend, creditor: me };
}

function departureText(loan, friend, what, due = "") {
  const { debtor, creditor } = parties(loan, friend);
  return loan.kind === "advance"
    ? `${debtor} reconnaît que ${creditor} lui a avancé ${what}${due}.`
    : `${debtor} reconnaît avoir reçu en prêt ${what} de la part de ${creditor}${due}.`;
}

function balanceLabel(loan) {
  return isBorrowed(loan) ? "Tu dois encore" : "On te doit encore";
}

function dueLine(loan) {
  if (!loan.dueDay) return "Pas de date de retour";
  if (L.isLate(loan)) return `Devait être ${loan.nature === "money" ? "remboursé" : "rendu"} le ${fmtDay(loan.dueDay)}`;
  return `À ${L.verbReturn(loan)} le ${fmtDay(loan.dueDay)}${L.daysLeft(loan) === 0 ? " (aujourd’hui)" : ""}`;
}

function returnModeLabel(loan) {
  if (loan.nature === "money") return loan.divisible ? "Remboursement en plusieurs fois" : "Remboursement en une fois";
  return loan.divisible ? "Retour en plusieurs fois" : "Retour en une fois";
}

// Ce que l'on a prêté, en une expression : « 60,00 € », « la perceuse », « 3 × Chaises »
function whatText(loan) {
  if (loan.nature === "money") return L.fmtMoney(loan.amount);
  const q = loan.quantity || 1;
  return q > 1 ? `${L.fmtInt(q)} × « ${loan.title} »` : `« ${loan.title} »`;
}

/* =========================================================
   Toast, panneaux, confirmation
   ========================================================= */

let toastTimer;
function toast(msg, isError = false) {
  const el = $("#toast");
  el.textContent = msg;
  el.classList.toggle("is-error", isError);
  el.classList.add("is-visible");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove("is-visible"), isError ? 5000 : 2600);
}

const sheets = new Set();

function openSheet({ title, body, footer = "", onMount, onClose, wide = false }) {
  const root = $("#sheet-root");
  const wrap = document.createElement("div");
  wrap.className = "sheet-backdrop";
  wrap.innerHTML = `
    <div class="sheet${wide ? " sheet--wide" : ""}" role="dialog" aria-modal="true" aria-label="${esc(title)}">
      <div class="sheet-grip" aria-hidden="true"></div>
      <div class="sheet-head">
        <h2>${esc(title)}</h2>
        <button class="icon-btn" type="button" data-close aria-label="Fermer"><i class="fa-solid fa-xmark"></i></button>
      </div>
      <div class="sheet-body">${body}</div>
      ${footer ? `<div class="sheet-foot">${footer}</div>` : ""}
    </div>`;
  root.appendChild(wrap);
  document.body.classList.add("no-scroll");
  requestAnimationFrame(() => wrap.classList.add("is-open"));
  const prevFocus = document.activeElement;
  let closed = false;
  const pads = [];

  const onKey = e => { if (e.key === "Escape") api.close(); };
  document.addEventListener("keydown", onKey);
  wrap.addEventListener("click", e => {
    if (e.target === wrap || e.target.closest("[data-close]")) api.close();
  });

  const api = {
    el: wrap.querySelector(".sheet"),
    pads,
    close() {
      if (closed) return;
      closed = true;
      sheets.delete(api);
      document.removeEventListener("keydown", onKey);
      pads.forEach(p => p.destroy());
      wrap.classList.remove("is-open");
      onClose?.();
      setTimeout(() => {
        wrap.remove();
        if (!root.children.length) document.body.classList.remove("no-scroll");
        prevFocus?.focus?.({ preventScroll: true });
      }, 220);
    }
  };
  sheets.add(api);
  onMount?.(api);
  return api;
}

const closeAllSheets = () => [...sheets].forEach(s => s.close());

function confirmSheet({ title, text, confirm = "Confirmer", danger = false }) {
  return new Promise(resolve => {
    let done = false;
    openSheet({
      title,
      body: `<p class="sheet-text">${text}</p>`,
      footer: `<button class="btn btn-ghost" type="button" data-close>Annuler</button>
               <button class="btn ${danger ? "btn-danger" : "btn-primary"}" type="button" data-ok>${esc(confirm)}</button>`,
      onClose: () => { if (!done) resolve(false); },
      onMount: api => api.el.querySelector("[data-ok]").addEventListener("click", () => {
        done = true; resolve(true); api.close();
      })
    });
  });
}

/* =========================================================
   Petits composants de formulaire
   ========================================================= */

function seg(name, opts, value, cls = "") {
  return `<div class="seg ${cls}" role="radiogroup">${opts.map(([v, label, icon, optCls = ""]) => `
    <label class="seg-opt ${optCls}">
      <input type="radio" name="${name}" value="${v}" ${v === value ? "checked" : ""}>
      <span>${icon ? `<i class="fa-solid fa-${icon}" aria-hidden="true"></i>` : ""}<span data-label="${v}">${esc(label)}</span></span>
    </label>`).join("")}</div>`;
}

const radioValue = (root, name) => $(`input[name="${name}"]:checked`, root)?.value;

function friendSelect(selectedId) {
  const sorted = [...state.friends].sort((a, b) => a.name.localeCompare(b.name, "fr"));
  return `
    <select name="friend" required>
      ${sorted.length ? "" : `<option value="" disabled ${selectedId ? "" : "selected"}>Aucun ami pour l’instant</option>`}
      ${sorted.map(f => `<option value="${esc(f.id)}" ${f.id === selectedId ? "selected" : ""}>${esc(f.name)}</option>`).join("")}
      <option value="__new" ${!sorted.length ? "selected" : ""}>Nouvel ami…</option>
    </select>
    <div class="new-friend ${sorted.length ? "hidden" : ""}">
      <label class="field"><span>Prénom ou nom</span><input name="newFriendName" maxlength="80" autocomplete="off"></label>
      <label class="field"><span>E-mail <em>(facultatif)</em></span><input name="newFriendEmail" type="email" maxlength="254" autocomplete="off"></label>
    </div>`;
}

function bindFriendSelect(root, onChange) {
  const sel = $("select[name=friend]", root);
  const box = $(".new-friend", root);
  const update = () => { box.classList.toggle("hidden", sel.value !== "__new"); onChange?.(); };
  sel.addEventListener("change", update);
  $$(".new-friend input", root).forEach(i => i.addEventListener("input", () => onChange?.()));
  update();
}

const newFriendData = f => ({ name: f.name, email: f.email || "", ownerEmail: myEmail(), createdAt: serverTimestamp() });

function readFriend(root) {
  const v = $("select[name=friend]", root).value;
  if (v === "__new") {
    const name = $("input[name=newFriendName]", root).value.trim();
    const email = $("input[name=newFriendEmail]", root).value.trim();
    return name ? { isNew: true, id: newId(), name, email } : null;
  }
  const f = friendById(v);
  return f ? { isNew: false, id: f.id, name: f.name, email: f.email || "" } : null;
}

// Prise de photo / galerie. get() → { changed, removed, image: { full, thumb } }
function photoPicker(initialSrc) {
  return `
    <div class="photo-pick" data-photo>
      <div class="photo-preview ${initialSrc ? "" : "hidden"}">
        <img alt="Photo de l’objet" ${initialSrc ? `src="${esc(initialSrc)}"` : ""}>
        <button type="button" class="icon-btn photo-remove" aria-label="Retirer la photo"><i class="fa-solid fa-xmark"></i></button>
      </div>
      <div class="photo-buttons">
        <label class="btn btn-ghost btn-small"><i class="fa-solid fa-camera" aria-hidden="true"></i>Prendre une photo
          <input type="file" accept="image/*" capture="environment" hidden></label>
        <label class="btn btn-ghost btn-small"><i class="fa-solid fa-image" aria-hidden="true"></i>Galerie
          <input type="file" accept="image/*" hidden></label>
      </div>
    </div>`;
}

function mountPhotoPicker(root) {
  const box = $("[data-photo]", root);
  const preview = $(".photo-preview", box);
  const img = $("img", preview);
  const out = { changed: false, removed: false, image: null, busy: false };
  $$("input[type=file]", box).forEach(input => input.addEventListener("change", async () => {
    const file = input.files?.[0];
    input.value = "";
    if (!file) return;
    out.busy = true;
    box.classList.add("is-busy");
    try {
      out.image = await prepareImage(file);
      out.changed = true; out.removed = false;
      img.src = out.image.thumb;
      preview.classList.remove("hidden");
    } catch {
      toast("Cette image ne peut pas être lue. Essaie une photo JPEG ou PNG.", true);
    } finally {
      out.busy = false;
      box.classList.remove("is-busy");
    }
  }));
  $(".photo-remove", box).addEventListener("click", () => {
    out.image = null; out.changed = true; out.removed = true;
    img.removeAttribute("src");
    preview.classList.add("hidden");
  });
  return out;
}

// Cadre de signature
function signatureBlock(id, who) {
  return `
    <div class="sign-block" id="${id}">
      <p class="sign-legend" data-legend></p>
      <div class="sig-frame">
        <canvas class="sig-canvas" aria-label="Zone de signature"></canvas>
        <span class="sig-hint" aria-hidden="true">Signez ici</span>
        <span class="sig-line" aria-hidden="true"><i>×</i></span>
        <button type="button" class="link-btn sig-clear">Effacer</button>
      </div>
      <p class="sig-who">Signature de <strong data-who>${esc(who)}</strong></p>
    </div>`;
}

function mountSignature(root, registry) {
  const frame = $(".sig-frame", root);
  const pad = createSignaturePad($(".sig-canvas", root), {
    onChange: has => frame.classList.toggle("has-ink", has)
  });
  $(".sig-clear", root).addEventListener("click", () => pad.clear());
  registry.push(pad);
  return pad;
}

/* =========================================================
   Fichiers (photos et signatures) : chargés à la demande
   ========================================================= */

const fileCache = new Map();
const fileKey = (loan, fileId) => `${loan._uid}/${loan.id}/${fileId}`;
function loadFile(loan, fileId) {
  const key = fileKey(loan, fileId);
  if (!fileCache.has(key)) {
    fileCache.set(key, getDoc(fileDoc(loan, fileId))
      .then(s => (s.exists() ? s.data().data : null))
      .catch(() => { fileCache.delete(key); return null; }));
  }
  return fileCache.get(key);
}

function hydrateFiles(root) {
  $$("img[data-file]", root).forEach(async img => {
    const [uid, id, fileId] = img.dataset.file.split("/");
    const src = await loadFile({ _uid: uid, id }, fileId);
    if (src) { img.src = src; img.closest(".is-loading")?.classList.remove("is-loading"); }
    else img.closest(".is-loading")?.classList.add("is-missing");
  });
}

/* =========================================================
   Connexion : Google ou e-mail
   ========================================================= */

const AUTH_ERRORS = {
  "auth/invalid-credential": "E-mail ou mot de passe incorrect.",
  "auth/wrong-password": "E-mail ou mot de passe incorrect.",
  "auth/user-not-found": "E-mail ou mot de passe incorrect.",
  "auth/email-already-in-use": "Un compte existe déjà avec cet e-mail. Connecte-toi ou réinitialise le mot de passe.",
  "auth/weak-password": "Le mot de passe doit faire au moins 6 caractères.",
  "auth/invalid-email": "Cette adresse e-mail n’est pas valide.",
  "auth/missing-password": "Indique ton mot de passe.",
  "auth/network-request-failed": "Pas de connexion réseau. Réessaie une fois en ligne.",
  "auth/too-many-requests": "Trop de tentatives. Patiente quelques minutes puis réessaie.",
  "auth/unauthorized-domain": "Ce domaine n’est pas autorisé : ajoute-le dans Firebase › Authentication › Paramètres › Domaines autorisés.",
  "auth/operation-not-allowed": "Cette méthode de connexion n’est pas activée dans Firebase › Authentication."
};

function showLoginError(err) {
  if (!err || ["auth/popup-closed-by-user", "auth/cancelled-popup-request"].includes(err.code)) return;
  const el = $("#login-error");
  el.textContent = AUTH_ERRORS[err.code] || `Connexion impossible (${err.code || err.message}).`;
  el.classList.remove("hidden");
}
const clearLoginError = () => $("#login-error").classList.add("hidden");

const isStandalone = () => matchMedia("(display-mode: standalone)").matches || navigator.standalone;

$("#btn-login-google").addEventListener("click", async () => {
  clearLoginError();
  try {
    if (isStandalone()) return await signInWithRedirect(auth, googleProvider);
    await signInWithPopup(auth, googleProvider);
  } catch (err) {
    if (err.code === "auth/popup-blocked") return signInWithRedirect(auth, googleProvider);
    showLoginError(err);
  }
});

let signupMode = false;
function setSignupMode(on) {
  signupMode = on;
  const form = $("#email-form");
  $(".field--name", form).classList.toggle("hidden", !on);
  $("#btn-email-submit").textContent = on ? "Créer mon compte" : "Se connecter";
  $("#btn-toggle-signup").textContent = on ? "J’ai déjà un compte" : "Créer un compte";
  $("input[name=password]", form).autocomplete = on ? "new-password" : "current-password";
  clearLoginError();
}
$("#btn-toggle-signup").addEventListener("click", () => setSignupMode(!signupMode));

$("#email-form").addEventListener("submit", async e => {
  e.preventDefault();
  clearLoginError();
  const f = e.currentTarget;
  const email = f.email.value.trim();
  const password = f.password.value;
  const btn = $("#btn-email-submit");
  btn.disabled = true;
  try {
    if (signupMode) {
      const name = f.name.value.trim();
      if (!name) {
        const el = $("#login-error");
        el.textContent = "Indique ton prénom : il apparaît sur les reçus.";
        el.classList.remove("hidden");
        return;
      }
      const cred = await createUserWithEmailAndPassword(auth, email, password);
      await updateProfile(cred.user, { displayName: name });
      sendEmailVerification(cred.user).catch(() => {});
      renderAccountBits();
    } else {
      await signInWithEmailAndPassword(auth, email, password);
    }
  } catch (err) {
    showLoginError(err);
  } finally {
    btn.disabled = false;
  }
});

$("#btn-reset").addEventListener("click", async () => {
  clearLoginError();
  const email = $("#email-form").email.value.trim();
  if (!email) {
    const el = $("#login-error");
    el.textContent = "Indique ton e-mail ci-dessus, puis appuie de nouveau sur « Mot de passe oublié ».";
    el.classList.remove("hidden");
    return;
  }
  try {
    await sendPasswordResetEmail(auth, email);
    toast("E-mail de réinitialisation envoyé, s’il existe un compte à cette adresse.");
  } catch (err) { showLoginError(err); }
});

/* =========================================================
   Données
   ========================================================= */

// Documents d'une requête, avec l'uid du compte qui les range
const fromSnap = snap => snap.docs.map(d => ({ ...d.data(), id: d.id, _uid: d.ref.parent.parent.id }));

// Cinq écoutes, fusionnées dans state.friends et state.loans :
//  - ownFriends, ownLoans : ce qui est rangé sous l'uid connecté (marche même sans e-mail vérifié) ;
//  - mailFriends, mailLoans : ce que j'ai noté sous un autre compte avec le même e-mail ;
//  - sharedLoans : les prêts qu'un ami a notés avec mon e-mail.
function subscribe() {
  state.unsub.forEach(u => u());
  state.unsub = [];
  state.ready = {};
  state.raw = {};
  const me = myEmail();
  let warned = false;

  const listen = (key, ref, errorText) => {
    state.ready[key] = false;
    state.raw[key] = [];
    state.unsub.push(onSnapshot(ref, snap => {
      state.raw[key] = fromSnap(snap);
      state.ready[key] = true;
      dataChanged();
    }, err => {
      console.error(key, err);
      state.raw[key] = [];
      state.ready[key] = true;
      if (errorText && !warned) { warned = true; toast(errorText, true); }
      dataChanged();
    }));
  };

  listen("ownFriends", userCol("friends"), "Lecture des amis impossible.");
  listen("ownLoans", userCol("loans"), "Lecture des prêts impossible.");
  if (me) {
    const shareError = "Les prêts partagés ne peuvent pas être lus : déploie les règles et index Firestore (firebase deploy --only firestore).";
    listen("mailFriends", query(collectionGroup(db, "friends"), where("ownerEmail", "==", me)), shareError);
    listen("mailLoans", query(collectionGroup(db, "loans"), where("ownerEmail", "==", me)), shareError);
    listen("sharedLoans", query(collectionGroup(db, "loans"), where("sharedWith", "==", me)), shareError);
  }
}

const dataReady = () => Object.keys(state.ready).length > 0 && Object.values(state.ready).every(Boolean);

// Un prêt noté par un ami, vu de mon côté : le sens s'inverse et « l'ami », c'est son auteur.
// Si l'auteur est dans ma liste d'amis (même e-mail), le prêt se range sous sa fiche.
function friendView(l) {
  const ownerEmail = normEmail(l.ownerEmail);
  const known = ownerEmail && state.friends.find(f => normEmail(f.email) === ownerEmail);
  return {
    ...l,
    _role: "friend",
    direction: L.isBorrowed(l) ? "lent" : "borrowed",
    friendId: known ? known.id : `@${ownerEmail}`,
    friendName: ownerLabel(l),
    friendEmail: ownerEmail,
    notify: true
  };
}

function mergeData() {
  const r = state.raw;
  const byPath = (lists, role) => {
    const m = new Map();
    lists.forEach(list => (list || []).forEach(x => m.set(`${x._uid}/${x.id}`, role ? { ...x, _role: role } : x)));
    return m;
  };
  state.friends = [...byPath([r.ownFriends, r.mailFriends]).values()];
  // Mes prêts passent après les prêts partagés : s'il y a doublon, c'est moi l'auteur
  const loans = byPath([r.sharedLoans], "friend");
  byPath([r.ownLoans, r.mailLoans], "owner").forEach((v, k) => loans.set(k, v));
  state.loans = [...loans.values()].map(l => (l._role === "friend" ? friendView(l) : l));
}

function dataChanged() {
  mergeData();
  if (dataReady()) {
    syncLoans(state.loans.map(l => ({ ...l, friendName: friendName(l) })));
    backfill();
  }
  rerender();
}

// Les prêts et amis créés avant le partage reçoivent l'e-mail de leur auteur (ownerEmail),
// son nom (ownerName) et l'e-mail de l'ami (sharedWith) : c'est ce qui permet de les retrouver
// depuis un autre compte. Même chose quand l'e-mail d'un ami change.
const fixing = new Set();
function backfill() {
  const me = myEmail();
  const once = (key, run) => { if (!fixing.has(key)) { fixing.add(key); run().catch(e => console.warn("Mise à jour du partage", e)); } };
  for (const l of state.loans) {
    if (!isMine(l)) continue;
    const f = friendById(l.friendId);
    const email = f ? (f.email || "") : (l.friendEmail || "");
    const want = { sharedWith: normEmail(email) || null };
    if (f) want.friendEmail = email;
    if (!l.ownerName) want.ownerName = myName();
    if (me && !l.ownerEmail) want.ownerEmail = me;
    const patch = {};
    for (const [k, v] of Object.entries(want)) if ((l[k] ?? null) !== (v ?? null)) patch[k] = v;
    if (Object.keys(patch).length) once(`${l._uid}/${l.id}:${JSON.stringify(patch)}`, () => updateDoc(loanRef(l), patch));
  }
  if (me) {
    for (const f of state.friends) {
      if (!f.ownerEmail && f._uid === state.user.uid) once(`f/${f.id}`, () => updateDoc(friendRef(f), { ownerEmail: me }));
    }
  }
}

// Profil minimal (users/{uid}) : la Cloud Function y trouve l'e-mail pour réunir les appareils
// d'une même personne connectée sous plusieurs comptes.
function writeProfile() {
  if (!state.user) return;
  setDoc(doc(db, "users", state.user.uid), { email: myEmail(), name: myName().slice(0, 80), seenAt: serverTimestamp() }, { merge: true })
    .catch(e => console.warn("Profil", e));
}

// Après avoir cliqué le lien de confirmation : on relit le compte et on rafraîchit le jeton,
// qui porte l'information « e-mail vérifié » lue par les règles Firestore.
async function refreshVerification({ quiet = false } = {}) {
  const u = auth.currentUser;
  if (!u) return false;
  try {
    await u.reload();
    if (!u.emailVerified) {
      if (!quiet) toast("Adresse pas encore confirmée : clique le lien reçu par e-mail, puis réessaie.", true);
      return false;
    }
    await u.getIdToken(true);
    state.user = u;
    writeProfile();
    subscribe();
    render();
    if (!quiet) toast("Adresse confirmée : les prêts partagés avec toi arrivent.");
    return true;
  } catch (e) {
    console.error(e);
    if (!quiet) toast("Vérification impossible. Réessaie une fois en ligne.", true);
    return false;
  }
}

function verifyBanner() {
  if (!needsVerification()) return "";
  return `
    <section class="notice notice--verify">
      <p><i class="fa-solid fa-envelope-circle-check" aria-hidden="true"></i>
        Confirme ton adresse <strong>${esc(state.user.email)}</strong> pour retrouver les prêts que tes amis ont notés avec elle.
        Le lien de confirmation t’a été envoyé par e-mail.</p>
      <div class="notice-actions">
        <button class="btn btn-primary btn-small" type="button" data-verify="check">C’est fait</button>
        <button class="btn btn-ghost btn-small" type="button" data-verify="send">Renvoyer l’e-mail</button>
      </div>
    </section>`;
}

function bindVerifyBanner(root) {
  $$("[data-verify]", root).forEach(b => b.addEventListener("click", async () => {
    b.disabled = true;
    if (b.dataset.verify === "check") await refreshVerification();
    else {
      try { await sendEmailVerification(auth.currentUser); toast("E-mail de confirmation envoyé."); }
      catch (e) { console.error(e); toast(e.code === "auth/too-many-requests" ? "Trop de demandes : patiente quelques minutes." : "Envoi impossible pour l’instant.", true); }
    }
    b.disabled = false;
  }));
}

/* =========================================================
   Navigation
   ========================================================= */

function parseRoute() {
  const h = location.hash.replace(/^#\/?/, "");
  const [path, qs] = h.split("?");
  const parts = path.split("/").filter(Boolean);
  const query = new URLSearchParams(qs || "");
  if (parts[0] === "rendus") return { name: "closed", query };
  if (parts[0] === "amis") return { name: "friends", query };
  if (parts[0] === "nouveau") return { name: "new", query };
  if (parts[0] === "l" && parts[1]) return { name: "loan", id: decodeURIComponent(parts[1]), query };
  return { name: "home", query };
}

// Un changement de données ne redessine pas le formulaire de prêt en cours de saisie
function rerender() {
  if (!state.user) return;
  if (state.route?.name === "new" && state.route.mounted) return;
  render();
}

function setTopbar({ title, kicker = "", back = false, tab = null, fab = null }) {
  $("#topbar-title").textContent = title;
  $("#topbar-kicker").textContent = kicker;
  $("#btn-back").classList.toggle("hidden", !back);
  $("#btn-home").classList.toggle("hidden", back);
  $$(".tabbar a").forEach(a => a.classList.toggle("is-active", a.dataset.tab === tab));
  const f = $("#fab");
  if (fab) {
    f.innerHTML = `<i class="fa-solid fa-${fab.icon}" aria-hidden="true"></i><span>${esc(fab.label)}</span>`;
    f.onclick = fab.action;
    f.classList.remove("hidden");
  } else {
    f.classList.add("hidden");
    f.onclick = null;
  }
}

function render() {
  state.pads.forEach(p => p.destroy());
  state.pads = [];
  const route = parseRoute();
  state.route = route;
  const view = $("#view");
  if (!dataReady()) {
    setTopbar({ title: "Bons Comptes" });
    view.innerHTML = `<div class="loading"><svg class="brand-mark brand-mark--lg"><use href="#mark"/></svg></div>`;
    return;
  }
  if (route.name === "home") renderHome(view);
  else if (route.name === "closed") renderClosed(view);
  else if (route.name === "friends") renderFriends(view);
  else if (route.name === "new") { renderNew(view, route); route.mounted = true; }
  else if (route.name === "loan") renderLoan(view, route.id);
  hydrateFiles(view);
}

window.addEventListener("hashchange", () => {
  closeAllSheets();
  render();
  window.scrollTo(0, 0);
  $("#view").focus({ preventScroll: true });
});

// Retour : page précédente si on a navigué dans l'appli, sinon accueil
let navDepth = 0;
window.addEventListener("hashchange", () => { navDepth++; });
$("#btn-back").addEventListener("click", () => {
  if (navDepth > 0) history.back();
  else location.hash = "#/";
});
$("#btn-account").addEventListener("click", openAccountSheet);

/* =========================================================
   Cartes de prêt
   ========================================================= */

function dueChip(loan) {
  if (!L.isOpen(loan)) {
    return loan.closedAt ? `<span class="chip chip--done"><i class="fa-solid fa-check" aria-hidden="true"></i>Rendu le ${fmtDayShort(L.dayKey(loan.closedAt))}</span>` : "";
  }
  if (!loan.dueDay) return "";
  const left = L.daysLeft(loan);
  if (left < 0) return `<span class="chip chip--late">Retard ${L.fmtInt(-left)} j</span>`;
  if (left === 0) return `<span class="chip chip--soon">À ${L.verbReturn(loan)} aujourd’hui</span>`;
  if (left <= 3) return `<span class="chip chip--soon">Retour le ${fmtDayShort(loan.dueDay)}</span>`;
  return `<span class="chip">Retour le ${fmtDayShort(loan.dueDay)}</span>`;
}

function loanThumb(loan, cls = "loan-thumb") {
  if (loan.photoThumb) return `<span class="${cls}"><img src="${esc(loan.photoThumb)}" alt=""></span>`;
  return `<span class="${cls} ${cls}--icon kind-${loan.kind}"><i class="fa-solid fa-${loanIcon(loan)}" aria-hidden="true"></i></span>`;
}

function loanCard(loan) {
  const open = L.isOpen(loan);
  const rem = L.remaining(loan);
  const tot = L.total(loan);
  const who = `${whoLabel(loan)} <b>${esc(friendName(loan))}</b>`;
  let value;
  if (!open) value = `<strong>${esc(L.fmtValue(loan, tot))}</strong>`;
  else if (loan.nature === "money") value = `<strong>${esc(L.fmtMoney(rem))}</strong>${rem !== tot ? `<small>sur ${esc(L.fmtMoney(tot))}</small>` : ""}`;
  else value = tot > 1 ? `<strong>${L.fmtInt(rem)}</strong><small>sur ${L.fmtInt(tot)}</small>` : "";
  return `
    <a class="loan-card ${dirClass(loan)} ${L.isLate(loan) ? "is-late" : ""} ${open ? "" : "is-closed"}" href="#/l/${encodeURIComponent(loan.id)}">
      ${loanThumb(loan)}
      <span class="loan-main">
        <span class="loan-title">${esc(loan.title)}</span>
        <span class="loan-who">${who}</span>
        ${isMine(loan) ? "" : `<span class="chip chip--shared"><i class="fa-solid fa-link" aria-hidden="true"></i>Noté par ${esc(ownerLabel(loan))}</span>`}
        ${dueChip(loan)}
      </span>
      <span class="loan-value">${value}</span>
    </a>`;
}

const sortOpen = (a, b) => {
  const da = a.dueDay || "9999", dbb = b.dueDay || "9999";
  if (da !== dbb) return da < dbb ? -1 : 1;
  return (b.lentDay || "").localeCompare(a.lentDay || "");
};

function matchFilter(loan, f) {
  if (f === "all") return true;
  if (f === "money" || f === "item") return loan.nature === f;
  if (f === "lent" || f === "borrowed") return L.direction(loan) === f;
  return loan.kind === f;
}

/* =========================================================
   Vue : en cours
   ========================================================= */

// Ce qui reste dû dans un sens : somme d'argent, nombre d'objets, nombre de personnes
function sums(list) {
  return {
    money: list.filter(l => l.nature === "money").reduce((s, l) => s + L.remaining(l), 0),
    items: list.filter(l => l.nature === "item").reduce((s, l) => s + L.remaining(l), 0),
    people: new Set(list.map(l => l.friendId)).size
  };
}

function splitSide(dir, label, list) {
  const t = sums(list);
  const itemsText = n => `${L.fmtInt(n)} ${plural(n, "objet", "objets")}`;
  const value = t.money ? L.fmtMoney(t.money) : t.items ? itemsText(t.items) : "Rien";
  const extra = [];
  if (t.money && t.items) extra.push(`et ${itemsText(t.items)}`);
  if (t.people) extra.push(`${L.fmtInt(t.people)} ${plural(t.people, "personne", "personnes")}`);
  return `
    <button type="button" class="split-side dir-${dir} ${state.filter === dir ? "is-active" : ""}" data-filter="${state.filter === dir ? "all" : dir}" aria-pressed="${state.filter === dir}">
      <span class="split-label"><i class="fa-solid fa-${dir === "lent" ? "arrow-up" : "arrow-down"}" aria-hidden="true"></i>${label}</span>
      <strong class="split-value">${esc(value)}</strong>
      <span class="split-extra">${esc(extra.join(", ") || (dir === "lent" ? "Personne ne te doit rien" : "Tu ne dois rien"))}</span>
    </button>`;
}

function renderHome(view) {
  setTopbar({
    title: "Bons Comptes", tab: "home",
    fab: { icon: "plus", label: "Nouveau prêt", action: () => (location.hash = "#/nouveau") }
  });
  const open = state.loans.filter(L.isOpen);
  if (!open.length) {
    view.innerHTML = `${verifyBanner()}
      <section class="empty">
        <h2 class="display">Aucun prêt en cours.</h2>
        <p class="lead">Note ce que tu prêtes à tes proches et ce qu’ils te prêtent, objet ou argent. Celui qui reçoit signe au départ, celui qui récupère signe au retour.</p>
        <a class="btn btn-primary" href="#/nouveau"><i class="fa-solid fa-plus" aria-hidden="true"></i>Nouveau prêt</a>
      </section>`;
    bindVerifyBanner(view);
    return;
  }
  const list = open.filter(l => matchFilter(l, state.filter));
  const late = list.filter(l => L.isLate(l)).sort(sortOpen);
  const current = list.filter(l => !L.isLate(l)).sort(sortOpen);

  view.innerHTML = `${verifyBanner()}
    <div class="split">
      ${splitSide("lent", "On te doit", open.filter(l => !isBorrowed(l)))}
      ${splitSide("borrowed", "Tu dois", open.filter(isBorrowed))}
    </div>
    <div class="filters" role="tablist" aria-label="Filtrer">
      ${FILTERS.map(([v, label]) => `<button type="button" role="tab" class="filter ${state.filter === v ? "is-active" : ""}" aria-selected="${state.filter === v}" data-filter="${v}">${label}</button>`).join("")}
    </div>
    ${late.length ? `
      <section class="group group--late">
        <h3 class="group-title">En retard <span class="count">${late.length}</span></h3>
        <div class="loan-list">${late.map(loanCard).join("")}</div>
      </section>` : ""}
    <section class="group">
      <h3 class="group-title">En cours <span class="count">${current.length}</span></h3>
      <div class="loan-list">${current.map(loanCard).join("") || `<p class="muted list-empty">Rien dans cette catégorie.</p>`}</div>
    </section>`;

  $$("[data-filter]", view).forEach(b => b.addEventListener("click", () => {
    state.filter = b.dataset.filter;
    render();
  }));
  bindVerifyBanner(view);
}

/* =========================================================
   Vue : rendus
   ========================================================= */

function renderClosed(view) {
  setTopbar({ title: "Rendus", kicker: "comptes soldés", tab: "closed" });
  const closed = state.loans.filter(l => !L.isOpen(l)).sort((a, b) => (b.closedAt || 0) - (a.closedAt || 0));
  view.innerHTML = closed.length ? `
    <p class="overview">${L.fmtInt(closed.length)} ${plural(closed.length, "prêt soldé", "prêts soldés")}. Les reçus signés restent consultables.</p>
    <div class="loan-list">${closed.map(loanCard).join("")}</div>` : `
    <section class="empty">
      <h2 class="display">Aucun retour pour l’instant.</h2>
      <p class="lead">Quand un prêt est rendu ou remboursé en entier, il arrive ici avec son reçu signé.</p>
    </section>`;
}

/* =========================================================
   Vue : amis
   ========================================================= */

function friendOwes(friendId) {
  const open = state.loans.filter(l => l.friendId === friendId && L.isOpen(l));
  const text = list => {
    const t = sums(list);
    const parts = [];
    if (t.money) parts.push(L.fmtMoney(t.money));
    if (t.items) parts.push(`${L.fmtInt(t.items)} ${plural(t.items, "objet", "objets")}`);
    return parts.join(" et ");
  };
  return {
    open,
    owesMe: text(open.filter(l => !isBorrowed(l))),
    iOwe: text(open.filter(isBorrowed)),
    late: open.some(l => L.isLate(l))
  };
}

function renderFriends(view) {
  setTopbar({
    title: "Amis", kicker: "et famille", tab: "friends",
    fab: { icon: "user-plus", label: "Ajouter un ami", action: () => openFriendSheet() }
  });
  const friends = [...state.friends].sort((a, b) => a.name.localeCompare(b.name, "fr"));
  if (!friends.length) {
    view.innerHTML = `
      <section class="empty">
        <h2 class="display">Ta liste d’amis est vide.</h2>
        <p class="lead">Ajoute les proches à qui tu prêtes et qui te prêtent. Avec leur e-mail, ils retrouvent vos prêts en se connectant à Bons Comptes, et reçoivent le récap.</p>
        <button class="btn btn-primary" type="button" data-add><i class="fa-solid fa-user-plus" aria-hidden="true"></i>Ajouter un ami</button>
      </section>`;
    $("[data-add]", view).addEventListener("click", () => openFriendSheet());
    return;
  }
  view.innerHTML = `<div class="friend-list">${friends.map(f => {
    const o = friendOwes(f.id);
    return `
      <button type="button" class="friend-card ${o.late ? "is-late" : ""}" data-friend="${esc(f.id)}">
        <span class="avatar">${esc(initials(f.name))}</span>
        <span class="friend-main">
          <span class="friend-name">${esc(f.name)}</span>
          <span class="friend-mail">${esc(f.email || "Pas d’e-mail")}</span>
        </span>
        <span class="friend-owes">
          ${o.owesMe ? `<span class="dir-lent">Te doit ${esc(o.owesMe)}</span>` : ""}
          ${o.iOwe ? `<span class="dir-borrowed">Tu lui dois ${esc(o.iOwe)}</span>` : ""}
          ${!o.owesMe && !o.iOwe ? `<span class="muted">Rien en cours</span>` : ""}
          ${o.late ? `<span class="stamp stamp--late stamp--sm">Retard</span>` : ""}
        </span>
      </button>`;
  }).join("")}</div>`;
  $$("[data-friend]", view).forEach(b => b.addEventListener("click", () => openFriendSheet(friendById(b.dataset.friend))));
}

/* =========================================================
   Vue : nouveau prêt (avec signature de l'ami)
   ========================================================= */

// Le remboursement en plusieurs fois ne concerne que l'argent
const DIVISIBLE_OPTS = [["once", "En une fois"], ["several", "En plusieurs fois"]];
const DIR_OPTS = [["lent", "Je prête", "arrow-up", "dir-lent"], ["borrowed", "J’emprunte", "arrow-down", "dir-borrowed"]];

function renderNew(view, route) {
  setTopbar({ title: "Nouveau prêt", kicker: "à faire signer", back: true });
  const today = L.dayKey();
  const preFriend = route.query.get("ami") || "";
  const preDir = route.query.get("sens") === "emprunt" ? "borrowed" : "lent";

  view.innerHTML = `
    <form class="loan-form dir-${preDir}" novalidate>
      <fieldset class="form-block">
        <legend class="form-title">Dans quel sens</legend>
        ${seg("direction", DIR_OPTS, preDir, "seg--dir")}
        <p class="hint" data-dir-hint></p>
      </fieldset>

      <fieldset class="form-block">
        <legend class="form-title" data-what-title>Ce que tu prêtes</legend>
        ${seg("kind", [["loan", "Prêt", "hand-holding-heart"], ["advance", "Avance", "hand-holding-dollar"]], "loan")}
        <p class="hint" data-kind-hint></p>
        ${seg("nature", [["item", "Objet", "box-open"], ["money", "Argent", "euro-sign"]], "item")}
      </fieldset>

      <fieldset class="form-block">
        <legend class="form-title">Description</legend>
        ${photoPicker("")}
        <label class="field"><span>Titre</span><input name="title" maxlength="120" required placeholder="Perceuse, livre, 50 € pour le loyer…" autocomplete="off"></label>
        <label class="field"><span>Détails <em>(facultatif)</em></span><textarea name="description" rows="2" maxlength="1000" placeholder="État, accessoires, raison de l’avance…"></textarea></label>
        <div class="row">
          <label class="field field--money hidden"><span>Montant</span>
            <span class="input-suffix"><input name="amount" inputmode="decimal" placeholder="0,00" autocomplete="off"><i>€</i></span></label>
          <label class="field field--qty"><span>Quantité</span><input name="quantity" type="number" min="1" max="9999" step="1" value="1" inputmode="numeric"></label>
        </div>
        <div class="field field--divisible hidden">
          <span>Remboursement</span>
          ${seg("divisible", DIVISIBLE_OPTS, "once")}
          <p class="hint" data-div-hint></p>
        </div>
      </fieldset>

      <fieldset class="form-block">
        <legend class="form-title" data-who-title>À qui</legend>
        <label class="field"><span>Ami</span>${friendSelect(preFriend)}</label>
        <div class="row">
          <label class="field"><span>Date du prêt</span><input name="lentDay" type="date" value="${today}" max="${today}" required></label>
          <label class="field"><span>À rendre le <em>(facultatif)</em></span><input name="dueDay" type="date" min="${today}"></label>
        </div>
        <div class="quick">
          <button type="button" class="chip-btn" data-due="7">Dans 1 semaine</button>
          <button type="button" class="chip-btn" data-due="m1">Dans 1 mois</button>
          <button type="button" class="chip-btn" data-due="">Pas de date</button>
        </div>
      </fieldset>

      <fieldset class="form-block form-block--sign">
        <legend class="form-title">Signature au départ</legend>
        <p class="hint" data-sign-hint></p>
        ${signatureBlock("sign-out", "ton ami")}
      </fieldset>

      <p class="form-error hidden" role="alert"></p>
      <button class="btn btn-primary btn-block btn-lg" type="submit"><i class="fa-solid fa-file-signature" aria-hidden="true"></i>Enregistrer le prêt</button>
    </form>`;

  const form = $("form", view);
  const photo = mountPhotoPicker(form);
  const pad = mountSignature($("#sign-out", form), state.pads);
  const err = $(".form-error", form);

  const val = () => {
    const nature = radioValue(form, "nature");
    return {
      direction: radioValue(form, "direction"),
      kind: radioValue(form, "kind"),
      nature,
      title: form.title.value.trim(),
      amount: parseAmount(form.amount.value),
      quantity: Math.max(1, Math.floor(Number(form.quantity.value) || 1)),
      divisible: nature === "money" && radioValue(form, "divisible") === "several",
      friend: readFriend(form),
      lentDay: form.lentDay.value || today,
      dueDay: form.dueDay.value || null
    };
  };
  // Qui signe au départ : celui qui reçoit
  const signerOf = v => (v.direction === "borrowed" ? myName() : (v.friend?.name || "ton ami"));

  function refresh() {
    const v = val();
    const borrowed = v.direction === "borrowed";
    const friend = v.friend?.name || "ton ami";
    form.classList.toggle("dir-lent", !borrowed);
    form.classList.toggle("dir-borrowed", borrowed);

    $("[data-dir-hint]", form).textContent = borrowed
      ? "Un proche te confie quelque chose : tu signes en le recevant, il signe quand tu le lui rends."
      : "Tu confies quelque chose à un proche : il signe en le recevant, tu signes quand il te le rend.";
    $("[data-what-title]", form).textContent = borrowed ? "Ce que tu reçois" : "Ce que tu prêtes";
    $("[data-who-title]", form).textContent = borrowed ? "De qui" : "À qui";
    $("[data-kind-hint]", form).textContent = v.kind === "advance"
      ? (borrowed
        ? "Une avance : ton ami a payé ou fourni quelque chose pour toi, tu le lui rends ensuite."
        : "Une avance : tu as payé ou fourni quelque chose pour ton ami, il te le rend ensuite.")
      : "Un prêt revient : l’objet est rendu, la somme remboursée.";

    const money = v.nature === "money";
    $(".field--money", form).classList.toggle("hidden", !money);
    $(".field--qty", form).classList.toggle("hidden", money);
    $(".field--divisible", form).classList.toggle("hidden", !money);
    $("[data-div-hint]", form).textContent = v.divisible
      ? (borrowed ? "Tu peux rembourser par morceaux : chaque versement est signé." : "Ton ami peut rembourser par morceaux : chaque versement est signé.")
      : "La somme est remboursée en une seule fois.";

    const signer = signerOf(v);
    $("[data-who]", form).textContent = signer;
    $("[data-sign-hint]", form).textContent = borrowed
      ? `C’est toi qui signes : tu confirmes ce que ${friend} te confie.`
      : `Tends le téléphone à ${friend}, qui signe dans le cadre pour confirmer ce qui lui est confié.`;
    const loanish = { ...v, amount: Number.isFinite(v.amount) ? v.amount : 0, title: v.title || "…" };
    const what = money && !(v.amount > 0) ? "la somme indiquée" : whatText(loanish);
    const due = v.dueDay ? `, à ${L.verbReturn(v)} au plus tard le ${fmtDay(v.dueDay)}` : "";
    $("[data-legend]", form).textContent = departureText(v, friend, what, due);
  }

  form.addEventListener("input", refresh);
  form.addEventListener("change", refresh);
  bindFriendSelect(form, refresh);
  $$("[data-due]", form).forEach(b => b.addEventListener("click", () => {
    const base = form.lentDay.value > today ? form.lentDay.value : today;
    const d = b.dataset.due;
    form.dueDay.value = d === "" ? "" : d === "m1" ? L.addMonthsKey(base, 1) : L.addDaysKey(base, Number(d));
    refresh();
  }));
  refresh();

  form.addEventListener("submit", async e => {
    e.preventDefault();
    const v = val();
    const borrowed = v.direction === "borrowed";
    const fail = msg => { err.textContent = msg; err.classList.remove("hidden"); err.scrollIntoView({ block: "center", behavior: "smooth" }); };
    err.classList.add("hidden");
    if (photo.busy) return fail("La photo est encore en préparation, patiente une seconde.");
    if (!v.title) return fail("Donne un titre au prêt (ex. « Perceuse » ou « Avance resto »).");
    if (v.nature === "money" && !(v.amount > 0)) return fail(borrowed ? "Indique le montant reçu." : "Indique le montant prêté.");
    if (!v.friend) return fail(borrowed ? "Choisis l’ami qui te prête, ou ajoute-le." : "Choisis l’ami à qui tu prêtes, ou ajoute-le.");
    if (v.dueDay && v.dueDay < v.lentDay) return fail("La date de retour doit venir après la date du prêt.");
    if (pad.isEmpty()) return fail(borrowed ? "Signe dans le cadre avant d’enregistrer." : `${v.friend.name} doit signer dans le cadre avant d’enregistrer.`);

    const btn = $("button[type=submit]", form);
    btn.disabled = true;
    try {
      const loanId = newId();
      const target = { _uid: state.user.uid, id: loanId };
      const sigId = newId();
      const batch = writeBatch(db);
      if (v.friend.isNew) {
        batch.set(userDoc("friends", v.friend.id), newFriendData(v.friend));
      }
      batch.set(fileDoc(target, sigId), { type: "signature", data: pad.toDataURL(), createdAt: serverTimestamp() });
      let photoFileId = null;
      if (photo.image) {
        photoFileId = newId();
        batch.set(fileDoc(target, photoFileId), { type: "photo", data: photo.image.full, createdAt: serverTimestamp() });
      }
      batch.set(userDoc("loans", loanId), {
        direction: v.direction,
        kind: v.kind,
        nature: v.nature,
        title: v.title,
        description: form.description.value.trim(),
        amount: v.nature === "money" ? v.amount : 0,
        quantity: v.nature === "item" ? v.quantity : 1,
        divisible: v.divisible,
        friendId: v.friend.id,
        friendName: v.friend.name,
        friendEmail: v.friend.email || "",
        // Partage : l'ami retrouve le prêt en se connectant avec cet e-mail ; l'auteur, avec le sien
        sharedWith: normEmail(v.friend.email) || null,
        ownerEmail: myEmail(),
        ownerName: myName().slice(0, 80),
        lentDay: v.lentDay,
        dueDay: v.dueDay,
        notify: true,
        photoFileId,
        photoThumb: photo.image?.thumb || null,
        signOut: { fileId: sigId, signedBy: signerOf(v), text: $("[data-legend]", form).textContent, at: Date.now() },
        returns: [],
        status: "open",
        closedAt: null,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp()
      });
      // Pas d'attente du serveur : l'écriture locale suffit (fonctionne hors ligne)
      batch.commit().catch(error => { console.error(error); toast("Enregistrement refusé par le serveur.", true); });
      toast("Prêt enregistré");
      state.route.mounted = false;
      location.replace(`#/l/${loanId}`);
    } catch (error) {
      console.error(error);
      btn.disabled = false;
      fail("Enregistrement impossible. Vérifie ta connexion et réessaie.");
    }
  });
}

/* =========================================================
   Vue : un prêt (le reçu)
   ========================================================= */

function renderLoan(view, id) {
  const loan = state.loans.find(l => l.id === id);
  if (!loan) {
    setTopbar({ title: "Prêt introuvable", back: true });
    view.innerHTML = `<section class="empty"><h2 class="display">Ce prêt n’existe plus.</h2>
      <p class="lead">Il a peut-être été supprimé depuis un autre appareil.</p>
      <a class="btn btn-ghost" href="#/">Revenir aux prêts</a></section>`;
    return;
  }
  const open = L.isOpen(loan);
  const tot = L.total(loan);
  const rem = L.remaining(loan);
  const back = tot - rem;
  const name = friendName(loan);
  setTopbar({ title: loan.title, kicker: kindLabel(loan), back: true });

  const late = L.isLate(loan);
  const pct = tot ? Math.round((back / tot) * 100) : 0;
  const returns = [...(loan.returns || [])].sort((a, b) => (a.at || 0) - (b.at || 0));

  view.innerHTML = `
    <div class="${dirClass(loan)}">
    <section class="loan-hero">
      ${loan.photoFileId
        ? `<figure class="hero-photo is-loading"><img data-file="${esc(fileKey(loan, loan.photoFileId))}" alt="Photo : ${esc(loan.title)}"></figure>`
        : `<span class="hero-icon"><i class="fa-solid fa-${loanIcon(loan)}" aria-hidden="true"></i></span>`}
      <div>
        <span class="dir-pill"><i class="fa-solid fa-${dirIcon(loan)}" aria-hidden="true"></i>${esc(dirLabel(loan))}</span>
        <h2 class="display">${esc(loan.title)}</h2>
        <p class="hero-who">${esc(whoLabel(loan))} <strong>${esc(name)}</strong> le ${fmtDay(loan.lentDay)}</p>
        ${loan.description ? `<p class="lead">${esc(loan.description)}</p>` : ""}
      </div>
    </section>

    ${shareNotice(loan)}

    <section class="balance ${late ? "is-late" : ""} ${open ? "" : "is-closed"}">
      <div class="balance-head">
        <div>
          <span class="balance-label">${open ? esc(balanceLabel(loan)) : "Soldé"}</span>
          <strong class="balance-value">${esc(open ? L.fmtValue(loan, rem) : L.fmtValue(loan, tot))}</strong>
        </div>
        ${open ? (late ? `<span class="stamp stamp--late">Retard ${L.fmtInt(L.daysLate(loan))} j</span>` : "")
               : `<span class="stamp stamp--done"><i class="fa-solid fa-check" aria-hidden="true"></i>Rendu</span>`}
      </div>
      ${tot > 1 || loan.nature === "money" ? `<div class="bar" aria-hidden="true"><span style="width:${pct}%"></span></div>` : ""}
      <p class="balance-meta">
        ${esc(returnModeLabel(loan))}.
        ${back && open ? `Déjà ${loan.nature === "money" ? "remboursé" : "rendu"} : ${esc(L.fmtValue(loan, back))}.` : ""}
        ${open ? esc(dueLine(loan)) + "." : ""}
      </p>
      ${open && canRecordReturn(loan) ? `<button class="btn btn-primary btn-block" type="button" data-return>
          <i class="fa-solid fa-pen-nib" aria-hidden="true"></i>${loan.divisible ? "Enregistrer un retour" : (loan.nature === "money" ? "Marquer comme remboursé" : "Marquer comme rendu")}</button>` : ""}
    </section>

    <article class="receipt" aria-label="Reçu">
      <header class="receipt-head">
        <svg class="brand-mark" aria-hidden="true"><use href="#mark"/></svg>
        <strong>Bons Comptes</strong>
        <span class="receipt-ref">N° ${esc(receiptRef(loan))}</span>
      </header>

      <section class="receipt-part">
        <h3>Départ</h3>
        <dl class="receipt-dl">
          <div><dt>Date</dt><dd>${fmtDay(loan.lentDay)}</dd></div>
          <div><dt>${esc(whoLabel(loan))}</dt><dd>${esc(name)}</dd></div>
          <div><dt>${loan.nature === "money" ? "Montant" : "Objet"}</dt><dd>${esc(loan.nature === "money" ? L.fmtMoney(loan.amount) : (tot > 1 ? `${L.fmtInt(tot)} × ${loan.title}` : loan.title))}</dd></div>
          <div><dt>Retour prévu</dt><dd>${loan.dueDay ? fmtDay(loan.dueDay) : "Sans date"}</dd></div>
        </dl>
        ${loan.signOut ? `
          <figure class="sig">
            ${loan.signOut.text ? `<blockquote>${esc(loan.signOut.text)}</blockquote>` : ""}
            <div class="sig-img is-loading"><img data-file="${esc(fileKey(loan, loan.signOut.fileId))}" alt="Signature de ${esc(loan.signOut.signedBy)}"></div>
            <figcaption>Signé par ${esc(loan.signOut.signedBy)}</figcaption>
          </figure>` : ""}
      </section>

      <section class="receipt-part">
        <h3>Retour${returns.length > 1 ? "s" : ""}</h3>
        ${returns.length ? returns.map(r => `
          <div class="return-item">
            <div class="return-head">
              <strong>${esc(L.fmtValue(loan, r.value))}</strong>
              <span>${fmtDay(r.day)}</span>
            </div>
            ${r.note ? `<p class="return-note">${esc(r.note)}</p>` : ""}
            <figure class="sig">
              ${r.text ? `<blockquote>${esc(r.text)}</blockquote>` : ""}
              <div class="sig-img is-loading"><img data-file="${esc(fileKey(loan, r.fileId))}" alt="Signature de ${esc(r.signedBy)}"></div>
              <figcaption>Signé par ${esc(r.signedBy)}</figcaption>
            </figure>
          </div>`).join("") : `<p class="receipt-empty">Pas encore ${loan.nature === "money" ? "remboursé" : "rendu"}.</p>`}
      </section>
    </article>

    <div class="loan-actions">
      <button class="btn btn-ghost btn-span" type="button" data-recap><i class="fa-solid fa-paper-plane" aria-hidden="true"></i>Envoyer le récap à ${esc(name)}</button>
      <button class="btn btn-ghost" type="button" data-pdf><i class="fa-solid fa-file-pdf" aria-hidden="true"></i>Télécharger le reçu PDF</button>
      <button class="btn btn-ghost" type="button" data-print><i class="fa-solid fa-print" aria-hidden="true"></i>Imprimer le reçu</button>
      ${isMine(loan) ? `
      <button class="btn btn-ghost" type="button" data-edit><i class="fa-solid fa-pen" aria-hidden="true"></i>Modifier</button>
      <button class="btn btn-danger-ghost" type="button" data-delete><i class="fa-solid fa-trash" aria-hidden="true"></i>Supprimer</button>` : ""}
    </div>
    </div>`;

  $("[data-return]", view)?.addEventListener("click", () => openReturnSheet(loan));
  $("[data-recap]", view).addEventListener("click", () => openRecapSheet(loan));
  $("[data-pdf]", view).addEventListener("click", async e => {
    const btn = e.currentTarget;
    btn.disabled = true;
    try { downloadBlob(await makePdf(loan), pdfFileName(loan)); }
    catch (err) { console.error(err); toast("Le PDF n’a pas pu être créé. Réessaie une fois en ligne.", true); }
    finally { btn.disabled = false; }
  });
  $("[data-print]", view).addEventListener("click", () => window.print());
  $("[data-edit]", view)?.addEventListener("click", () => openEditSheet(loan));
  $("[data-delete]", view)?.addEventListener("click", () => deleteLoan(loan));
}

// Qui voit ce prêt, et qui peut le déclarer rendu
function shareNotice(loan) {
  const name = friendName(loan);
  const word = loan.nature === "money" ? "remboursé" : "rendu";
  let icon = "link", text;
  if (!isMine(loan)) {
    const owner = esc(name);
    text = L.isBorrowed(loan)
      ? `${owner} a noté ce prêt avec ton adresse e-mail. ${owner} est le prêteur : c’est à lui de le déclarer ${word}.`
      : `${owner} a noté cet emprunt avec ton adresse e-mail. Tu es le prêteur : c’est toi qui le déclares ${word}, en signant.`;
  } else if (loan.sharedWith) {
    text = `${esc(name)} retrouve ce prêt dans Bons Comptes en se connectant avec <strong>${esc(loan.sharedWith)}</strong>.` +
      (L.isBorrowed(loan) ? ` ${esc(name)} est le prêteur : il confirme le retour depuis son compte, ou en signant sur ton téléphone.` : "");
  } else {
    icon = "user-plus";
    text = `Ajoute l’e-mail de ${esc(name)} (Amis) : il retrouvera ce prêt en se connectant à Bons Comptes.`;
  }
  return `<p class="notice"><i class="fa-solid fa-${icon}" aria-hidden="true"></i><span>${text}</span></p>`;
}

/* =========================================================
   Reçu PDF et récap envoyé à l'ami
   ========================================================= */

const receiptRef = loan => loan.id.slice(-6).toUpperCase();

function pdfFileName(loan) {
  const slug = String(loan.title || "pret").normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-zA-Z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "pret";
  return `Bons-Comptes_${slug}_${receiptRef(loan)}.pdf`;
}

function makePdf(loan) {
  const tot = L.total(loan);
  const rem = L.remaining(loan);
  const open = L.isOpen(loan);
  const name = friendName(loan);
  const rows = [
    ["Date", fmtDay(loan.lentDay)],
    [whoLabel(loan), name],
    [loan.nature === "money" ? "Montant" : "Objet",
      loan.nature === "money" ? L.fmtMoney(loan.amount) : (tot > 1 ? `${L.fmtInt(tot)} × ${loan.title}` : loan.title)],
    ...(loan.nature === "money" ? [["Remboursement", loan.divisible ? "En plusieurs fois" : "En une fois"]] : []),
    ["Retour prévu", loan.dueDay ? fmtDay(loan.dueDay) : "Sans date"]
  ];
  const returns = [...(loan.returns || [])].sort((a, b) => (a.at || 0) - (b.at || 0));
  return buildReceiptPdf({
    ref: receiptRef(loan),
    borrowed: isBorrowed(loan),
    dirLabel: dirLabel(loan),
    title: loan.title,
    subtitle: `${kindLabel(loan)}. ${whoLabel(loan)} ${name}.`,
    photoFileId: loan.photoFileId || null,
    rows,
    description: loan.description || "",
    closed: !open,
    balanceLabel: open ? balanceLabel(loan) : "Soldé",
    balanceValue: L.fmtValue(loan, open ? rem : tot),
    balanceNote: open ? dueLine(loan) : (loan.closedAt ? `le ${fmtDay(L.dayKey(loan.closedAt))}` : ""),
    signOut: loan.signOut ? { ...loan.signOut, on: loan.signOut.at ? fmtDay(L.dayKey(loan.signOut.at)) : "" } : null,
    returns: returns.map(r => ({
      value: L.fmtValue(loan, r.value), day: fmtDay(r.day), note: r.note || "",
      text: r.text || "", fileId: r.fileId, signedBy: r.signedBy
    })),
    emptyReturns: `Pas encore ${loan.nature === "money" ? "remboursé" : "rendu"}.`,
    generatedOn: fmtDay(L.dayKey()),
    appUrl: APP_URL,
    loadFile: fileId => loadFile(loan, fileId)
  });
}

function downloadBlob(blob, fileName) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

const ATTACHMENT_LINE = "Le reçu signé est en pièce jointe (PDF).";
const APP_LINE = `Retrouve ce prêt sur Bons Comptes en te connectant avec cette adresse e-mail : ${APP_URL}`;

function recapMessage(loan) {
  const name = friendName(loan);
  const rem = L.remaining(loan);
  const borrowed = isBorrowed(loan);
  const verb = loan.kind === "advance" ? "avancé" : "prêté";
  const due = loan.dueDay ? `, prévu pour le ${fmtDay(loan.dueDay)}` : "";
  const lines = [
    `Bonjour ${name},`,
    "",
    borrowed
      ? `Petit récap de ce que tu m’as ${verb} le ${fmtDay(loan.lentDay)} : ${whatText(loan)}.`
      : `Petit récap de ce que je t’ai ${verb} le ${fmtDay(loan.lentDay)} : ${whatText(loan)}.`,
    loan.description ? `(${loan.description})` : null,
    L.isOpen(loan)
      ? (borrowed
        ? `Il me reste ${L.fmtValue(loan, rem)} à te ${L.verbReturn(loan)}${due}.`
        : `Il reste ${L.fmtValue(loan, rem)} à ${L.verbReturn(loan)}${due}.`)
      : "C’est tout bon, le compte est soldé. Merci !",
    ATTACHMENT_LINE,
    "",
    APP_LINE,
    "",
    "Les bons comptes font les bons amis 🙂",
    myName()
  ].filter(l => l !== null);
  return { subject: `Bons Comptes : ${loan.title}`, body: lines.join("\n") };
}

const mailto = (to, subject, body) =>
  `mailto:${encodeURIComponent(to)}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;

// Un récap envoyé à un ami qui n'avait pas d'e-mail : on retient l'adresse, pour qu'il
// retrouve le prêt en se connectant (le lien du message y mène).
function rememberEmail(loan, to) {
  if (!isMine(loan) || !to || friendEmail(loan)) return;
  const f = friendById(loan.friendId);
  if (f) setDoc(friendRef(f), { email: to }, { merge: true }).catch(e => console.warn(e));
  updateDoc(loanRef(loan), { friendEmail: to, sharedWith: normEmail(to) }).catch(e => console.warn(e));
}

function openRecapSheet(loan) {
  const name = friendName(loan);
  const msg = recapMessage(loan);
  const fileName = pdfFileName(loan);
  // Le partage natif est le seul moyen d'ouvrir un e-mail avec une pièce jointe depuis le web
  const probe = new File([new Blob(["%PDF"], { type: "application/pdf" })], fileName, { type: "application/pdf" });
  const canShareFile = !!navigator.canShare?.({ files: [probe] });
  let pdf = null;

  openSheet({
    title: "Envoyer le récap",
    wide: true,
    body: `
      <form class="recap-form" novalidate>
        <label class="field"><span>À</span><input name="to" type="email" maxlength="254" value="${esc(friendEmail(loan))}" placeholder="E-mail de ${esc(name)}" autocomplete="off"></label>
        <label class="field"><span>Message</span><textarea class="recap-text" name="text" maxlength="4000">${esc(msg.body)}</textarea></label>
        <label class="check"><input type="checkbox" name="pdf" checked><span>Joindre le reçu en PDF</span></label>
        <div class="recap-file" data-file-box>
          <i class="fa-solid fa-file-pdf" aria-hidden="true"></i>
          <div><strong>${esc(fileName)}</strong><span class="muted" data-file-state>Préparation du PDF…</span></div>
        </div>
        <p class="hint" data-send-hint></p>
      </form>`,
    footer: `<button class="btn btn-ghost" type="button" data-close>Annuler</button>
             <button class="btn btn-primary" type="button" data-send><i class="fa-solid fa-paper-plane" aria-hidden="true"></i>Envoyer</button>`,
    onMount(api) {
      const form = $("form", api.el);
      const sendBtn = $("[data-send]", api.el);
      const fileState = $("[data-file-state]", form);
      const withPdf = () => form.pdf.checked;

      const update = () => {
        $("[data-file-box]", form).classList.toggle("hidden", !withPdf());
        sendBtn.disabled = withPdf() && !pdf;
        const to = form.to.value.trim();
        $("[data-send-hint]", form).textContent = !withPdf()
          ? "Ton appli d’e-mail s’ouvre avec le message."
          : canShareFile
            ? `Le partage ouvre ton appli d’e-mail avec le PDF joint. Il ne remplit pas le destinataire${to ? ` : l’adresse de ${name} est copiée, colle-la dans le champ « À »` : ""}.`
            : "Le PDF est téléchargé et ton appli d’e-mail s’ouvre : glisse le fichier dans le message.";
      };
      form.pdf.addEventListener("change", () => {
        const t = form.text;
        if (!withPdf()) t.value = t.value.replace(`\n${ATTACHMENT_LINE}`, "").replace(ATTACHMENT_LINE, "");
        else if (!t.value.includes(ATTACHMENT_LINE)) {
          const anchor = t.value.includes(`\n\n${APP_LINE}`) ? `\n\n${APP_LINE}` : "\n\nLes bons comptes";
          t.value = t.value.includes(anchor)
            ? t.value.replace(anchor, `\n${ATTACHMENT_LINE}${anchor}`)
            : `${t.value}\n${ATTACHMENT_LINE}`;
        }
        update();
      });
      form.to.addEventListener("input", update);
      update();

      // Le PDF est préparé dès l'ouverture : le partage doit partir directement du clic
      makePdf(loan).then(blob => {
        pdf = blob;
        fileState.textContent = `Reçu généré, ${Math.max(1, Math.round(blob.size / 1024))} Ko`;
        update();
      }).catch(err => {
        console.error(err);
        fileState.textContent = "Le PDF n’a pas pu être créé. Vérifie ta connexion, ou envoie le message seul.";
        form.pdf.checked = false;
        form.pdf.dispatchEvent(new Event("change"));
      });

      sendBtn.addEventListener("click", async () => {
        const to = form.to.value.trim();
        const text = form.text.value;
        if (to && !validEmail(to)) { toast("Cette adresse e-mail n’est pas valide.", true); return; }
        rememberEmail(loan, to);
        if (!withPdf()) {
          location.href = mailto(to, msg.subject, text);
          api.close();
          return;
        }
        const file = new File([pdf], fileName, { type: "application/pdf" });
        if (canShareFile && navigator.canShare({ files: [file] })) {
          if (to) navigator.clipboard?.writeText(to).catch(() => {});
          try {
            await navigator.share({ files: [file], title: msg.subject, text });
            api.close();
            toast("Récap envoyé");
          } catch (err) {
            if (err.name !== "AbortError") { console.error(err); toast("Le partage a échoué. Réessaie.", true); }
          }
          return;
        }
        downloadBlob(pdf, fileName);
        location.href = mailto(to, msg.subject, text);
        toast("PDF téléchargé : glisse-le dans l’e-mail");
        api.close();
      });
    }
  });
}

/* =========================================================
   Retour : celui qui récupère signe à son tour
   ========================================================= */

function openReturnSheet(loan) {
  const rem = L.remaining(loan);
  const name = friendName(loan);
  const borrowed = isBorrowed(loan);
  const { debtor, creditor } = parties(loan, name);
  const today = L.dayKey();
  const partial = loan.divisible && rem > 1;
  const valueField = !partial
    ? `<p class="sheet-text">${loan.nature === "money" ? "Remboursement complet" : "Retour complet"} : <strong>${esc(L.fmtValue(loan, rem))}</strong>.</p>`
    : loan.nature === "money"
      ? `<label class="field"><span>Montant remboursé <em>(reste ${esc(L.fmtMoney(rem))})</em></span>
           <span class="input-suffix"><input name="value" inputmode="decimal" value="${amountInput(rem)}"><i>€</i></span></label>`
      : `<label class="field"><span>Nombre d’éléments rendus <em>(reste ${L.fmtInt(rem)})</em></span>
           <input name="value" type="number" min="1" max="${rem}" step="1" value="${rem}" inputmode="numeric"></label>`;
  const what = loan.nature === "money" ? "la somme" : "ce qui est rendu";

  openSheet({
    title: loan.nature === "money" ? "Remboursement" : "Retour",
    wide: true,
    body: `
      <form class="return-form ${dirClass(loan)}" novalidate>
        ${valueField}
        <div class="row">
          <label class="field"><span>Date</span><input name="day" type="date" value="${today}" min="${loan.lentDay}" max="${today}"></label>
        </div>
        <label class="field"><span>Note <em>(facultatif)</em></span><input name="note" maxlength="300" placeholder="Rendu en bon état, virement…"></label>
        <p class="hint">${borrowed
          ? `Tends le téléphone à ${esc(name)}, qui signe pour confirmer avoir récupéré ${what}.`
          : `C’est à toi de signer : tu confirmes avoir récupéré ${what}.`}</p>
        ${signatureBlock("sign-back", creditor)}
        <p class="form-error hidden" role="alert"></p>
      </form>`,
    footer: `<button class="btn btn-ghost" type="button" data-close>Annuler</button>
             <button class="btn btn-primary" type="button" data-save><i class="fa-solid fa-pen-nib" aria-hidden="true"></i>Signer le retour</button>`,
    onMount(api) {
      const form = $("form", api.el);
      const pad = mountSignature($("#sign-back", form), api.pads);
      const err = $(".form-error", form);
      const readValue = () => {
        if (!partial) return rem;
        return loan.nature === "money" ? parseAmount(form.value.value) : Math.floor(Number(form.value.value));
      };
      const legend = () => {
        const v = readValue();
        const valid = Number.isFinite(v) && v > 0 && v <= rem;
        const shown = valid ? L.fmtValue(loan, v) : "…";
        const after = valid ? rem - v : rem;
        $("[data-legend]", form).textContent =
          `${creditor} confirme avoir récupéré ${shown} de la part de ${debtor}` +
          (valid && after > 0 ? `. Il reste ${L.fmtValue(loan, after)}.` : ", le compte est soldé.");
      };
      form.addEventListener("input", legend);
      legend();

      $("[data-save]", api.el).addEventListener("click", async () => {
        const fail = m => { err.textContent = m; err.classList.remove("hidden"); };
        err.classList.add("hidden");
        const v = readValue();
        if (!Number.isFinite(v) || v <= 0) return fail("Indique ce qui est rendu.");
        if (v > rem) return fail(`C’est plus que ce qui reste (${L.fmtValue(loan, rem)}).`);
        if (pad.isEmpty()) return fail(borrowed ? `${name} doit signer dans le cadre pour confirmer le retour.` : "Signe dans le cadre pour confirmer le retour.");
        const fileId = newId();
        const ret = {
          id: newId(), day: form.day.value || today, at: Date.now(), value: v,
          note: form.note.value.trim(), fileId, signedBy: creditor,
          text: $("[data-legend]", form).textContent
        };
        const closed = v >= rem;
        const batch = writeBatch(db);
        batch.set(fileDoc(loan, fileId), { type: "signature", data: pad.toDataURL(), createdAt: serverTimestamp() });
        batch.update(loanRef(loan), {
          returns: arrayUnion(ret),
          status: closed ? "closed" : "open",
          closedAt: closed ? Date.now() : null,
          updatedAt: serverTimestamp()
        });
        batch.commit().catch(e => { console.error(e); toast("Enregistrement refusé par le serveur.", true); });
        toast(closed ? "Compte soldé" : "Retour enregistré");
        api.close();
      });
    }
  });
}

/* =========================================================
   Modifier / supprimer un prêt
   ========================================================= */

function openEditSheet(loan) {
  const locked = (loan.returns || []).length > 0;
  openSheet({
    title: "Modifier le prêt",
    wide: true,
    body: `
      <form class="edit-form ${dirClass(loan)}" novalidate>
        ${seg("kind", [["loan", "Prêt", "hand-holding-heart"], ["advance", "Avance", "hand-holding-dollar"]], loan.kind)}
        ${photoPicker(loan.photoThumb || "")}
        <label class="field"><span>Titre</span><input name="title" maxlength="120" value="${esc(loan.title)}" required></label>
        <label class="field"><span>Détails</span><textarea name="description" rows="2" maxlength="1000">${esc(loan.description || "")}</textarea></label>
        ${locked ? `<p class="hint">Le montant, la quantité et le mode de remboursement ne changent plus une fois un retour signé.</p>` :
          loan.nature === "money"
            ? `<label class="field"><span>Montant</span><span class="input-suffix"><input name="amount" inputmode="decimal" value="${amountInput(loan.amount)}"><i>€</i></span></label>`
            : `<label class="field"><span>Quantité</span><input name="quantity" type="number" min="1" max="9999" value="${loan.quantity || 1}"></label>`}
        ${locked || loan.nature !== "money" ? "" : `<div class="field"><span>Remboursement</span>${seg("divisible", DIVISIBLE_OPTS, loan.divisible ? "several" : "once")}</div>`}
        <label class="field"><span>Ami</span>${friendSelect(loan.friendId)}</label>
        <div class="row">
          <label class="field"><span>Date du prêt</span><input name="lentDay" type="date" value="${esc(loan.lentDay)}"></label>
          <label class="field"><span>À rendre le</span><input name="dueDay" type="date" value="${esc(loan.dueDay || "")}"></label>
        </div>
        <label class="check"><input type="checkbox" name="notify" ${loan.notify !== false ? "checked" : ""}><span>Me prévenir en cas de retard</span></label>
        <p class="hint">Le sens du prêt (${esc(dirLabel(loan).toLowerCase())}) et la signature de départ restent ceux d’origine.</p>
        <p class="form-error hidden" role="alert"></p>
      </form>`,
    footer: `<button class="btn btn-ghost" type="button" data-close>Annuler</button>
             <button class="btn btn-primary" type="button" data-save>Enregistrer</button>`,
    onMount(api) {
      const form = $("form", api.el);
      const photo = mountPhotoPicker(form);
      bindFriendSelect(form);
      const err = $(".form-error", form);
      $("[data-save]", api.el).addEventListener("click", async () => {
        const fail = m => { err.textContent = m; err.classList.remove("hidden"); };
        err.classList.add("hidden");
        const title = form.title.value.trim();
        if (!title) return fail("Le titre ne peut pas être vide.");
        if (photo.busy) return fail("La photo est encore en préparation.");
        const friend = readFriend(form);
        if (!friend) return fail("Choisis un ami ou indique le nom du nouvel ami.");
        const dueDay = form.dueDay.value || null;
        const lentDay = form.lentDay.value || loan.lentDay;
        if (dueDay && dueDay < lentDay) return fail("La date de retour doit venir après la date du prêt.");

        const patch = {
          kind: radioValue(form, "kind"), title, description: form.description.value.trim(),
          friendId: friend.id, friendName: friend.name, friendEmail: friend.email || "",
          sharedWith: normEmail(friend.email) || null,
          lentDay, dueDay, notify: form.notify.checked, updatedAt: serverTimestamp()
        };
        if (!locked) {
          if (loan.nature === "money") {
            const a = parseAmount(form.amount.value);
            if (!(a > 0)) return fail("Indique un montant valide.");
            patch.amount = a;
            patch.divisible = radioValue(form, "divisible") === "several";
          } else {
            const q = Math.max(1, Math.floor(Number(form.quantity.value) || 1));
            patch.quantity = q;
            if (q < 2) patch.divisible = false;
          }
        }
        const batch = writeBatch(db);
        if (friend.isNew) batch.set(userDoc("friends", friend.id), newFriendData(friend));
        if (photo.changed) {
          if (loan.photoFileId) batch.delete(fileDoc(loan, loan.photoFileId));
          if (photo.image) {
            const pid = newId();
            batch.set(fileDoc(loan, pid), { type: "photo", data: photo.image.full, createdAt: serverTimestamp() });
            patch.photoFileId = pid;
            patch.photoThumb = photo.image.thumb;
          } else {
            patch.photoFileId = null;
            patch.photoThumb = null;
          }
        }
        batch.update(loanRef(loan), patch);
        batch.commit().catch(e => { console.error(e); toast("Modification refusée par le serveur.", true); });
        toast("Prêt modifié");
        api.close();
      });
    }
  });
}

async function deleteLoan(loan) {
  const ok = await confirmSheet({
    title: "Supprimer ce prêt ?",
    text: `« ${esc(loan.title)} » et ses signatures seront effacés définitivement.`,
    confirm: "Supprimer", danger: true
  });
  if (!ok) return;
  try {
    const files = await getDocs(filesCol(loan));
    const batch = writeBatch(db);
    files.forEach(f => batch.delete(f.ref));
    batch.delete(loanRef(loan));
    await batch.commit();
    toast("Prêt supprimé");
    location.replace("#/");
  } catch (e) {
    console.error(e);
    toast("Suppression impossible. Réessaie une fois en ligne.", true);
  }
}

/* =========================================================
   Amis
   ========================================================= */

const validEmail = e => !e || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e);

function openFriendSheet(friend = null) {
  const owes = friend ? friendOwes(friend.id) : null;
  openSheet({
    title: friend ? friend.name : "Ajouter un ami",
    body: `
      <form class="friend-form" novalidate>
        <label class="field"><span>Prénom ou nom</span><input name="name" maxlength="80" value="${esc(friend?.name || "")}" required autocomplete="off"></label>
        <label class="field"><span>E-mail <em>(facultatif)</em></span><input name="email" type="email" maxlength="254" value="${esc(friend?.email || "")}" autocomplete="off"></label>
        <p class="hint">Avec cet e-mail, ton ami retrouve vos prêts en se connectant à Bons Comptes (Google ou e-mail).</p>
        <p class="form-error hidden" role="alert"></p>
      </form>
      ${friend ? `
        <div class="friend-loans">
          <h3 class="group-title">En cours <span class="count">${owes.open.length}</span></h3>
          ${owes.open.length ? `<div class="loan-list">${owes.open.sort(sortOpen).map(loanCard).join("")}</div>` : `<p class="muted">Rien en cours avec ${esc(friend.name)}.</p>`}
          <div class="friend-actions">
            <a class="btn btn-ghost btn-small" href="#/nouveau?ami=${encodeURIComponent(friend.id)}"><i class="fa-solid fa-arrow-up" aria-hidden="true"></i>Lui prêter</a>
            <a class="btn btn-ghost btn-small" href="#/nouveau?ami=${encodeURIComponent(friend.id)}&sens=emprunt"><i class="fa-solid fa-arrow-down" aria-hidden="true"></i>Lui emprunter</a>
            <button class="btn btn-danger-ghost btn-small" type="button" data-delete><i class="fa-solid fa-trash" aria-hidden="true"></i>Retirer de la liste</button>
          </div>
        </div>` : ""}`,
    footer: `<button class="btn btn-ghost" type="button" data-close>Annuler</button>
             <button class="btn btn-primary" type="button" data-save>${friend ? "Enregistrer" : "Ajouter"}</button>`,
    onMount(api) {
      const form = $("form", api.el);
      const err = $(".form-error", form);
      const save = async () => {
        const name = form.name.value.trim();
        const email = form.email.value.trim();
        err.classList.add("hidden");
        if (!name) { err.textContent = "Indique un prénom ou un nom."; err.classList.remove("hidden"); return; }
        if (!validEmail(email)) { err.textContent = "Cette adresse e-mail n’est pas valide."; err.classList.remove("hidden"); return; }
        // Les prêts de cet ami suivent son nouvel e-mail (sharedWith) grâce à backfill()
        const write = friend
          ? setDoc(friendRef(friend), { name, email }, { merge: true })
          : setDoc(userDoc("friends", newId()), newFriendData({ name, email }));
        write.catch(e => { console.error(e); toast("Enregistrement refusé par le serveur.", true); });
        toast(friend
          ? (normEmail(email) !== normEmail(friend.email) && email ? `${name} retrouvera ses prêts en se connectant avec ${email}` : "Ami modifié")
          : `${name} ajouté à tes amis`);
        api.close();
      };
      $("[data-save]", api.el).addEventListener("click", save);
      form.addEventListener("submit", e => { e.preventDefault(); save(); });
      $("[data-delete]", api.el)?.addEventListener("click", async () => {
        api.close();
        const ok = await confirmSheet({
          title: `Retirer ${esc(friend.name)} ?`,
          text: owes.open.length
            ? `Ses ${owes.open.length} prêts en cours sont conservés, avec son nom.`
            : "Ses anciens prêts restent dans l’historique, avec son nom.",
          confirm: "Retirer", danger: true
        });
        if (!ok) return;
        const batch = writeBatch(db);
        batch.delete(friendRef(friend));
        batch.commit().catch(e => { console.error(e); toast("Suppression impossible.", true); });
        toast(`${friend.name} retiré de tes amis`);
      });
    }
  });
}

/* =========================================================
   Mon compte et notifications
   ========================================================= */

function notifBlock() {
  const s = notifStatus();
  const text = {
    unsupported: "Ce navigateur ne gère pas les notifications. Sur iPhone, ajoute d’abord l’appli à l’écran d’accueil (iOS 16.4 ou plus).",
    denied: "Les notifications sont bloquées pour ce site. Autorise-les dans les réglages du navigateur.",
    on: pushConfigured()
      ? "Activées sur cet appareil : un rappel chaque matin s’il y a des retours en retard, même appli fermée."
      : "Activées sur cet appareil : un rappel par jour s’il y a des retours en retard, à l’ouverture de l’appli.",
    off: "Reçois un rappel quand une date de retour est dépassée, dans un sens comme dans l’autre."
  }[s];
  return `
    <div class="notif-card">
      <div class="notif-head"><i class="fa-solid fa-bell" aria-hidden="true"></i><strong>Rappels de retard</strong></div>
      <p class="muted">${text}</p>
      <div class="notif-actions">
        ${s === "off" ? `<button class="btn btn-primary btn-small" type="button" data-notif="on">Activer les notifications</button>` : ""}
        ${s === "on" ? `<button class="btn btn-ghost btn-small" type="button" data-notif="test">Tester</button>
                        <button class="btn btn-ghost btn-small" type="button" data-notif="off">Désactiver</button>` : ""}
      </div>
    </div>`;
}

function openAccountSheet() {
  const u = state.user;
  openSheet({
    title: "Mon compte",
    body: `
      <div class="account">
        <span class="avatar avatar--lg">${u.photoURL ? `<img src="${esc(u.photoURL)}" alt="" referrerpolicy="no-referrer">` : esc(initials(myName()))}</span>
        <div><strong>${esc(myName())}</strong><span class="muted">${esc(u.email || "")}</span></div>
      </div>
      <p class="notice"><i class="fa-solid fa-${myEmail() ? "link" : "envelope"}" aria-hidden="true"></i><span>${myEmail()
        ? `Tes amis qui notent un prêt avec <strong>${esc(u.email)}</strong> le retrouvent ici, que tu te connectes avec Google ou par e-mail.`
        : u.email ? "Confirme ton adresse e-mail (lien reçu à l’inscription) pour retrouver les prêts que tes amis ont notés avec elle." : "Ce compte n’a pas d’adresse e-mail : les prêts partagés ne peuvent pas s’y retrouver."}</span></p>
      <label class="field"><span>Nom affiché sur les reçus</span><input name="displayName" maxlength="60" value="${esc(u.displayName || "")}"></label>
      <div data-notif-zone>${notifBlock()}</div>`,
    footer: `<button class="btn btn-danger-ghost" type="button" data-logout><i class="fa-solid fa-right-from-bracket" aria-hidden="true"></i>Se déconnecter</button>
             <button class="btn btn-primary" type="button" data-save>Enregistrer</button>`,
    onMount(api) {
      const zone = $("[data-notif-zone]", api.el);
      const bind = () => $$("[data-notif]", zone).forEach(b => b.addEventListener("click", async () => {
        const a = b.dataset.notif;
        b.disabled = true;
        if (a === "on") {
          const r = await enableNotifications();
          if (r.status === "on") toast(r.push ? "Notifications activées, même appli fermée" : "Notifications activées");
        } else if (a === "off") {
          await disableNotifications();
          toast("Notifications désactivées");
        } else {
          await testNotification();
        }
        zone.innerHTML = notifBlock();
        bind();
      }));
      bind();
      $("[data-save]", api.el).addEventListener("click", async () => {
        const name = $("input[name=displayName]", api.el).value.trim();
        if (name && name !== u.displayName) {
          try {
            await updateProfile(u, { displayName: name });
            renderAccountBits();
            writeProfile();
            // Le nom vu par les amis sur les prêts partagés
            const mine = state.loans.filter(l => isMine(l) && l.ownerName !== name);
            for (let i = 0; i < mine.length; i += 400) {
              const batch = writeBatch(db);
              mine.slice(i, i + 400).forEach(l => batch.update(loanRef(l), { ownerName: name }));
              batch.commit().catch(e => console.warn(e));
            }
            toast("Nom enregistré");
          }
          catch { toast("Enregistrement impossible.", true); return; }
        }
        api.close();
        render();
      });
      $("[data-logout]", api.el).addEventListener("click", async () => {
        api.close();
        await stopNotificationsForLogout();
        await signOut(auth);
      });
    }
  });
}

function renderAccountBits() {
  const u = state.user;
  const btn = $("#btn-account");
  const img = $("#user-avatar");
  if (u?.photoURL) { img.src = u.photoURL; btn.classList.add("has-photo"); }
  else { img.removeAttribute("src"); btn.classList.remove("has-photo"); }
}

/* =========================================================
   Démarrage
   ========================================================= */

onAuthStateChanged(auth, user => {
  $("#splash").classList.add("hidden");
  state.user = user;
  if (!user) {
    state.unsub.forEach(u => u());
    state.unsub = [];
    state.loans = [];
    state.friends = [];
    closeAllSheets();
    $("#app").classList.add("hidden");
    $("#login-screen").classList.remove("hidden");
    return;
  }
  $("#login-screen").classList.add("hidden");
  $("#app").classList.remove("hidden");
  setNotifUser(user.uid);
  renderAccountBits();
  subscribe();
  render();
  writeProfile();
  registration();
  refreshPush();
  // Le lien de confirmation a peut-être été cliqué depuis la dernière visite
  if (needsVerification()) refreshVerification({ quiet: true });
});

getRedirectResult(auth).catch(err => { console.error(err); showLoginError(err); });
