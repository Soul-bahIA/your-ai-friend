# CC LOT 5 — UI / User Flow Intelligence (écrans, appels, parcours)

> Plan unifié « Control Center + Autonomie 224 + Intelligence Lab », lot 5.
> Périmètre (Ext 6) : « routes, écrans, appels d'API, permissions, parcours ».
> Preuve de sortie : « Parcours « live » ou « canal » de 224Connect reconstitué avec ses fichiers ».

Cinquième lot du plan unifié. Soulbah sait maintenant répondre, **hors ligne**, à la question « **par quels écrans
passe ce parcours, et quels fichiers le font tourner ?** » sur un projet enregistré. Pour un parcours décrit par
quelques mots (« canal channel »), la réponse donne :

- les **écrans** du parcours, dans l'ordre de la navigation : interface (site, console), chemin complet, composant
  de l'écran, fichier et ligne, garde d'accès (connexion exigée, permission) ;
- pour chaque écran, les **endpoints** qu'il appelle (méthode et chemin complet), avec la ligne de l'appel dans le
  frontend, la chaîne de composants et de crochets qui y mène, le gestionnaire dans le backend, les **tables** lues
  ou écrites et la **migration** qui les définit ;
- les écrans **autour** du parcours (ceux qui y mènent, ceux où il mène) ;
- les **fichiers par couche** : écrans, code de l'interface, gestionnaires de l'API, backend, migrations.

Rien n'est exécuté : ni le frontend, ni un navigateur, ni le backend. Tout vient de l'index du code (LOT 3) et du
graphe (LOT 4), calculé à l'indexation, en lecture seule, par le lecteur du LOT 2.

**Résultat en bref** (détail dans « Preuve de sortie ») :

| Jeu | Écrans : rappel / précision | Endpoints : rappel / précision | Gestionnaire, fichier d'appel, garde | Fichiers étiquetés dans le parcours | Verdict |
|---|---|---|---|---|---|
| « canal » (développement) | 10/11 / 10/10 | 84/84 / 84/91 = 0,923 | 84/84, 84/84, 6/6 | 40/40 | **réussi** (48/48 contrôles) |
| « live » (indépendant, exécution unique, moteur figé) | **9/9 / 9/9** | **81/81 / 81/85 = 0,953** | 81/81, 81/81, 5/5 | 28/28 | **réussi** (47/47 contrôles) |

Les 11 endpoints « en trop » (7 + 4) ont tous été arbitrés **en faveur des étiquettes** : le moteur, statique,
suit des branches que l'écran ne prend jamais. Ce sont des erreurs du moteur ; elles restent comptées.

## Ce qui change pour vous

1. **Un onglet « Écrans » apparaît dans le Control Center** (Admin et plus), après « Graphe ». Pour le projet
   choisi :
   - **vue d'ensemble** : les interfaces relevées (une par application frontend), leurs pages, redirections et
     mises en page, les appels d'API reliés ou non à un endpoint connu ;
   - **parcours** : on tape quelques mots (français ou anglais), Soulbah rend les étapes, ce qui les entoure et les
     fichiers par couche ;
   - **routes** : la liste des pages, filtrable par interface et par mot ; un clic ouvre le **détail de l'écran**
     (garde, endpoints, écrans où il mène, écrans qui y mènent).
2. **Chaque lien est qualifié** : appel exact, à paramètre, préfixé par un utilitaire de requête, « ambigu »
   (plusieurs endpoints possibles), « supposé GET » (méthode non écrite) ; un appel sans endpoint connu est
   compté, jamais deviné.
3. **Le bouton « Indexer le code » construit aussi les écrans**, dans la même transaction que le code et le graphe.
   Une réindexation sans changement **n'écrit rien**.

## Ce qui a été construit

### Extraction (`backend/node-api/src/projects/codeIndex/uiExtract.ts`)

Pendant l'extraction TypeScript du LOT 3, sans typage ni exécution :

