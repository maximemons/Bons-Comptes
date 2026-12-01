import { auth, db, googleProvider } from "./firebase-config.js";
import "./loans-core.js";
import { createSignaturePad } from "./signature-pad.js";
import { prepareImage } from "./images.js";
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
  collection, doc, onSnapshot, getDoc, getDocs, setDoc, updateDoc, writeBatch,
  arrayUnion, serverTimestamp
} from "https://www.gstatic.com/firebasejs/11.0.0/firebase-firestore.js";

const L = globalThis.BCLoans;

/* =========================================================
   Constantes
   ========================================================= */

const KINDS = { loan: "Prêt", advance: "Avance" };
const NATURES = { item: "Objet", money: "Argent" };
const FILTERS = [
  ["all", "Tout"], ["money", "Argent"], ["item", "Objets"], ["loan", "Prêts"], ["advance", "Avances"]
];

/* =========================================================
   État et outils
   ========================================================= */

const state = {
  user: null,
  friends: [],
  loans: [],
  ready: { friends: false, loans: false },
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
const fileDoc = (loanId, fileId) => doc(db, "users", state.user.uid, "loans", loanId, "files", fileId);
const filesCol = loanId => collection(db, "users", state.user.uid, "loans", loanId, "files");

const myName = () => state.user?.displayName || (state.user?.email || "moi").split("@")[0];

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

function kindLabel(loan) {
  if (loan.kind === "advance") return loan.nature === "money" ? "Avance d’argent" : "Avance";
  return loan.nature === "money" ? "Prêt d’argent" : "Prêt d’objet";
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

function seg(name, opts, value) {
  return `<div class="seg" role="radiogroup">${opts.map(([v, label, icon]) => `
    <label class="seg-opt">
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
function loadFile(loanId, fileId) {
  const key = `${loanId}/${fileId}`;
  if (!fileCache.has(key)) {
    fileCache.set(key, getDoc(fileDoc(loanId, fileId))
      .then(s => (s.exists() ? s.data().data : null))
      .catch(() => { fileCache.delete(key); return null; }));
  }
  return fileCache.get(key);
}

function hydrateFiles(root) {
  $$("img[data-file]", root).forEach(async img => {
    const [loanId, fileId] = img.dataset.file.split("/");
    const src = await loadFile(loanId, fileId);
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

function subscribe() {
  state.unsub.forEach(u => u());
  state.unsub = [];
  state.ready = { friends: false, loans: false };

  state.unsub.push(onSnapshot(userCol("friends"), snap => {
    state.friends = snap.docs.map(d => ({ id: d.id, ...d.data() }));
    state.ready.friends = true;
    rerender();
  }, err => { console.error(err); toast("Lecture des amis impossible.", true); }));

  state.unsub.push(onSnapshot(userCol("loans"), snap => {
    state.loans = snap.docs.map(d => ({ id: d.id, ...d.data() }));
    state.ready.loans = true;
    syncLoans(state.loans.map(l => ({ ...l, friendName: friendName(l) })));
    rerender();
  }, err => { console.error(err); toast("Lecture des prêts impossible.", true); }));
}

const dataReady = () => state.ready.friends && state.ready.loans;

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
  $("#topbar-kicker").classList.toggle("is-tagline", kicker === "bons amis");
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
    setTopbar({ title: "Bons Comptes", kicker: "bons amis" });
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
  if (left < 0) return `<span class="stamp stamp--late">Retard ${L.fmtInt(-left)} j</span>`;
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
  const who = `${loan.kind === "advance" ? "Avancé à" : "Prêté à"} ${friendName(loan)}`;
  let value;
  if (!open) value = `<strong>${esc(L.fmtValue(loan, tot))}</strong>`;
  else if (loan.nature === "money") value = `<strong>${esc(L.fmtMoney(rem))}</strong>${rem !== tot ? `<small>sur ${esc(L.fmtMoney(tot))}</small>` : ""}`;
  else value = tot > 1 ? `<strong>${L.fmtInt(rem)}</strong><small>sur ${L.fmtInt(tot)}</small>` : "";
  return `
    <a class="loan-card ${L.isLate(loan) ? "is-late" : ""} ${open ? "" : "is-closed"}" href="#/l/${encodeURIComponent(loan.id)}">
      ${loanThumb(loan)}
      <span class="loan-main">
        <span class="loan-title">${esc(loan.title)}</span>
        <span class="loan-who">${esc(who)}</span>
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
  return loan.kind === f;
}

/* =========================================================
   Vue : en cours
   ========================================================= */

function overviewSentence(open) {
  if (!open.length) return "";
  const money = open.filter(l => l.nature === "money").reduce((s, l) => s + L.remaining(l), 0);
  const items = open.filter(l => l.nature === "item").reduce((s, l) => s + L.remaining(l), 0);
  const people = new Set(open.map(l => l.friendId)).size;
  const parts = [];
  if (money) parts.push(L.fmtMoney(money));
  if (items) parts.push(`${L.fmtInt(items)} ${plural(items, "objet", "objets")}`);
  return `${parts.join(" et ")} chez ${L.fmtInt(people)} ${plural(people, "personne", "personnes")}.`;
}

function renderHome(view) {
  setTopbar({
    title: "Bons Comptes", kicker: "bons amis", tab: "home",
    fab: { icon: "plus", label: "Noter un prêt", action: () => (location.hash = "#/nouveau") }
  });
  const open = state.loans.filter(L.isOpen);
  if (!open.length) {
    view.innerHTML = `
      <section class="empty">
        <h2 class="display">Rien de prêté pour l’instant.</h2>
        <p class="lead">Note ce que tu prêtes ou avances, objet ou argent. Ton ami signe en partant, tu signes au retour.</p>
        <a class="btn btn-primary" href="#/nouveau"><i class="fa-solid fa-plus" aria-hidden="true"></i>Noter un prêt</a>
      </section>`;
    return;
  }
  const list = open.filter(l => matchFilter(l, state.filter));
  const late = list.filter(l => L.isLate(l)).sort(sortOpen);
  const current = list.filter(l => !L.isLate(l)).sort(sortOpen);

  view.innerHTML = `
    <p class="overview">${esc(overviewSentence(open))}</p>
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
  const money = open.filter(l => l.nature === "money").reduce((s, l) => s + L.remaining(l), 0);
  const items = open.filter(l => l.nature === "item").reduce((s, l) => s + L.remaining(l), 0);
  const late = open.some(l => L.isLate(l));
  const parts = [];
  if (money) parts.push(L.fmtMoney(money));
  if (items) parts.push(`${L.fmtInt(items)} ${plural(items, "objet", "objets")}`);
  return { open, text: parts.join(" et "), late };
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
        <p class="lead">Ajoute les proches à qui tu prêtes. Leur e-mail sert à leur envoyer le récap d’un prêt.</p>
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
        <span class="friend-owes">${o.text ? esc(o.text) : `<span class="muted">Rien en cours</span>`}${o.late ? `<span class="stamp stamp--late stamp--sm">Retard</span>` : ""}</span>
      </button>`;
  }).join("")}</div>`;
  $$("[data-friend]", view).forEach(b => b.addEventListener("click", () => openFriendSheet(friendById(b.dataset.friend))));
}

/* =========================================================
   Vue : nouveau prêt (avec signature de l'ami)
   ========================================================= */

function divisibleLabels(nature) {
  return nature === "money"
    ? { once: "Remboursé en une fois", several: "En plusieurs fois" }
    : { once: "Rendu en une fois", several: "En plusieurs fois" };
}

function renderNew(view, route) {
  setTopbar({ title: "Nouveau prêt", kicker: "à faire signer", back: true });
  const today = L.dayKey();
  const preFriend = route.query.get("ami") || "";
  const lbl = divisibleLabels("item");

  view.innerHTML = `
    <form class="loan-form" novalidate>
      <fieldset class="form-block">
        <legend class="form-title">Ce que tu donnes</legend>
        ${seg("kind", [["loan", "Prêt", "hand-holding-heart"], ["advance", "Avance", "hand-holding-dollar"]], "loan")}
        <p class="hint" data-kind-hint>Un prêt revient : l’objet est rendu, la somme remboursée.</p>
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
        <div class="field">
          <span>Retour</span>
          ${seg("divisible", [["once", lbl.once], ["several", lbl.several]], "once")}
          <p class="hint" data-div-hint></p>
        </div>
      </fieldset>

      <fieldset class="form-block">
        <legend class="form-title">À qui</legend>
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
        <p class="hint">Tends le téléphone à ton ami : il signe dans le cadre pour confirmer ce qu’il reçoit.</p>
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
      kind: radioValue(form, "kind"),
      nature,
      title: form.title.value.trim(),
      amount: parseAmount(form.amount.value),
      quantity: Math.max(1, Math.floor(Number(form.quantity.value) || 1)),
      divisible: radioValue(form, "divisible") === "several",
      friend: readFriend(form),
      lentDay: form.lentDay.value || today,
      dueDay: form.dueDay.value || null
    };
  };

  function refresh() {
    const v = val();
    $(".field--money", form).classList.toggle("hidden", v.nature !== "money");
    $(".field--qty", form).classList.toggle("hidden", v.nature !== "item");
    const l = divisibleLabels(v.nature);
    $('[data-label="once"]', form).textContent = l.once;
    $('[data-label="several"]', form).textContent = l.several;
    const severalInput = $('input[name=divisible][value=several]', form);
    const single = v.nature === "item" && v.quantity < 2;
    severalInput.disabled = single;
    if (single && severalInput.checked) $('input[name=divisible][value=once]', form).checked = true;
    const div = radioValue(form, "divisible") === "several";
    $("[data-div-hint]", form).textContent = single
      ? "Un objet seul se rend en une fois. Indique une quantité pour un lot."
      : div
        ? (v.nature === "money" ? "Ton ami peut rembourser par morceaux : chaque versement est signé." : "Les éléments peuvent revenir petit à petit : chaque retour est signé.")
        : (v.nature === "money" ? "La somme est remboursée en une seule fois." : "Tout revient en même temps.");
    $("[data-kind-hint]", form).textContent = v.kind === "advance"
      ? "Une avance : tu as payé ou fourni quelque chose pour ton ami, il te le rend ensuite."
      : "Un prêt revient : l’objet est rendu, la somme remboursée.";

    const who = v.friend?.name || "ton ami";
    $("[data-who]", form).textContent = who;
    const loanish = { ...v, amount: Number.isFinite(v.amount) ? v.amount : 0, title: v.title || "…" };
    const what = v.nature === "money" && !(v.amount > 0) ? "la somme indiquée" : whatText(loanish);
    const due = v.dueDay ? `, à ${L.verbReturn(v)} au plus tard le ${fmtDay(v.dueDay)}` : "";
    $("[data-legend]", form).textContent = v.kind === "advance"
      ? `${who} reconnaît que ${myName()} lui a avancé ${what}${due}.`
      : `${who} reconnaît avoir reçu en prêt ${what} de la part de ${myName()}${due}.`;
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
    const fail = msg => { err.textContent = msg; err.classList.remove("hidden"); err.scrollIntoView({ block: "center", behavior: "smooth" }); };
    err.classList.add("hidden");
    if (photo.busy) return fail("La photo est encore en préparation, patiente une seconde.");
    if (!v.title) return fail("Donne un titre au prêt (ex. « Perceuse » ou « Avance resto »).");
    if (v.nature === "money" && !(v.amount > 0)) return fail("Indique le montant prêté.");
    if (!v.friend) return fail("Choisis l’ami à qui tu prêtes, ou ajoute-le.");
    if (v.dueDay && v.dueDay < v.lentDay) return fail("La date de retour doit venir après la date du prêt.");
    if (pad.isEmpty()) return fail(`${v.friend.name} doit signer dans le cadre avant d’enregistrer.`);

    const btn = $("button[type=submit]", form);
    btn.disabled = true;
    try {
      const loanId = newId();
      const sigId = newId();
      const batch = writeBatch(db);
      if (v.friend.isNew) {
        batch.set(userDoc("friends", v.friend.id), { name: v.friend.name, email: v.friend.email || "", createdAt: serverTimestamp() });
      }
      batch.set(fileDoc(loanId, sigId), { type: "signature", data: pad.toDataURL(), createdAt: serverTimestamp() });
      let photoFileId = null;
      if (photo.image) {
        photoFileId = newId();
        batch.set(fileDoc(loanId, photoFileId), { type: "photo", data: photo.image.full, createdAt: serverTimestamp() });
      }
      batch.set(userDoc("loans", loanId), {
        kind: v.kind,
        nature: v.nature,
        title: v.title,
        description: form.description.value.trim(),
        amount: v.nature === "money" ? v.amount : 0,
        quantity: v.nature === "item" ? v.quantity : 1,
        divisible: v.nature === "item" && v.quantity < 2 ? false : v.divisible,
        friendId: v.friend.id,
        friendName: v.friend.name,
        friendEmail: v.friend.email || "",
        lentDay: v.lentDay,
        dueDay: v.dueDay,
        notify: true,
        photoFileId,
        photoThumb: photo.image?.thumb || null,
        signOut: { fileId: sigId, signedBy: v.friend.name, text: $("[data-legend]", form).textContent, at: Date.now() },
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
  const email = friendEmail(loan);
  setTopbar({ title: loan.title, kicker: kindLabel(loan), back: true });

  const late = L.isLate(loan);
  const left = L.daysLeft(loan);
  let dueLine = "Pas de date de retour";
  if (loan.dueDay) {
    dueLine = late
      ? `Devait être ${loan.nature === "money" ? "remboursé" : "rendu"} le ${fmtDay(loan.dueDay)}`
      : `À ${L.verbReturn(loan)} le ${fmtDay(loan.dueDay)}${left === 0 ? " (aujourd’hui)" : ""}`;
  }
  const pct = tot ? Math.round((back / tot) * 100) : 0;
  const returns = [...(loan.returns || [])].sort((a, b) => (a.at || 0) - (b.at || 0));

  view.innerHTML = `
    <section class="loan-hero">
      ${loan.photoFileId
        ? `<figure class="hero-photo is-loading"><img data-file="${esc(loan.id)}/${esc(loan.photoFileId)}" alt="Photo : ${esc(loan.title)}"></figure>`
        : `<span class="hero-icon kind-${loan.kind}"><i class="fa-solid fa-${loanIcon(loan)}" aria-hidden="true"></i></span>`}
      <div>
        <h2 class="display">${esc(loan.title)}</h2>
        <p class="hero-who">${loan.kind === "advance" ? "Avancé à" : "Prêté à"} <strong>${esc(name)}</strong> le ${fmtDay(loan.lentDay)}</p>
        ${loan.description ? `<p class="lead">${esc(loan.description)}</p>` : ""}
      </div>
    </section>

    <section class="balance ${late ? "is-late" : ""} ${open ? "" : "is-closed"}">
      <div class="balance-head">
        <div>
          <span class="balance-label">${open ? (loan.nature === "money" ? "Reste à rembourser" : "Reste à rendre") : "Soldé"}</span>
          <strong class="balance-value">${esc(open ? L.fmtValue(loan, rem) : L.fmtValue(loan, tot))}</strong>
        </div>
        ${open ? (late ? `<span class="stamp stamp--late">Retard ${L.fmtInt(L.daysLate(loan))} j</span>` : "")
               : `<span class="stamp stamp--done">Rendu</span>`}
      </div>
      ${tot > 1 || loan.nature === "money" ? `<div class="bar" aria-hidden="true"><span style="width:${pct}%"></span></div>` : ""}
      <p class="balance-meta">
        ${loan.divisible ? "En plusieurs fois" : (loan.nature === "money" ? "Remboursement en une fois" : "Retour en une fois")}.
        ${back && open ? `Déjà ${loan.nature === "money" ? "remboursé" : "rendu"} : ${esc(L.fmtValue(loan, back))}.` : ""}
        ${open ? esc(dueLine) + "." : ""}
      </p>
      ${open ? `<button class="btn btn-primary btn-block" type="button" data-return>
          <i class="fa-solid fa-pen-nib" aria-hidden="true"></i>${loan.divisible ? "Enregistrer un retour" : (loan.nature === "money" ? "Marquer comme remboursé" : "Marquer comme rendu")}</button>` : ""}
    </section>

    <article class="receipt" aria-label="Reçu">
      <header class="receipt-head">
        <svg class="brand-mark" aria-hidden="true"><use href="#mark"/></svg>
        <div><strong>Bons Comptes</strong><span>bons amis</span></div>
        <span class="receipt-ref">N° ${esc(loan.id.slice(-6).toUpperCase())}</span>
      </header>

      <section class="receipt-part">
        <h3>Départ</h3>
        <dl class="receipt-dl">
          <div><dt>Date</dt><dd>${fmtDay(loan.lentDay)}</dd></div>
          <div><dt>${loan.kind === "advance" ? "Avancé à" : "Prêté à"}</dt><dd>${esc(name)}</dd></div>
          <div><dt>${loan.nature === "money" ? "Montant" : "Objet"}</dt><dd>${esc(loan.nature === "money" ? L.fmtMoney(loan.amount) : (tot > 1 ? `${L.fmtInt(tot)} × ${loan.title}` : loan.title))}</dd></div>
          <div><dt>Retour prévu</dt><dd>${loan.dueDay ? fmtDay(loan.dueDay) : "Sans date"}</dd></div>
        </dl>
        ${loan.signOut ? `
          <figure class="sig">
            ${loan.signOut.text ? `<blockquote>${esc(loan.signOut.text)}</blockquote>` : ""}
            <div class="sig-img is-loading"><img data-file="${esc(loan.id)}/${esc(loan.signOut.fileId)}" alt="Signature de ${esc(loan.signOut.signedBy)}"></div>
            <figcaption>Signé par ${esc(loan.signOut.signedBy)}</figcaption>
          </figure>` : ""}
      </section>

      <div class="perf" aria-hidden="true"></div>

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
              <div class="sig-img is-loading"><img data-file="${esc(loan.id)}/${esc(r.fileId)}" alt="Signature de ${esc(r.signedBy)}"></div>
              <figcaption>Signé par ${esc(r.signedBy)}</figcaption>
            </figure>
          </div>`).join("") : `<p class="receipt-empty">Pas encore ${loan.nature === "money" ? "remboursé" : "rendu"}.</p>`}
      </section>
    </article>

    <div class="loan-actions">
      ${email ? `<a class="btn btn-ghost" href="${esc(mailtoFor(loan))}"><i class="fa-solid fa-envelope" aria-hidden="true"></i>Envoyer le récap à ${esc(name)}</a>` : ""}
      <button class="btn btn-ghost" type="button" data-print><i class="fa-solid fa-print" aria-hidden="true"></i>Imprimer le reçu</button>
      <button class="btn btn-ghost" type="button" data-edit><i class="fa-solid fa-pen" aria-hidden="true"></i>Modifier</button>
      <button class="btn btn-danger-ghost" type="button" data-delete><i class="fa-solid fa-trash" aria-hidden="true"></i>Supprimer</button>
    </div>`;

  $("[data-return]", view)?.addEventListener("click", () => openReturnSheet(loan));
  $("[data-print]", view).addEventListener("click", () => window.print());
  $("[data-edit]", view).addEventListener("click", () => openEditSheet(loan));
  $("[data-delete]", view).addEventListener("click", () => deleteLoan(loan));
}

function mailtoFor(loan) {
  const name = friendName(loan);
  const rem = L.remaining(loan);
  const verb = loan.kind === "advance" ? "avancé" : "prêté";
  const lines = [
    `Bonjour ${name},`,
    "",
    `Petit récap de ce que je t’ai ${verb} le ${fmtDay(loan.lentDay)} : ${whatText(loan)}.`,
    loan.description ? `(${loan.description})` : null,
    L.isOpen(loan)
      ? `Il reste ${L.fmtValue(loan, rem)} à ${L.verbReturn(loan)}${loan.dueDay ? `, prévu pour le ${fmtDay(loan.dueDay)}` : ""}.`
      : "C’est tout bon, le compte est soldé. Merci !",
    "",
    "Les bons comptes font les bons amis 🙂",
    myName()
  ].filter(l => l !== null);
  return `mailto:${encodeURIComponent(friendEmail(loan))}?subject=${encodeURIComponent(`Bons Comptes : ${loan.title}`)}&body=${encodeURIComponent(lines.join("\n"))}`;
}

/* =========================================================
   Retour : le prêteur signe à son tour
   ========================================================= */

function openReturnSheet(loan) {
  const rem = L.remaining(loan);
  const name = friendName(loan);
  const today = L.dayKey();
  const partial = loan.divisible && rem > 1;
  const valueField = !partial
    ? `<p class="sheet-text">${loan.nature === "money" ? "Remboursement complet" : "Retour complet"} : <strong>${esc(L.fmtValue(loan, rem))}</strong>.</p>`
    : loan.nature === "money"
      ? `<label class="field"><span>Montant remboursé <em>(reste ${esc(L.fmtMoney(rem))})</em></span>
           <span class="input-suffix"><input name="value" inputmode="decimal" value="${amountInput(rem)}"><i>€</i></span></label>`
      : `<label class="field"><span>Nombre d’éléments rendus <em>(reste ${L.fmtInt(rem)})</em></span>
           <input name="value" type="number" min="1" max="${rem}" step="1" value="${rem}" inputmode="numeric"></label>`;

  openSheet({
    title: loan.nature === "money" ? "Remboursement" : "Retour",
    wide: true,
    body: `
      <form class="return-form" novalidate>
        ${valueField}
        <div class="row">
          <label class="field"><span>Date</span><input name="day" type="date" value="${today}" min="${loan.lentDay}" max="${today}"></label>
        </div>
        <label class="field"><span>Note <em>(facultatif)</em></span><input name="note" maxlength="300" placeholder="Rendu en bon état, virement…"></label>
        <p class="hint">C’est à toi de signer : tu confirmes avoir récupéré ${loan.nature === "money" ? "la somme" : "ce qui est rendu"}.</p>
        ${signatureBlock("sign-back", myName())}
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
        const what = valid ? L.fmtValue(loan, v) : "…";
        const after = valid ? rem - v : rem;
        $("[data-legend]", form).textContent =
          `${myName()} confirme avoir récupéré ${what} de la part de ${name}` +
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
        if (pad.isEmpty()) return fail("Signe dans le cadre pour confirmer le retour.");
        const fileId = newId();
        const ret = {
          id: newId(), day: form.day.value || today, at: Date.now(), value: v,
          note: form.note.value.trim(), fileId, signedBy: myName(),
          text: $("[data-legend]", form).textContent
        };
        const closed = v >= rem;
        const batch = writeBatch(db);
        batch.set(fileDoc(loan.id, fileId), { type: "signature", data: pad.toDataURL(), createdAt: serverTimestamp() });
        batch.update(userDoc("loans", loan.id), {
          returns: arrayUnion(ret),
          status: closed ? "closed" : "open",
          closedAt: closed ? Date.now() : null,
          updatedAt: serverTimestamp()
        });
        batch.commit().catch(e => { console.error(e); toast("Enregistrement refusé par le serveur.", true); });
        toast(closed ? "Compte soldé, merci les bons amis" : "Retour enregistré");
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
      <form class="edit-form" novalidate>
        ${seg("kind", [["loan", "Prêt", "hand-holding-heart"], ["advance", "Avance", "hand-holding-dollar"]], loan.kind)}
        ${photoPicker(loan.photoThumb || "")}
        <label class="field"><span>Titre</span><input name="title" maxlength="120" value="${esc(loan.title)}" required></label>
        <label class="field"><span>Détails</span><textarea name="description" rows="2" maxlength="1000">${esc(loan.description || "")}</textarea></label>
        ${locked ? `<p class="hint">Le montant, la quantité et le mode de retour ne changent plus une fois un retour signé.</p>` :
          loan.nature === "money"
            ? `<label class="field"><span>Montant</span><span class="input-suffix"><input name="amount" inputmode="decimal" value="${amountInput(loan.amount)}"><i>€</i></span></label>`
            : `<label class="field"><span>Quantité</span><input name="quantity" type="number" min="1" max="9999" value="${loan.quantity || 1}"></label>`}
        ${locked ? "" : `<div class="field"><span>Retour</span>${seg("divisible", [["once", divisibleLabels(loan.nature).once], ["several", divisibleLabels(loan.nature).several]], loan.divisible ? "several" : "once")}</div>`}
        <label class="field"><span>Ami</span>${friendSelect(loan.friendId)}</label>
        <div class="row">
          <label class="field"><span>Date du prêt</span><input name="lentDay" type="date" value="${esc(loan.lentDay)}"></label>
          <label class="field"><span>À rendre le</span><input name="dueDay" type="date" value="${esc(loan.dueDay || "")}"></label>
        </div>
        <label class="check"><input type="checkbox" name="notify" ${loan.notify !== false ? "checked" : ""}><span>Me prévenir en cas de retard</span></label>
        <p class="hint">La signature de départ reste celle d’origine.</p>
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
            patch.divisible = q > 1 && radioValue(form, "divisible") === "several";
          }
        }
        const batch = writeBatch(db);
        if (friend.isNew) batch.set(userDoc("friends", friend.id), { name: friend.name, email: friend.email || "", createdAt: serverTimestamp() });
        if (photo.changed) {
          if (loan.photoFileId) batch.delete(fileDoc(loan.id, loan.photoFileId));
          if (photo.image) {
            const pid = newId();
            batch.set(fileDoc(loan.id, pid), { type: "photo", data: photo.image.full, createdAt: serverTimestamp() });
            patch.photoFileId = pid;
            patch.photoThumb = photo.image.thumb;
          } else {
            patch.photoFileId = null;
            patch.photoThumb = null;
          }
        }
        batch.update(userDoc("loans", loan.id), patch);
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
    const files = await getDocs(filesCol(loan.id));
    const batch = writeBatch(db);
    files.forEach(f => batch.delete(f.ref));
    batch.delete(userDoc("loans", loan.id));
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
        <p class="form-error hidden" role="alert"></p>
      </form>
      ${friend ? `
        <div class="friend-loans">
          <h3 class="group-title">En cours <span class="count">${owes.open.length}</span></h3>
          ${owes.open.length ? `<div class="loan-list">${owes.open.sort(sortOpen).map(loanCard).join("")}</div>` : `<p class="muted">Rien en cours avec ${esc(friend.name)}.</p>`}
          <div class="friend-actions">
            <a class="btn btn-ghost btn-small" href="#/nouveau?ami=${encodeURIComponent(friend.id)}"><i class="fa-solid fa-plus" aria-hidden="true"></i>Lui prêter quelque chose</a>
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
        const id = friend?.id || newId();
        setDoc(userDoc("friends", id), { name, email, ...(friend ? {} : { createdAt: serverTimestamp() }) }, { merge: true })
          .catch(e => { console.error(e); toast("Enregistrement refusé par le serveur.", true); });
        toast(friend ? "Ami modifié" : `${name} ajouté à tes amis`);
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
        batch.delete(userDoc("friends", friend.id));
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
    off: "Reçois un rappel quand un ami a dépassé la date de retour."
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
          try { await updateProfile(u, { displayName: name }); renderAccountBits(); toast("Nom enregistré"); }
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
  registration();
  refreshPush();
});

getRedirectResult(auth).catch(err => { console.error(err); showLoginError(err); });
