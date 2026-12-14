# Cookie Focus

## Mettre en ligne (GitHub Pages)
1. Dépose tous les fichiers (le contenu du dossier, pas le zip) à la racine du dépôt.
2. Settings > Pages > Deploy from a branch > main / (root).
3. Partage l'adresse `https://TON-PSEUDO.github.io/NOM-DU-DEPOT/`.

## Installer
- iPhone (Safari) : Partager > Sur l'écran d'accueil.
- Android (Chrome) : menu ⋮ > Installer l'application.

Mot de passe par défaut : `cookie` (à changer en haut de `app.js`).

## Anti-triche
Toutes les heures, un bouton « Je suis toujours là » apparaît (son et vibration selon le téléphone). Sans réponse en 5 minutes, la fournée s'arrête et le temps depuis la dernière confirmation est perdu.

## Activer le classement entre copains
1. Sur https://console.firebase.google.com, crée un projet (offre gratuite).
2. Crée une « Realtime Database ».
3. Onglet Règles, colle puis publie : `{"rules":{"players":{".read":true,".write":true}}}`
4. Copie l'adresse de la base dans `DB_URL` en haut de `app.js`, sans `/` final.

Ces règles laissent toute personne connaissant l'adresse lire et modifier les scores.
Chacun doit prendre un pseudo différent.

## Limites
- Une appli web ne peut pas bloquer les autres applis : elle ne récompense que le temps passé sur son écran de concentration.
- La partie de chacun reste sur son téléphone ; seuls les scores sont partagés.