- **Arbres de routes React Router** : JSX (`<Routes>`, `<Switch>`, `<Route path element>`), objets
  (`createBrowserRouter([...])`, `useRoutes([...])`, constante typée `RouteObject[]`), `createRoutesFromElements`.
  Pour chaque route : chemin tel qu'écrit, route index, **écran** (composant le plus intérieur de l'élément,
  `Component`, chargement à la demande `lazy(() => import(...))`, `async lazy() { ... await import(...) }`),
  **enveloppes** autour de l'écran (composants et fonctions de garde, avec leurs valeurs littérales de
  permission), conditions (`hasPermission(me, 'x') ? <A/> : <Navigate/>`), redirections.
  - Arbres imbriqués dans l'élément d'une route (`element={<Mise en page><Routes>…</Routes></…>}`, `render` v5) :
    leurs routes descendent de la route qui les rend.
- **Appels d'un chemin** : clients HTTP (`call('/v1/x')`, `api.get(...)`, `api.delete(...)`, `fetch`), navigation
  (`navigate`, `history.push`, `location.replace`), liens (`<Link to>`, `<a href>`, `to={{ pathname }}`), chemins
  portés par un objet (`{ method, path }`) ou rendus par une fonction (`return \`/x/${id}\``), branches d'une
  condition et constantes locales. Chaque chemin devient un **motif** : segments dynamiques `:*`, requête retirée,
  base d'URL dynamique en tête retirée.
- **Utilitaires de requête** : une fonction qui **préfixe** le chemin reçu (`fetch(\`${base}/console/v1${path}\`)`)
  ou qui le **transmet** à une autre est relevée avec la méthode HTTP et la nature (API ou navigation) de son
  appel. Seul un paramètre au nom de chemin (`path`, `url`, `endpoint`, `…Path`…) qui PROLONGE le chemin en fait un
  préfixe ; `/x/${id}`, `/x?q=${q}`, `/item-${slug}` restent des appels.
- **Sécurité des valeurs relevées** : aucune valeur n'est gardée si elle contient un caractère de contrôle, une
  adresse électronique, un secret reconnu ou un mot qui ressemble à un jeton ; un segment de chemin de ce genre
  est masqué.

### Modèle (`backend/node-api/src/projects/graph/uiModel.ts`)

- **Interfaces** : une par composant frontend (LOT 2) qui porte au moins une route ; un arbre sans route (un
  interrupteur d'une bibliothèque de composants) n'en fait pas une.
- **Chemins complets** : routes jointes à leurs parents ; un arbre rendu par l'écran d'une route `x/*` prend son
  préfixe, y compris un arbre tenu par une constante que l'écran rend (`useRoutes(routes)`).
- **Gardes** : composants et fonctions de garde de la route et de ses parents, par leur forme (`Require…`,
  `Protected…`, `…Guard`, `…Only`) et leur sens (connexion, compte, rôle, permission) ; jamais une mise en page, un
  fournisseur ou une page ; `Guest…`, `Public…`, `…Anonymous…` = réservé aux visiteurs ; une garde qui enveloppe des
  routes enfants est une mise en page (jamais une page). `role` n'est une permission que sur une garde (sinon c'est
  l'attribut ARIA).
- **Appels** : un appel d'un client HTTP est relié à l'endpoint du LOT 4 au meilleur score (littéral = littéral,
  paramètre, un segment littéral commun EXIGÉ ; replis « préfixe de mandataire » et « fin du chemin » pour les
  seuls clients) ; un appel sans endpoint reste un appel d'API non relié, **jamais une navigation faute de mieux**.
  Un appel écrit à la ligne même d'une déclaration de route n'est jamais relié à l'endpoint qu'il déclare.
- **Écran → endpoints, écran → écrans** : parcours en largeur depuis le composant de l'écran le long des appels,
  rendus et valeurs passées (crochets, callbacks), arrêté aux écrans des autres pages ; chaque lien garde sa chaîne
  (« via »), utilitaire de requête compris.

### Écriture (`uiWriter.ts`) et migration `20261003000500_cc05_ui_flows`

- Tables existantes du socle (`ui_surfaces`, `ui_routes`, `ui_components`, `ui_api_links`, `ui_actions`) étendues,
  table `ui_api_calls` ajoutée ; écriture **par écarts** dans la transaction de l'indexation.
- `ui_components_unique` : `(surface_id, name, file_id)` en NULLS DISTINCT, pour qu'un fichier supprimé qui porte
  deux composants homonymes ou une route ET son écran se supprime sans conflit.
- RLS activée, aucun droit pour `anon`, `authenticated` ni `PUBLIC` ; retour arrière testé (voir « Suites »).
- **Jamais appliquée à Supabase** sans accord explicite (comme cc01 et cc04).

### Lecture (`uiQuery.ts`) et routes (`backend/node-api/src/routes/ui.ts`)

- `GET /api/admin/projects/:slug/ui`, `/ui/routes?q&surface`, `/ui/screen?path&surface`, `/ui/flow?q`.
- Admin et plus, session d'administration (TOTP) ; clé agent refusée ; 60 requêtes par minute ; paramètres
  inconnus refusés ; dépôts archivés ou non autorisés invisibles.
- Parcours : mots (au plus 6, formes françaises et anglaises : pluriels, -al/-aux, -y/-ies, accents ignorés)
  cherchés dans le chemin, le nom de l'écran et le nom de son fichier ; étapes ordonnées par interface, profondeur
  puis navigation ; bornes : 60 étapes, 40 écrans autour, 300 fichiers par couche.

### Control Center : onglet « Écrans » (`frontend/src/components/controlCenter/UiPanel.tsx`)

- Choix du projet (celui qui a un dépôt indexé par défaut), bouton « Actualiser les écrans ».
- **Vue d'ensemble** : par interface, pages, redirections, pages gardées, appels d'API reliés, ambigus et sans
  endpoint connu.
- **Parcours** : saisie bornée (120 caractères, vérifiée avant tout appel) ; étapes numérotées avec interface,
  chemin, écran, fichier et ligne, accès (« connexion exigée », « visiteurs seulement », « non relevé »),
  permissions, mots qui ont fait entrer l'étape ; pour chaque endpoint : méthode, chemin, règle de correspondance
  (signalée quand elle est incertaine), fichier de l'appel, chaîne, gestionnaire, tables et migration ; écrans
  autour ; fichiers par couche.
- **Routes** : filtre par mot et par interface, puis détail d'un écran (endpoints, écrans où il mène et qui y
  mènent).
