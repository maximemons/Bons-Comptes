# Bons Comptes

*bons amis*

Ce que tu prêtes ou avances à tes proches, objets ou argent. Ton ami signe en partant, tu signes au retour. Pensé pour le téléphone, installable comme une appli (PWA), même base technique que *Mes compteurs* : fichiers statiques, Firebase Auth + Firestore, service worker.

## Les prêts

- **Prêt ou avance** : un prêt revient (l’objet est rendu, la somme remboursée) ; une avance, c’est quand tu as payé ou fourni quelque chose pour quelqu’un.
- **Objet ou argent** : un montant en euros, ou une quantité d’objets (1 par défaut, ou un lot : 6 chaises, 3 livres…).
- **Indivisible ou en plusieurs fois** :
  - *en une fois* : un seul bouton « Marquer comme rendu / remboursé » ;
  - *en plusieurs fois* : chaque versement ou chaque partie rendue est enregistrée et signée séparément, la barre de progression suit le reste dû. Un objet seul (quantité 1) est toujours rendu en une fois.
- **Description** : une photo (appareil photo ou galerie), un titre, des détails, la date du prêt et une **date de retour facultative** (raccourcis « Dans 1 semaine », « Dans 1 mois »).
- **Ami** : choisi dans la liste d’amis (nom + e-mail), ou créé à la volée depuis le formulaire.

## Les signatures

- **Au départ** : l’ami signe au doigt dans le cadre. Au-dessus, la phrase qu’il signe se met à jour en direct : « Alex reconnaît avoir reçu en prêt 120,50 € de la part de Maxime, à rembourser au plus tard le 8 décembre 2026. »
- **Au retour** : dans l’autre sens, c’est toi qui signes : « Maxime confirme avoir récupéré 50,00 € de la part d’Alex. Il reste 70,50 €. »
- Le texte signé est enregistré avec la signature, pour garder la trace exacte de ce qui a été accepté.
- Chaque prêt a son **reçu** (départ, ligne perforée, retours signés), **imprimable** ou enregistrable en PDF via le bouton « Imprimer le reçu ».
- **Envoyer le récap** ouvre un e-mail pré-rempli vers l’ami (si son e-mail est renseigné).

## Rappels de retard (notifications)

Un prêt est en retard le lendemain de sa date de retour s’il reste quelque chose à rendre. Il apparaît alors en tête de l’accueil avec un tampon « Retard N j ».

Activation : **Mon compte › Activer les notifications**. Au plus un rappel par jour et par appareil ; un rappel peut être coupé prêt par prêt (« Modifier › Me prévenir en cas de retard »).

Trois mécanismes se relaient, sans doublon :

1. **Push serveur (recommandé)** : la Cloud Function `lateReturnsReminder` tourne chaque matin à 9 h (Europe/Paris) et envoie un message Firebase Cloud Messaging, **même appli fermée**. Nécessite l’offre Blaze et une clé VAPID (voir plus bas).
2. **Appli ouverte ou en arrière-plan** : vérification à l’ouverture et minuteur.
3. **Synchronisation périodique** (Chrome/Android, appli installée) : le service worker vérifie seul de temps en temps.

Sans clé VAPID ni Cloud Function, les points 2 et 3 fonctionnent seuls (offre gratuite Spark).

Sur iPhone, les notifications web demandent iOS 16.4 ou plus et l’appli **ajoutée à l’écran d’accueil**.

## Compte

- Connexion **Google** ou **e-mail + mot de passe** (création de compte, mot de passe oublié).
- Le nom affiché sur les reçus se change dans **Mon compte**.
- Les données restent consultables hors connexion grâce au cache local de Firestore ; un prêt créé hors ligne est synchronisé au retour du réseau.

---

## Mise en route Firebase

Projet : `bons-comptes-ca576` (déjà renseigné dans `js/firebase-config.js` et `.firebaserc`).

