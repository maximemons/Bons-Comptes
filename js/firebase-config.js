import { initializeApp } from "https://www.gstatic.com/firebasejs/11.0.0/firebase-app.js";
import { getAuth, GoogleAuthProvider } from "https://www.gstatic.com/firebasejs/11.0.0/firebase-auth.js";
import {
  initializeFirestore,
  persistentLocalCache,
  persistentMultipleTabManager
} from "https://www.gstatic.com/firebasejs/11.0.0/firebase-firestore.js";

// La clé "apiKey" d'une app web Firebase identifie le projet, elle ne protège rien :
// la protection des données repose sur les règles Firestore (voir firestore.rules).
export const firebaseConfig = {
  apiKey: "AIzaSyAXtQwMwrUSLfWo_csXm8sURbfnie1_6jA",
  authDomain: "bons-comptes-ca576.firebaseapp.com",
  projectId: "bons-comptes-ca576",
  storageBucket: "bons-comptes-ca576.firebasestorage.app",
  messagingSenderId: "300063213631",
  appId: "1:300063213631:web:7423385b744e20e5c3108a"
};

// Clé publique VAPID pour les notifications push (Firebase Cloud Messaging) :
// console Firebase › Paramètres du projet › Cloud Messaging › Certificats Web Push.
// Laisser vide : les rappels de retard restent locaux (appli ouverte ou synchro périodique).
export const VAPID_KEY = "";

export const app = initializeApp(firebaseConfig);
export const auth = getAuth(app);
auth.languageCode = "fr";

// Cache local persistant : les prêts restent visibles même sans réseau.
export const db = initializeFirestore(app, {
  localCache: persistentLocalCache({ tabManager: persistentMultipleTabManager() })
});

export const googleProvider = new GoogleAuthProvider();
googleProvider.setCustomParameters({ prompt: "select_account" });