- Session d'administration perdue : remontée au Control Center (nouvelle saisie du code), jamais un écran vide.
- Logique commune extraite de l'onglet « Graphe » (`useLoad.ts`) ; libellés et types dans `frontend/src/lib/ui.ts`.

## Protocole d'évaluation (figé AVANT la première exécution de la preuve)

Ce protocole est écrit avant que la preuve ne soit lancée contre les étiquettes. Il ne change pas après coup.

### Étiquettes

- Deux parcours de 224Connect (`Desktop\224`, lecture seule), étiquetés à la main par un agent indépendant qui ne
  pouvait que lire (Read, Grep, Glob), sans accès au moteur :
  - **« canal »** : jeu de **développement**. Le moteur a été corrigé en regardant ses écarts : ses mesures sont
    optimistes et ne valent pas preuve de généralisation.
  - **« live »** : jeu **indépendant** (« held-out »). Le fichier n'a JAMAIS été ouvert. Il est posé **une seule
    fois**, moteur figé, après toutes les corrections et les trois relectures. Aucun changement du moteur après.
- Fichiers privés `backend/node-api/test/e2e/private/cc05-canal-labels.json` et `cc05-live-labels.json`, hors git :
  ils décrivent l'intérieur du projet analysé. Empreintes SHA-256 du gel (2026-12-25, avant toute exécution) :
  - canal : `058f2bcaadeb97e68f80767a9143ad23a07c4964b55833995451d270a3d5f941` ;
  - live : `db4ee13880d53253450a1d8ea44a5d4727ea5703c70249743f7ce64f81e9ffb7`.
  La preuve recalcule l'empreinte et échoue si le fichier a changé.
- Contenu d'un jeu : la liste des écrans du parcours (`in`) et des écrans en bordure (`borderline` : rattachés au
  parcours, mais d'un autre domaine) ; quelques écrans étudiés en détail (`deep`) : garde, endpoints (méthode,
  chemin complet, fichier d'appel, gestionnaire, tables), endpoints incertains, navigations.

### Interrogation du moteur

- Le parcours est demandé à la route du Control Center, comme le ferait l'interface, avec des mots figés ici,
  choisis sans regarder les routes : **canal → `canal channel`** ; **live → `live direct`**.
- Le détail de chaque écran étudié est demandé à `/ui/screen` (navigations).

### Mesures et seuils (figés)

