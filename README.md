# Bons Comptes

Ce que tu prêtes à tes proches, et ce qu’ils te prêtent, objets ou argent. Celui qui reçoit signe au départ, celui qui récupère signe au retour. Pensé pour le téléphone, installable comme une appli (PWA), même base technique que *Mes compteurs* : fichiers statiques, Firebase Auth + Firestore, service worker.

## Les prêts

- **Dans quel sens** : « Je prête » (on te doit) ou « J’emprunte » (tu dois, par exemple « je reçois en prêt 50 € de Léa »). Le sens est choisi en tête du formulaire « Nouveau prêt », ou depuis la fiche d’un ami (« Lui prêter », « Lui emprunter »). L’accueil affiche les deux soldes côte à côte : « On te doit » et « Tu dois » ; un appui sur l’un filtre la liste.
- **Prêt ou avance** : un prêt revient (l’objet est rendu, la somme remboursée) ; une avance, c’est quand tu as payé ou fourni quelque chose pour quelqu’un.
- **Objet ou argent** : un montant en euros, ou une quantité d’objets (1 par défaut, ou un lot : 6 chaises, 3 livres…).
- **Remboursement en une ou plusieurs fois (argent seulement)** :
  - *en une fois* : un seul bouton « Marquer comme remboursé » ;
  - *en plusieurs fois* : chaque versement est enregistré et signé séparément, la barre de progression suit le reste dû.
  - Les objets (seuls ou en lot) reviennent en une fois ; le choix n’est pas proposé. Les lots créés avant ce changement en plusieurs fois le restent.
- **Description** : une photo (appareil photo ou galerie), un titre, des détails, la date du prêt et une **date de retour facultative** (raccourcis « Dans 1 semaine », « Dans 1 mois »).
- **Ami** : choisi dans la liste d’amis (nom + e-mail), ou créé à la volée depuis le formulaire.

## Les signatures

Celui qui reçoit signe au départ, celui qui récupère signe au retour :

| | Je prête | J’emprunte |
|---|---|---|
| Départ | l’ami signe : « Alex reconnaît avoir reçu en prêt 120,50 € de la part de Maxime, à rembourser au plus tard le 8 décembre 2026. » | tu signes : « Maxime reconnaît avoir reçu en prêt 50,00 € de la part de Léa. » |
| Retour | tu signes : « Maxime confirme avoir récupéré 50,00 € de la part d’Alex. Il reste 70,50 €. » | l’ami signe : « Léa confirme avoir récupéré 50,00 € de la part de Maxime, le compte est soldé. » |

- Le texte signé est enregistré avec la signature, pour garder la trace exacte de ce qui a été accepté.
- Chaque prêt a son **reçu** (départ, retours signés), téléchargeable en **PDF** (« Télécharger le reçu PDF ») ou imprimable.
- **Envoyer le récap** ouvre un panneau avec le destinataire, le message modifiable et **le reçu PDF joint par défaut** (case « Joindre le reçu en PDF » cochée) :
  - sur téléphone (et navigateurs qui savent partager des fichiers) : le partage natif ouvre l’appli d’e-mail avec le PDF en pièce jointe. Le partage ne peut pas remplir le destinataire : l’adresse de l’ami est copiée, il suffit de la coller ;
  - ailleurs : le PDF est téléchargé et l’appli d’e-mail s’ouvre, pré-remplie ; il reste à glisser le fichier dans le message ;
  - case décochée : e-mail pré-rempli sans pièce jointe, comme avant.
- Le PDF est fabriqué dans le navigateur (jsPDF, embarqué dans `js/vendor`, mis en cache) : il fonctionne hors ligne et rien ne passe par un serveur tiers.

## Rappels de retard (notifications)

Un prêt est en retard le lendemain de sa date de retour s’il reste quelque chose à rendre, dans un sens comme dans l’autre : « Alex devait rendre depuis 3 jours » pour un prêt, « Tu devais rendre à Léa depuis 3 jours » pour un emprunt. Il apparaît alors en tête de l’accueil avec un tampon « Retard N j ».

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

## Charte graphique

- **Logo** : deux cercles égaux qui se chevauchent. Vert, toi qui prêtes ; violet, toi qui empruntes ; au milieu, en encre, ce qui est partagé. Fichiers : `favicon.svg`, `favicon.ico`, `icons/`.
- **Couleurs** : les deux couleurs du logo portent le sens partout (montants, cartes, soldes, reçu) ; le reste reste discret.

  | Rôle | Clair | Sombre |
  |---|---|---|
  | Prêté (on te doit) | `#0B7A5E` | `#4CD3A9` |
  | Emprunté (tu dois) | `#6A4BE0` | `#A891FF` |
  | Encre, boutons principaux | `#1C2B25` | `#E8EFEA` |
  | Fond | `#EEF2EE` | `#0F1513` |
  | Surface | `#FFFFFF` | `#17201C` |
  | Retard | `#C8372D` | `#FF7B70` |

- **Typographie** : *Bricolage Grotesque* pour les titres et les montants, *Instrument Sans* pour le texte (Google Fonts).
- **Formes** : boutons et filtres en pilule, cartes arrondies, vignettes rondes cerclées de la couleur du sens. Le reçu reste blanc même en mode sombre : c’est un document signé.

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
js/app.js                connexion, navigation, vues, formulaires, signatures, amis, compte, récap
js/receipt-pdf.js        reçu au format PDF (A4), généré dans le navigateur
js/vendor/               jsPDF 4.2.1 (licence MIT), chargé à la première utilisation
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
users/{uid}/loans/{id}               sens (direction : "lent" | "borrowed", absent = "lent"),
                                     type (kind : "loan" | "advance"), nature ("item" | "money"),
                                     titre, détails, montant (amount, centimes) ou quantité,
                                     en plusieurs fois (divisible, argent seulement), ami (friendId + nom/e-mail recopiés),
                                     date du prêt (lentDay) et de retour (dueDay, "AAAA-MM-JJ" ou null),
                                     rappels (notify), photo (photoFileId + photoThumb),
                                     signature de départ (signOut : { fileId, signedBy, text, at }),
                                     retours (returns : [{ id, day, at, value, note, fileId, signedBy, text }]),
                                     statut ("open" | "closed"), soldé le (closedAt)
users/{uid}/loans/{id}/files/{fid}   photo ou signature (type, data : data URL)
users/{uid}/devices/{id}             jeton push FCM d’un appareil
```

Photos et signatures sont stockées dans Firestore (pas de Firebase Storage) : l’offre gratuite suffit pour tout sauf la Cloud Function.
