# GitHub Pages et Supabase

GitHub Pages sert uniquement les fichiers statiques. Les comptes, mots de passe et données domotiques sont hébergés dans Supabase; le code du site ne contient que l’URL du projet et sa clé `anon`/publishable publique. La table JSONB porte un nom peu évocateur, mais ce nom n’est pas une protection : **RLS et les règles SQL sont la sécurité**.

## Mise en service

1. Crée un projet Supabase et copie son URL ainsi que sa clé publique `anon`/publishable dans `supabase-config.js`. N’y mets jamais une clé `service_role`, un mot de passe Gmail ou une autre clé secrète.
2. Dans SQL Editor, exécute une seule fois `supabase/schema.sql`.
3. Dans Authentication → URL Configuration, ajoute l’URL GitHub Pages du dépôt aux URL autorisées, dont l’URL de redirection vers le site.
4. Active la confirmation d’adresse e-mail dans Authentication → Providers → Email et règle la longueur minimale des mots de passe à 12 caractères. Les comptes ne peuvent accéder à l’application qu’après confirmation. Le compte dont l’adresse vérifiée est `theochbrt@gmail.com` reçoit le rôle admin via le déclencheur SQL; aucun mot de passe n’est défini par le code.
5. Configure un SMTP personnalisé dans Supabase Authentication → SMTP Settings. Utilise Gmail SMTP et un **nouveau** mot de passe d’application après avoir révoqué celui partagé dans la conversation. Renseigne-le directement dans le tableau de bord Supabase, jamais dans GitHub, le dépôt, `supabase-config.js` ou le chat.
6. Dans Authentication → Email Templates, affiche `{{ .Token }}` dans les modèles de connexion et de réinitialisation de mot de passe afin que l’application puisse vérifier les codes numériques; conserve l’URL GitHub Pages pour les liens de confirmation.
7. Active GitHub Pages avec GitHub Actions (source « GitHub Actions »). Le workflow ne publie que le site et exclut le serveur local et les fichiers de données.

Une inscription nécessite un nom, une adresse e-mail vérifiée et un mot de passe. Supabase conserve les identifiants et les sessions; l’application ne stocke aucun mot de passe. Chaque compte reçoit un espace JSONB indépendant, protégé par Row Level Security. Un nouveau compte commence sans appareils, lampes, porte, alarme, réveils ni automatisations.

Les demandes de désarmement d’alarme, d’arrêt d’une intrusion et de déverrouillage de porte demandent un code ponctuel envoyé à l’adresse du compte avant de continuer. Ce code est une vérification par e-mail; ce n’est pas encore une approbation Push provenant d’un second appareil. La PWA et Supabase doivent être accessibles en HTTPS.

La gestion des ESP8266 et l’association des composants sont sauvegardées dans le compte. La communication matérielle hébergée sur GitHub Pages nécessitera encore la fonction Edge Supabase et le firmware correspondant; le serveur local existant ne devient pas automatiquement un pont cloud.