Normalisation des deux côtés : interface par son nom court (`web`, `admin`), paramètres `:x`, `{x}` et `${x}`
remplacés par `:p`, barre finale retirée, méthode en majuscules.

| # | Mesure | Seuil |
|---|---|---|
| 1 | Rappel des écrans `in` parmi les étapes | ≥ 0,80 |
| 2 | Précision des étapes : étapes `in` / (étapes `in` + étapes hors étiquettes) ; étapes en bordure neutres | ≥ 0,80 |
| 3 | Rappel des endpoints des écrans étudiés (micro) ; endpoints incertains neutres | ≥ 0,85 |
| 4 | Précision des endpoints des écrans étudiés (micro) | ≥ 0,85 |
| 5 | Gestionnaire backend juste (fichier), parmi les endpoints trouvés | ≥ 0,95 |
| 6 | Fichier d'appel frontend juste, parmi les endpoints trouvés | ≥ 0,90 |
| 7 | Garde juste par écran étudié (connexion exigée ou non ; permission étiquetée présente) | ≥ 0,80 |
| 8 | Fichiers étiquetés (écran, appel, gestionnaire) présents dans les fichiers du parcours | ≥ 0,90 |

Mesures publiées sans seuil : tables des endpoints trouvés, navigations par écran étudié, temps d'indexation et de
réponse.

Contrôles indépendants (fichiers relus par la preuve, hors de node-api), seuil 0,98 chacun : chaque route pointe
une ligne qui porte son chemin ; chaque page pointe la définition de son écran ; chaque appel relié pointe une
ligne qui porte un segment de son chemin. Plus : chaque fichier du parcours existe ; chaque couche (écrans, code de
l'interface, gestionnaires, migrations) est non vide.

### Arbitrage

- Un endpoint « en trop » ou « manquant », ou une étape hors étiquettes, est examiné en relisant le code par un
  agent **indépendant** du moteur, avec une preuve `fichier:ligne`.
- Règle : le moteur a raison si l'endpoint est réellement appelé par l'écran rendu, dans au moins une situation
  atteignable par l'utilisateur (le moteur est statique : il ne sait pas qu'une branche est morte) ; l'étiquette a
  raison si la branche ne peut pas s'exécuter depuis cet écran (drapeau jamais posé, code mort, autre écran).
- Arbitrages privés (`cc05-<jeu>-adjudications.json`) ; ce document en publie le nombre, le motif (sans chemin) et
  l'empreinte.
- Mesures publiées BRUTES et ARBITRÉES ; les seuils s'appliquent aux mesures arbitrées.

## Preuve de sortie

La preuve (`npm run proof:cc05`, `test/e2e/ccLot5Proof.ts`) tourne sur la vraie pile locale (base de dev, jamais
Supabase) et sur le vrai projet `Desktop\224`, en lecture seule. Chaque exécution indexe deux fois tout le projet,
relit routes, écrans et appels dans les fichiers, puis demande le parcours à la route du Control Center.

### Développement sur le jeu « canal » (avant la preuve)

Le moteur a été mis au point sur ce jeu avec des scripts locaux (6 parcours évalués en cours de route). C'est
pourquoi ses mesures ne valent pas preuve de généralisation. Corrections faites en le regardant : préfixe d'un
utilitaire de requête pris à tort sur un segment (`/x/${id}`), fabriques de chemin passées à un crochet de
pagination, rapprochements faibles (`/a/b` relié à `/:x/:y`), « `*` » préféré à « `/` » pour l'accueil, chemin
rendu par une fonction pris pour un appel d'API.

### Exécutions de la preuve sur « canal »