1. **Authentication › Méthodes de connexion** : activer **Google** et **Adresse e-mail/Mot de passe**.
2. **Firestore Database** : créer la base (mode production, région `europe-west1` conseillée).
3. Publier les règles et l’index :
   ```
   firebase deploy --only firestore
   ```
4. **Authentication › Paramètres › Domaines autorisés** : ajouter le domaine d’hébergement s’il ne s’agit pas de `bons-comptes-ca576.web.app` (ex. `monpseudo.github.io`).

### Notifications push (facultatif, offre Blaze)

1. **Paramètres du projet › Cloud Messaging › Certificats Web Push** : générer une paire de clés, copier la clé publique dans `VAPID_KEY` (`js/firebase-config.js`).
2. Déployer la fonction :
   ```
   cd functions && npm install && cd ..
   firebase deploy --only functions
   ```
3. Dans l’appli : **Mon compte › Activer les notifications**. Le jeton de l’appareil est rangé dans `users/{uid}/devices`.

### Héberger

```
npm install -g firebase-tools
firebase login
firebase deploy --only hosting
```

Compatible aussi GitHub Pages (fichiers statiques, aucune compilation) ; dans ce cas seule la partie push demande Firebase Functions. Service worker et notifications demandent du HTTPS (ou `localhost`). En local : `npx serve .` puis `http://localhost:3000`.

## Données personnelles

L’appli manipule des données personnelles (noms et e-mails des amis, signatures, photos). Elles sont rangées sous le compte de l’utilisateur et protégées par les règles Firestore : **seul le propriétaire du compte peut les lire**, la Cloud Function n’y accède que pour composer le rappel. Pense à prévenir tes amis que leur nom et leur signature sont enregistrés ; supprimer un prêt efface aussi ses signatures et sa photo.

La clé `apiKey` d’une app web Firebase n’est pas un secret (elle identifie le projet) ; pour plus de sécurité, restreins-la aux domaines de l’appli dans Google Cloud Console › API et services › Identifiants.

## Structure

```
index.html
css/style.css
js/firebase-config.js    configuration et initialisation Firebase, clé VAPID
js/app.js                connexion, navigation, vues, formulaires, signatures, amis, compte
js/loans-core.js         calculs sur les prêts et rappels (commun appli / service worker)
js/signature-pad.js      cadre de signature (doigt, stylet, souris), export PNG recadré
js/images.js             réduction des photos dans le navigateur (JPEG < 900 Ko + miniature)
js/notifications.js      autorisation, jeton FCM, minuteur, liste transmise au service worker
sw.js                    service worker : push, synchronisation périodique, hors ligne, clic
functions/index.js       Cloud Function planifiée : rappel push quotidien des retards
firestore.rules          règles d’accès par compte
firestore.indexes.json   index pour la recherche des retards (collection group)
firebase.json            Firestore, Functions et Hosting
manifest.webmanifest     installation sur l’écran d’accueil
icons/                   icônes de l’appli et badge de notification
```

Données Firestore :

```
users/{uid}/friends/{id}             nom, e-mail
users/{uid}/loans/{id}               type (kind : "loan" | "advance"), nature ("item" | "money"),
                                     titre, détails, montant (amount, centimes) ou quantité,
                                     en plusieurs fois (divisible), ami (friendId + nom/e-mail recopiés),
                                     date du prêt (lentDay) et de retour (dueDay, "AAAA-MM-JJ" ou null),
                                     rappels (notify), photo (photoFileId + photoThumb),
                                     signature de départ (signOut : { fileId, signedBy, text, at }),
                                     retours (returns : [{ id, day, at, value, note, fileId, signedBy, text }]),
                                     statut ("open" | "closed"), soldé le (closedAt)
users/{uid}/loans/{id}/files/{fid}   photo ou signature (type, data : data URL)
users/{uid}/devices/{id}             jeton push FCM d’un appareil
```

Photos et signatures sont stockées dans Firestore (pas de Firebase Storage) : l’offre gratuite suffit pour tout sauf la Cloud Function.