| Exécution | Contrôles | Ce qui a échoué | Suite donnée |
|---|---|---|---|
| 1 | 47/48 | Contrôle indépendant « appels relus » : 2039/2103 = 0,970 < 0,98. Les 64 écarts examinés : tous des chemins portés par une **constante** (`to: X_PATH`, `<Link to={cible}>`, `call(chemin, …)`, 60 navigations et 4 appels d'API). Le moteur suit la constante jusqu'à sa valeur, le contrôle ne la suivait pas. | Le contrôle (pas le moteur) relit aussi la déclaration de la constante : même fichier, sinon constante de l'index. **Seuil inchangé.** |
| 2 | **48/48** | — | — |

Mesures de l'exécution 2 :

| Mesure | Valeur |
|---|---|
| Indexation complète (code + graphe + écrans) | 56,3 s, dont modèle des écrans 0,8 s et écriture 0,9 s |
| Réindexation sans changement | 58,8 s ; **0 ligne** réécrite (écrans, graphe, code) |
| Écrans relevés | 2 interfaces, 243 pages (243 écrans résolus, 0 non résolu), 1 redirection, 5 mises en page, 179 pages gardées, 1 chemin calculé non placé |
| Appels | 1 496 appels d'API (1 377 reliés, 26 ambigus, 93 sans endpoint connu), 711 navigations ; 2 318 liens écran → endpoint, 1 198 liens écran → écran |
| Contrôles indépendants | routes 244/244, écrans 243/243, appels 2 101/2 103 (62 par une constante) |
| Parcours « canal channel » | 15 étapes, 134 endpoints, 197 tables, 264 fichiers (écrans 8, code de l'interface 72, gestionnaires 27, backend 11, migrations 146), tous présents dans le projet ; 5,9 s par la route (preuve tracée) |
| Écrans du parcours | rappel 10/11 = 0,909 ; précision 10/10 (5 étapes en bordure, 0 hors étiquettes) |
| Endpoints des 6 écrans étudiés | rappel 84/84 ; précision 84/91 = 0,923 (brute = arbitrée) |
| Gestionnaire / fichier d'appel / garde | 84/84, 84/84, 6/6 |
| Tables (sans seuil) | 183/199 |
| Navigations (sans seuil) | 34/35, plus 21 cibles hors étiquettes |
| Fichiers étiquetés dans le parcours | 40/40 |
| Hors ligne | parcours : 0 fichier du projet touché, 0 programme, 0 connexion hors de la machine |

L'écran manqué ne porte aucun des deux mots ni dans son chemin, ni dans son nom, ni dans son fichier.

### Jeu indépendant « live » : exécution unique, moteur figé

- Moteur figé le 2026-12-25 à 12:48:40 (heure de Paris), après les 3 relectures, toutes les corrections et toutes
  les suites. Empreinte des sources de node-api (`find src -name "*.ts" | sort | xargs sha256sum | sha256sum`) :
  `0aaba7849c00d56ee6d94bb83e01c9f5ec88b593e4bb9245870d48c6fb18c91a`.
- Le fichier d'étiquettes n'avait jamais été ouvert. Il est posé **une fois** (`CC05_LABELS=heldout`).
- Après l'exécution, seuls des **commentaires** ont changé dans les sources (noms du projet analysé remplacés par
  des noms inventés). Une réindexation de 224Connect a ensuite réécrit **0 ligne** (code, graphe, écrans) : le
  modèle produit est identique.

Résultat : **47/47 contrôles réussis.**

| Mesure | Valeur | Seuil |
|---|---|---|
| Écrans du parcours : rappel | 9/9 = 1,000 | ≥ 0,80 |
| Étapes justes : précision | 9/9 = 1,000 (0 en bordure, 0 hors étiquettes) | ≥ 0,80 |
| Endpoints des 5 écrans étudiés : rappel | 81/81 = 1,000 | ≥ 0,85 |
| Endpoints : précision | 81/85 = 0,953 (brute = arbitrée) | ≥ 0,85 |
| Gestionnaire backend juste | 81/81 | ≥ 0,95 |
| Fichier d'appel juste | 81/81 | ≥ 0,90 |
| Garde juste | 5/5 | ≥ 0,80 |
| Fichiers étiquetés dans le parcours | 28/28 | ≥ 0,90 |
| Tables | 176/177 | sans seuil |
| Navigations | 16/23, plus 21 cibles hors étiquettes | sans seuil |
| Parcours « live direct » | 9 étapes, 84 endpoints, 138 tables, 176 fichiers ; 4,4 s | — |
| Indexation / réindexation | 79,1 s / 76,3 s (machine chargée), 0 ligne réécrite | — |

Navigations manquées (7) : 2 viennent d'une cible étiquetée avec sa requête (`?type=…`), que la normalisation
figée ne retire pas alors que le moteur la retire. Les 5 autres sont des liens que le moteur ne suit pas. Elles
n'ont pas été examinées une à une : la mesure n'a pas de seuil.

### Arbitrages (11, tous en faveur des étiquettes)

Rendu par un agent indépendant, en lecture seule, avec les arguments des deux côtés. Chacun s'appuie sur des
preuves `fichier:ligne` gardées dans les fichiers privés.

| Motif (sans chemin) | « canal » | « live » |
|---|---|---|
| Signalement « IA » : l'écran ne passe jamais l'indicateur qui choisit cette route | 2 | 1 |
| Consentement de traduction : n'existe que pour les messages privés, pas pour les textes de ces écrans | 4 | 2 |
| Suppression d'un commentaire : relit une publication seulement pour un autre type de contenu | 1 | 0 |
| Mesure d'audience d'une liste : jamais activée sur cet écran | 0 | 1 |

Empreintes : `cc05-canal-adjudications.json` `fe087eb3d56ffc4e88405ec1ca45a6800954ae56c4c4e9d781a6dbe83d7deea3` ;
`cc05-live-adjudications.json` `e7e130241fff3e22c9a3cb347c7ce26137cb118744ba6cb5177290bc272a0c22`.

**Ce que cela dit du moteur** : il relie un écran à tout ce que son arbre de composants PEUT appeler. Il ne sait
pas qu'une propriété n'est jamais posée sur un chemin donné. Sur les deux jeux, cela coûte 5 à 8 % de précision
et rien en rappel.

## Relectures adversariales (3, rendues avant la mise au point finale)

### Sécurité (6 constats : 5 corrigés, 1 gardé)

| # | Constat | Correction |
|---|---|---|
| 1 | Moyen : un caractère NUL ou une demi-paire isolée dans un fichier analysé faisait échouer toute l'indexation | `wellFormedText` partout (valeurs, chemins, chemins de route du LOT 4) ; chemin à caractère de contrôle refusé |
| 2 | Faible : valeurs de garde et de permission sans `redactText` ; requêtes et jetons courts gardés dans les chemins | valeurs filtrées (secrets, adresses, jetons) ; requête retirée, segment suspect masqué à l'écriture |
| 3 | Faible : des compteurs incluaient des dépôts non autorisés | visibilité appliquée à tous les compteurs |
| 4 | Faible : une expression régulière lente permettait de bloquer `/ui/flow` | découpage linéaire, saisie bornée à 200 caractères |
| 5 | Faible : la nouvelle table sans REVOKE | REVOKE pour PUBLIC, anon, authenticated ; vérifié par le test de migration |
| 6 | Info : l'autorisation au niveau du PROJET n'est pas vérifiée (comme aux LOT 3 et 4) | gardé, cohérent avec les lots précédents ; à traiter pour toutes les routes de projet à la fois |

### Intégrité des données (5 constats : 3 corrigés, 2 limites écrites)

| # | Constat | Suite |
|---|---|---|
| 1 | Bug : deux composants homonymes dans deux fichiers supprimés bloquaient l'indexation pour toujours (SET NULL + unique NULLS NOT DISTINCT) | unique rendue NULLS DISTINCT (la piste « ON DELETE CASCADE » a été abandonnée : elle cassait la suppression d'un fichier qui porte une route ET son écran) |
| 2 | Identifiants dérivés instables : noms d'interface homonymes ; fichier illisible | noms stables (tri par nom, dossier, clé) ; **limite** : un fichier TSX devenu illisible retire ses routes à l'indexation suivante |
| 3 | Lignes ajoutées à la main sur une interface dérivée supprimées à l'indexation | **limite** : aucune écriture manuelle n'existe encore ; à revoir quand il y en aura une |
| 4 | Conventions de la migration | forme de la table et contraintes vérifiées dans la migration |
| 5 | Compteurs discordants, égalités d'ordre | compteurs alignés, ordres départagés |

### Extraction et modèle (14 constats : 9 bugs, 5 mineurs, tous corrigés)

| # | Constat | Correction |
|---|---|---|
| 1 | `api.get('/x')` sur un receveur de routes du LOT 4 jamais relevé | relevé aussi pour l'interface quand aucun gestionnaire n'est écrit ; jamais relié à sa propre déclaration |
| 2 | `delete`, `push`, `replace` écartés même pour un client HTTP ou une navigation | gardés quand le receveur en est un |
| 3 | Préfixe pris sur une requête, un morceau de segment ou un paramètre quelconque | seul un paramètre au nom de chemin qui prolonge le chemin |
| 4 | Appel d'un client sans endpoint classé « navigation » | reste un appel d'API non relié |
| 5 | Méthode et nature d'un utilitaire perdues | portées par le préfixe et la transmission |
| 6 | `AuthLayout` pris pour une garde ; `GuestGuard`, `PublicRoute` non reconnus | mises en page, fournisseurs, pages exclus ; visiteurs reconnus |
| 7 | Arbres imbriqués dans un élément de route (v6, v5) mal placés | descendants de la route qui les rend |
| 8 | Constante `RouteObject[]` rendue sous un écran sans préfixe | prend le préfixe des écrans qui la rendent |
| 9 | `async lazy() { … await import() }` non suivi | premier `import()` du bloc (routes objet seulement) |
| 10 | Garde qui enveloppe des enfants comptée comme page | mise en page |
| 11 | `role="main"` (ARIA) lu comme permission | `role` lu seulement sur une garde |
| 12 | Arbre sans route (interrupteur d'une bibliothèque) = interface | au moins une route exigée |
| 13 | `navigate(a ? '/x' : '/y')`, constante locale non suivis | branches et constantes suivies |
| 14 | Recherche quadratique des routes index | ensemble précalculé |

Deux remarques laissées : `memoize(() => import())` pris pour un chargement à la demande ; un `pathname` compté deux
fois dans un cas rare.

### Trouvé par les suites et la preuve

- Le test de la migration insérait deux lignes avec `RETURNING … INTO` : corrigé (test).
- Le parcours ne listait pas le fichier de l'utilitaire de requête : l'utilitaire est ajouté au bout de la chaîne
  d'un lien, son fichier entre dans « code de l'interface ».
- Le contrôle « appels relus » de la preuve ne suivait pas les constantes (voir l'exécution 1).

## Suites de tests (2026-12-25)

| Suite | Résultat |
|---|---|
| node-api `tsc --noEmit` | propre |
| node-api unitaires | 38 fichiers, 605 tests réussis (dont 23 sur les écrans et parcours, 32 sur le graphe) |
| node-api intégration (`dev_db.sh test`, base `soulbah_test`) | 15 fichiers, 94 tests : 89 réussis au premier passage ; 2 fichiers (planificateur V2, worktrees V2) en dépassement de délai pendant que les tests du frontend tournaient en même temps, puis 12/12 réussis relancés seuls |
| Base de test recréée (`dev_db.sh testdb`) | 52 migrations appliquées, 48 rejouées sans erreur ; 21 tests de migration réussis |
| Retour arrière de cc05 (copie jetable de la base de test) | descente : table retirée, contrainte d'origine rendue ; remontée deux fois ; test de migration réussi |
| frontend `tsc` (tsconfig.app.json), `eslint .` | propres |
| frontend vitest | 24 fichiers, 268 tests réussis (dont 7 sur l'onglet « Écrans ») |
| Analyse avant publication | aucun nom ni chemin des étiquettes privées dans les fichiers publiés |

## Limites connues

- **Branches statiques** : voir les arbitrages. Le moteur ne suit pas la valeur des propriétés.
- **Parcours par mots** : un écran qui ne porte aucun des mots (chemin, nom, fichier) n'entre pas dans le
  parcours, même s'il en fait partie.
- **Fichier illisible** : ses routes disparaissent à l'indexation suivante, jusqu'à ce qu'il redevienne lisible.
- **Lignes manuelles** sur une interface dérivée : supprimées à l'indexation (aucune écriture manuelle n'existe
  encore).
- **Scripts dans le dossier d'une application** (scripts d'essai) : leurs navigations sont comptées dans les
  statistiques, sans jamais être atteintes depuis un écran.
- **Autorisation au niveau du projet** : comme aux LOT 3 et 4 (constat 6 de la relecture sécurité).

## Base de données de production

La migration `20261003000500_cc05_ui_flows` n'est appliquée qu'à la base de dev locale et à la base de test.
**Jamais à Supabase sans accord explicite.** Après application, relancer `scripts/sql/soulbah_api_grants.sql`, car
la table `ui_api_calls` est nouvelle.
