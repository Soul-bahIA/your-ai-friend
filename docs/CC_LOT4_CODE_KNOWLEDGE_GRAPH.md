# CC LOT 4 — Code Knowledge Graph (bases, API, analyse d'impact)

> Plan unifié « Control Center + Autonomie 224 + Intelligence Lab », lot 4.
> Périmètre : « Code Knowledge Graph + Database Intelligence + API Intelligence : graphe fichiers, fonctions,
> routes, tables, policies, fonctions SQL ; analyse d'impact ».
> Preuve de sortie : « Impact d'une fonction ou d'une table vérifié sur 10 cas étiquetés ».

Quatrième lot du plan unifié. Soulbah sait maintenant répondre, **hors ligne**, à la question « **si je change
cette fonction ou cette table, qu'est-ce qui casse ?** » sur un projet enregistré. La réponse liste :

- les **endpoints** (méthode et chemin complet) dont l'exécution atteint la cible ;
- le code, les fonctions SQL et les vues traversés ;
- les politiques RLS, les déclencheurs, les index et les tables liées par clé étrangère ;
- les tests concernés.

Pour cela, l'indexation du code (LOT 3) construit en plus trois choses :

- **Database Intelligence** : le schéma ACTUEL de chaque base, obtenu en **rejouant le texte** de ses migrations.
  Soulbah ne se connecte jamais à la base du projet et n'exécute jamais une migration.
- **API Intelligence** : les endpoints à chemin complet (préfixes de montage compris) et l'authentification
  déclarée de chacun.
- **Code Knowledge Graph** : les liens entre le code, les fonctions SQL et les tables (appels RPC, `.from('t')`,
  SQL écrit dans les chaînes).

Tout reste **en lecture seule**, par le lecteur du LOT 2. Le graphe ne relit aucun fichier : il n'utilise que ce
que l'indexation a déjà lu.

**Résultat en bref** (détail dans « Preuve de sortie ») :

| Jeu | Endpoints : rappel | Précision | Tous les cas au-dessus de F1 0,5 ? | Verdict |
|---|---|---|---|---|
| 10 cas étiquetés (preuve de sortie du lot) | 0,957 (44/46) | 1,000 | oui | **réussi** |
| 6 cas indépendants, jamais vus par le moteur | 0,950 (57/60) | 1,000 | **non** (1 cas à 0 : méthode atteinte par un `Protocol` à un pas de la cible) | **échec du seuil 3** |

## Ce qui change pour vous

1. **Un onglet « Graphe » apparaît dans le Control Center** (Admin et plus). Pour le projet choisi, il montre :
   - **les bases** relevées dans les migrations : tables, fonctions, politiques, déclencheurs, index, clés
     étrangères, et ce qui n'a pas pu être modélisé (blocs DO, SQL dynamique), **compté, jamais deviné** ;
   - **les risques déclarés** :
     - fonction **à risque** : SECURITY DEFINER sans `search_path` fixé ;
     - fonction **à revoir** : SECURITY DEFINER appelable par un visiteur anonyme ;
     - politique **à risque** : écriture ouverte à tous (`true` pour public ou anon) ;
     - politique **à revoir** : lecture ouverte à tous ;
   - **les services** (un par dépôt ou dossier d'application) et les tables qu'ils lisent ou écrivent ;
   - **les endpoints**, filtrables, avec l'authentification déclarée (« protégé », « ouvert », « non reconnu ») ;
   - **l'analyse d'impact** : on choisit « fonction » ou « table », on tape le nom. Base, fichier et ligne sont
     facultatifs. Si plusieurs définitions répondent, la liste des candidats s'affiche, avec un bouton « Analyser
     celle-ci » sur chacun. Si la base demandée ne contient pas la cible, l'onglet le dit et propose celles des
     autres bases.
2. **Chaque lien est qualifié.**
   - **Certain** : la référence a été résolue par l'index (import suivi jusqu'à la définition).
   - **« Par nom, à vérifier »** : seul le nom correspond, par exemple une méthode appelée sur un objet reçu en
     paramètre. Ce lien n'est retenu que dans trois cas :
     - la cible est une **méthode de classe** au nom distinctif : une seule implémentation, ou des implémentations
       toutes dans la même hiérarchie de classes (une fonction libre se résout par son import, jamais par son nom) ;
     - la cible est une **fonction SQL** et l'appel non résolu est un appel SQL (RPC, SQL écrit) ;
     - la cible est une **table** et la référence non résolue est une lecture ou une écriture SQL.
   - Chaque endpoint est rendu avec la chaîne d'appels qui y mène (« via »).
3. **Le bouton « Indexer le code » du LOT 3 construit aussi le graphe**, dans la même transaction. Sur
   224Connect, l'indexation complète prend **18 à 25 s** sur ce PC (jusqu'à 42 s quand la machine est chargée).
   - Une réindexation sans changement **n'écrit rien**, ni dans l'index ni dans le graphe.
4. **Une analyse d'impact répond en 10 ms en général** sur 224Connect. La première après une indexation prend
   environ 1 s : le graphe est chargé en mémoire.

## Ce qui a été construit

### Rejeu des migrations (`backend/node-api/src/projects/graph/ddl.ts`, `dbModel.ts`)

- **Une base = un dossier de migrations.** Par exemple, `…/base1-coeur/supabase/migrations` donne la base
  « base1-coeur ». Les fichiers sont rejoués dans l'ordre de leur nom, comme la CLI Supabase.
- **Les instructions viennent du lecteur lexical SQL** (`codeIndex/sqlLex.ts`). Il a déjà retiré les commentaires
  et vidé les chaînes : aucune valeur littérale n'arrive au rejeu. Les expressions sont bornées et ancrées au début
  de l'instruction.
- **Ce que le rejeu suit :**
  - tables et vues (création, renommage, suppression), colonnes, clés primaires et étrangères, RLS ;
  - fonctions : `CREATE OR REPLACE` garde les droits ; `DROP` ; `ALTER` (SECURITY DEFINER, `search_path`,
    renommage) ;
  - droits d'exécution (`GRANT` / `REVOKE`, `ALTER DEFAULT PRIVILEGES`) ;
  - politiques, déclencheurs, index.
- **Ce qu'il ne suit pas** (blocs DO, SQL dynamique) est compté par base, jamais deviné. Sont aussi comptés comme
  non modélisés :
  - un nom inutilisable (vide, plus de 200 caractères) ;
  - un `ALTER DEFAULT PRIVILEGES` de plus de 600 caractères ;
  - le reste d'une base dont le rejeu dépasse son budget de travail (20 millions d'opérations élémentaires) : une
    suite hostile de renommages ne bloque pas l'indexation.
- **Détails suivis** : `ALTER TABLE … SET SCHEMA` déplace aussi les index de la table ; une clé étrangère sans nom
  reçoit le nom que Postgres lui donnerait (`<table>_<colonnes>_fkey`) ; `DROP INDEX x` sans schéma vise
  `public.x`.
- **Chaque définition SQL de l'index reçoit un état** :
  - « actuelle » : elle définit l'objet aujourd'hui ;
  - « remplacée » : l'objet a été redéfini plus tard ;
  - « supprimée » : l'objet n'existe plus ;
  - « hors migrations » : SQL hors d'un dossier de migrations, par exemple un script.

  Seul le corps de la définition **actuelle** compte pour savoir quelle fonction SQL appelle quoi. Les anciennes
  définitions sont comptées dans l'impact (« historique ») mais jamais traversées.

### Modèle de l'API (`apiModel.ts`)

- **Chemin complet** = préfixes des montages qui mènent au plugin de la route + préfixe du routeur + chemin de la
  route.
  - Fastify : `app.register(plugin, { prefix: '/v1' })`, y compris les montages imbriqués.
  - Express : `app.use('/api', router)`, y compris un routeur monté dans un autre routeur.
  - FastAPI : `APIRouter(prefix=…)`, `app.include_router(router, prefix=…)`, y compris en chaîne.
- Montages en cycle ou en cascade : 10 préfixes au plus par plugin, cycles coupés, budget global de 200 000 pas.
- Les cibles des montages sont résolues comme les appels (imports, ré-exports). Un plugin monté à deux endroits
  donne deux endpoints. Un plugin jamais monté garde son chemin tel qu'écrit, et il est compté.
- **Authentification déclarée** :
  - TypeScript : options de la route (`g.auth(…)`, `preHandler: [authenticate]`) ;
  - FastAPI : dépendances de la route et du routeur (`Depends(require_internal_key)`). Une dépendance de données
    (`Depends(get_session)`, `get_db`, `pool`…) n'est **pas** une authentification ;
  - sinon « non reconnue » : rien n'est déclaré sûr par défaut.

### Liens du code vers les bases (extracteurs du LOT 3, étendus)

- **Appels de fonctions SQL** :
  - `x.rpc('f')` : lien certain ;
  - les autres formes deviennent des **candidats**, gardés seulement si une fonction SQL de ce nom existe :
    - méthodes `rpc…` (`rpcService('f')`) ;
    - appels en deux temps (`base1Caller(core, req)('f')`) ;
    - constantes (`const as = base1Caller(…); as('f')`) ;
    - fonctions qui font suivre leur paramètre à un appel `rpc…` (`const svc = (fn, a) => core.base1.rpcService(fn,
      a)`). Une fonction dont l'appel `rpc…` nomme déjà sa fonction SQL (`(id) => x.rpc('notify', id)`) n'en est
      pas une : ses arguments ne sont pas des noms de fonctions.
- **Tables** : `.from('t')` suivi de `select`, `insert`, `update`, `upsert` ou `delete`.
- **SQL écrit dans les chaînes**, y compris en Python : `select public.f(…)` est reconnu comme un appel de
  fonction SQL. Une chaîne n'est lue comme SQL que si sa forme est celle d'une requête (`DELETE FROM t WHERE…`) ;
  une phrase (« Delete from favorites », « With love from friends ») est écartée. L'examen est borné (600
  caractères, 50 commentaires de tête) : son temps ne dépend pas d'un texte hostile.
- **Schéma respecté** : `auth.users` n'est jamais relié à `public.users`. Un nom sans schéma vise `public`.
- **Choix de la base** quand deux bases définissent la même fonction, dans cet ordre :
  1. la base du fichier appelant ;
  2. un indice tiré du receveur (`core.base1.rpc` → base1) ;
  3. la seule base la plus proche dans l'arborescence ;
  4. sinon, le lien reste « par nom ».
- **Résolution du code plus fine** (générale, testée) :
  - fonctions locales nommées (fermetures dans un plugin), reliées par **portée lexicale** : un nom désigne la
    déclaration la plus proche (bloc, paramètre, `let`, déstructuration, `catch`, boucle). Une fonction déclarée
    dans un bloc n'est pas visible à côté ; un paramètre de même nom la masque ; une fonction hissée peut être
    utilisée avant sa déclaration, y compris passée en valeur (`preHandler: requireOwner`) ;
  - méthodes des objets rendus par une fabrique (`createSvc().send`) ;
  - variables typées par leur construction (`const s = createSvc(…); s.send()`, `x = Repo(…)` en Python) ;
  - types Python tirés des annotations (`repo: Repo`, `Optional[Repo]`, `Repo | None`) et du type de retour
    annoté d'une méthode du même module.

  Deux types en conflit ne donnent rien : rien n'est deviné. En Python, une variable reliée par une boucle, un
  `with … as`, une compréhension, un déballage (`a, b = …`), `:=`, `+=`, un `except … as` ou un paramètre de
  fonction imbriquée perd son type.
- Les méthodes d'une classe `Protocol` ou marquées `@abstractmethod` sont des **déclarations**. Elles ne comptent
  pas comme implémentations concurrentes quand on juge si un nom est distinctif.

### Graphe et analyse d'impact (`graph.ts`)

- **Chargement.** Le graphe est chargé en mémoire depuis la base locale : symboles, références résolues,
  endpoints, objets des bases. Il reste en cache (3 projets) tant que l'index ne change pas.
- **Parcours arrière.** Il part de la cible et cherche qui en dépend, puis qui dépend de ceux-là. Il se fait en
  deux passes :
  1. les liens certains ;
  2. les liens « par nom », ajoutés **seulement depuis la cible** et seulement si son nom est distinctif. C'est un
     choix de précision : un nom courant (`get`, `send`) relierait tout à tout.
- **Catégories** :

  | Catégorie | Rôle dans le parcours |
  |---|---|
  | endpoints | arrêt à la route |
  | code, fonctions SQL, vues | traversés |
  | politiques, déclencheurs, index, tables liées par clé étrangère, tests | listés, pas traversés |
  | définitions anciennes ou hors migrations | comptées, jamais traversées |
- **Catégorie à part : les tables qui appellent la cible** (valeur par défaut, contrainte, colonne générée qui
  appelle une fonction SQL). Elles ne sont pas mêlées aux tables liées par clé étrangère.
- **Surcharges** : une fonction SQL choisie parmi les candidats est analysée avec toutes ses surcharges de la même
  base et du même schéma.
- **Bornes** : 100 000 nœuds visités et une profondeur de 40, dont le dépassement est signalé (`truncated`) ;
  500 éléments listés au plus par catégorie. Les **nombres complets** par catégorie sont rendus à part (`totals`) :
  une liste coupée l'est visiblement (« 500 sur 812 »).
- **Cible ambiguë.** Plusieurs définitions pour un même nom donnent `found: false` avec la liste des candidats
  (fichier, ligne, base). Rien n'est choisi à la place de l'utilisateur. Une fonction du code et une fonction SQL
  de même nom sont toutes deux candidates.
- **Base demandée sans la cible** : `found: false`, `note: "other_source"`, et les candidats des autres bases.
- **Dépôts désautorisés.** Seuls les dépôts encore autorisés sont visibles : un dépôt archivé disparaît des
  bases, services et endpoints. La version du graphe en cache dépend aussi de l'ensemble des dépôts autorisés.

### Écriture par écarts (`writer.ts`)

- Les tables `soulbah.db_*` (DB LOT 8) et `soulbah.api_*` sont écrites **dans la transaction de l'indexation** :
  même verrou, et le STOP est relu avant le COMMIT.
- Chaque ligne a une clé naturelle :
  - une ligne identique n'est pas réécrite ;
  - une ligne disparue est supprimée ;
  - une ligne nouvelle est insérée.

  Les dates « vues pour la dernière fois » ne bougent qu'avec un changement : une réindexation sans changement
  écrit **0 ligne**.
- Les bases relevées sont enregistrées avec `authorized = false`, `read_only = true`, `connection_ref` et
  `host_label` vides, et l'environnement LOCAL. Une contrainte de la base l'impose
  (`db_sources_repository_never_connects`) : aucune connexion n'est possible depuis ces lignes, même par erreur.
- **Graphe non réécrit** quand le listage d'un dépôt est incomplet (dossier illisible, plafond) ou qu'une migration
  SQL est illisible : le rejeu ne verrait qu'une partie des migrations et effacerait des tables qui existent
  toujours. L'ancien graphe reste servi et l'indexation le dit (`intelligence.skipped`).
- Les colonnes d'index (qui peuvent être des expressions, `lower(email)`) sont écrites littéraux masqués.
- Les bases d'un dépôt qui n'est plus autorisé (archivé) sont retirées à la réindexation suivante. Seules celles
  du même projet sont touchées. Un nom de base déjà pris reçoit un suffixe stable (« X (migrations 2) »).
- L'audit (`project.code_graph_built`) ne contient **que des compteurs** : ni SQL, ni nom de base, ni chemin, ni
  contenu de fichier.

### Migration `20261003000400_cc04_code_graph_links`

- Elle est additive et idempotente, avec rollback et test de migration :
  - `db_sources.repository_id` et `migrations_path` : la base décrite par un dossier de migrations d'un dépôt ;
  - `definition_symbol_id` sur `db_tables`, `db_functions`, `db_policies` et `db_triggers` : l'instruction de
    migration (symbole de l'index) qui définit l'état actuel de l'objet ;
  - `code_references.target_kind` (`sql_function`, `sql_table` ou vide) : une référence vise une fonction SQL ou
    une table. Les liens « par nom » s'en servent : un appel du code n'est jamais pris pour un appel SQL ;
  - la contrainte `db_sources_repository_never_connects` (voir « Écriture par écarts »).
- **Appliquée seulement à la base de dev locale et à la base de test.** Elle n'est **pas** appliquée à Supabase :
  cela demande votre accord, comme cc01.

### Routes (`backend/node-api/src/routes/graph.ts`)

| Route | Rôle |
|---|---|
| `GET /api/admin/projects/:slug/graph` | bases (fonctions et politiques « à risque » et « à revoir » comptées à part), services, risques listés (100 au plus, `listed_max`), compteurs |
| `GET /api/admin/projects/:slug/graph/endpoints?q=` | endpoints à chemin complet, filtre serveur |
| `GET /api/admin/projects/:slug/graph/impact?name=&kind=&source=&file=&line=&symbol=` | analyse d'impact (60 par minute) : listes, `totals`, ou `found: false` avec candidats et `note` |

- Toutes les routes exigent une session Admin. La clé agent est refusée (garde `/api/admin/*`).
- Les paramètres sont validés : chaînes imprimables de 200 caractères au plus, ligne entière, identifiant UUID,
  paramètre inconnu refusé.
- Les routes ne font que **consulter** la base locale. Elles ne lisent aucun fichier, ne lancent aucun programme
  et n'ouvrent aucune connexion hors de la machine (mesuré par la preuve).

### Control Center : onglet « Graphe » (`frontend/src/components/controlCenter/GraphPanel.tsx`)

- Il a les mêmes états que l'onglet « Code » : chargement, vide (« indexez d'abord le code »), erreur avec
  « Réessayer », et session perdue (retour à la connexion).
- Une réponse est toujours affichée avec la question qui l'a produite. Une question remplacée est annulée.
- « Actualiser » repose la vue d'ensemble, la liste des endpoints (filtre gardé) et la dernière analyse, sans rien
  effacer pendant le chargement. Une vue d'ensemble illisible laisse l'analyse et les endpoints utilisables.
- Fichier et Ligne ne valent que pour une fonction : cachés (analyse d'une table), ils ne bloquent rien et ne sont
  pas envoyés.
- Les nombres coupés sont dits (« 100 sur 812 »). Les deux formulaires de recherche sont nommés, chaque erreur de
  saisie est reliée à son champ, et le nombre d'endpoints est annoncé aux lecteurs d'écran.


## Protocole d'évaluation (figé AVANT la première exécution contre les étiquettes)

Ce protocole a été écrit et enregistré avant que le moteur ne soit lancé sur les 10 cas étiquetés. Il ne change pas
après coup.

### Étiquettes

- 10 cas sur 224Connect (`Desktop\224`, lecture seule) : 5 fonctions et 5 tables.
  - Fonctions : 2 TypeScript, 1 Python et 2 SQL de base1.
  - Tables : 3 de base1 et 2 de base2.
- Étiquetés à la main par un agent indépendant qui ne pouvait que lire (Read, Grep, Glob), sans accès au moteur.
- Fichier privé `backend/node-api/test/e2e/private/cc04-impact-labels.json`, hors git (`.gitignore`). Il décrit
  l'intérieur du projet analysé (routes, tables), il n'est donc pas publié.
- Empreinte SHA-256 du fichier figé (2026-12-25T04:38:54Z) :
  `6e11e32dd944a24e1c41a85cf26f9300e8b8aefe8c56260763458e9264bc74b6`. La preuve recalcule cette empreinte et échoue
  si le fichier a changé.

### Interrogation du moteur

Chaque cas est posé à la route d'impact, comme le ferait l'interface :

| Cible | Requête |
|---|---|
| Fonction du code | `kind=function`, nom, fichier et ligne de l'étiquette |
| Fonction SQL | `kind=function`, nom et base de l'étiquette (`base1`, `base2`) |
| Table | `kind=table`, nom et base de l'étiquette |

### Mesure principale : les endpoints touchés

- On compare l'ensemble des endpoints du moteur à celui de l'étiquette (`MÉTHODE /chemin complet`).
- Normalisation des deux côtés :
  - méthode en majuscules ;
  - paramètres `:x` et `{x}` remplacés par `:p` ;
  - barre finale retirée (sauf la racine).
- Tous les endpoints rendus comptent, y compris les liens « par nom » marqués incertains. Le chiffre limité aux
  liens certains est publié à côté.
- Par cas : vrais positifs, faux positifs, faux négatifs. Sur les 10 cas : précision et rappel micro-moyennés.

### Seuils de réussite (figés)

1. Rappel micro des endpoints ≥ 0,85.
2. Précision micro des endpoints ≥ 0,85.
3. Chaque cas a un F1 des endpoints ≥ 0,5 : aucun cas n'est un échec complet.

### Mesures secondaires (publiées, sans seuil)

- Fonctions : appelants directs, par couple (fichier, nom du symbole).
- Tables : fonctions SQL, vues, code direct (par fichier), politiques, déclencheurs, tables liées par clé étrangère.

### Arbitrage

- Chaque désaccord sur un endpoint est examiné en relisant le code.
- Si l'étiquette est fausse (chemin oublié, préfixe mal lu…), le désaccord est arbitré avec une preuve
  `fichier:ligne` vérifiable.
- Les arbitrages décrivent eux aussi l'intérieur de 224Connect. Ils sont donc gardés à côté des étiquettes, dans
  `test/e2e/private/cc04-adjudications.json`. Ce document en publie le nombre, le motif de chacun (sans chemin) et
  l'empreinte.
- Si le moteur se trompe, l'erreur reste comptée.
- Les mesures sont publiées deux fois :
  - BRUTES, contre les étiquettes figées ;
  - ARBITRÉES.
- Les seuils s'appliquent aux mesures arbitrées. Les mesures brutes sont toujours affichées à côté, avec la liste
  complète des arbitrages.

## Preuve de sortie

### Exécutions contre les 10 cas (`npm run proof:cc04`)

La preuve tourne sur la vraie pile locale (base de dev, jamais Supabase) et sur le vrai projet `Desktop\224`, en
lecture seule. Chaque exécution réindexe tout le projet, puis pose les 10 cas à la route d'impact.

**Toutes les exécutions sont publiées, y compris celles qui ont échoué.**

| Exécution | Moteur | Résultat |
|---|---|---|
| 1 | tel qu'au gel du protocole | **arrêtée au cas F5** par une erreur du script de preuve (mesure secondaire) ; F1 5/5, F2 5/5, **F3 0/2**, **F4 3/8** |
| 2 | + déclarations Protocol, fonctions locales, fabriques, variables typées | **ÉCHEC** : rappel 0,848 < 0,85 ; précision 1,000 |
| 3 | + RPC en deux temps et par constante, `select f(…)` dans les chaînes | réussite : rappel 0,935, précision 1,000 |
| 4 | + fonctions qui font suivre leur paramètre à `rpc…` | réussite : rappel 0,957, précision 1,000 |
| 5 | + corrections des 3 relectures ; **moteur figé** ensuite | réussite : rappel 0,957, précision 1,000 |

Détail par cas (endpoints trouvés / attendus, aucun endpoint en trop dans aucune exécution) :

| Cas | Exéc. 1 | Exéc. 2 | Exéc. 3 | Exéc. 4 | Exéc. 5 |
|---|---|---|---|---|---|
| F1 fonction TypeScript | 5/5 | 5/5 | 5/5 | 5/5 | 5/5 |
| F2 fonction TypeScript | 5/5 | 5/5 | 5/5 | 5/5 | 5/5 |
| F3 méthode Python | 0/2 | 2/2 | 2/2 | 2/2 | 2/2 |
| F4 fonction SQL | 3/8 | 8/8 | 8/8 | 8/8 | 8/8 |
| F5 fonction SQL | — | 7/10 | 9/10 | 9/10 | 9/10 |
| T1 table | — | 2/5 | 4/5 | 4/5 | 4/5 |
| T2 table | — | 3/4 | 3/4 | 4/4 | 4/4 |
| T3 table | — | 3/3 | 3/3 | 3/3 | 3/3 |
| T4 table | — | 1/1 | 1/1 | 1/1 | 1/1 |
| T5 table | — | 3/3 | 3/3 | 3/3 | 3/3 |

L'exécution 5 vérifie que les corrections des relectures, qui resserrent les liens « par nom » et la portée des
noms, ne coûtent aucun endpoint attendu : les chiffres sont identiques à ceux de l'exécution 4.

**Avertissement sur le biais.** Les 10 cas ont servi à analyser les erreurs entre les exécutions, puis le moteur a
été corrigé.

- Chaque correction est générale et testée sur un exemple écrit pour le test. Les exemples reprennent des
  **formes** de code de 224Connect (gardes de route, `core.base1.rpc`, dossiers `base1-…`), pas ses cibles.
- Correction de cette affirmation, faite avant le commit : une vérification automatique des fichiers à publier
  contre les étiquettes privées a trouvé, dans des tests et des commentaires, des noms repris de 224Connect, dont
  la cible d'un cas étiqueté et deux appelants directs nommés par les étiquettes. Ils ont tous été remplacés par
  des noms inventés (tests et commentaires seulement, sans changement du moteur). La vérification ne trouve plus
  aucun nom de cible ni chemin d'endpoint propre aux étiquettes ; seuls restent des noms génériques
  (`/v1/posts`, `candidates`).
- Chaque correction vise une forme de code qui existe ailleurs dans le projet, pas un cas particulier.
- Mais le chiffre des exécutions 4 et 5 est **optimiste** : il mesure le moteur sur les cas qui ont guidé ses
  corrections.

La mesure sans ce biais est celle du jeu indépendant ci-dessous.

### Corrections apportées entre les exécutions

| Manque observé | Forme de code en cause | Correction |
|---|---|---|
| F3 : 0/2 | méthode appelée sur un objet typé par une classe `Protocol` : les deux déclarations rendaient le nom ambigu | méthodes de `Protocol` et `@abstractmethod` = déclarations, exclues du jugement « distinctif » |
| F4 : 3/8 | contrôle d'accès dans une fermeture du plugin ; service rendu par une fabrique ; RPC en deux temps | fonctions locales nommées, méthodes de fabrique, variables typées par construction, RPC `f(a)('fn')` |
| F5, T1 | `const as = base1Caller(…); as('fn')` ; requête Python `"select public.f(…)"` sans FROM | RPC par constante ; `SELECT f(` reconnu comme SQL |
| T2 | fonction locale `svc(fn, a)` qui fait suivre `fn` à `rpcService` | fonctions « relais » de RPC |
| (script) | étiquette d'appelant direct SQL sans fichier | clés tolérantes dans la mesure secondaire |

### Résultat final contre les 10 cas (exécution 5, moteur figé, 2026-12-25)

- **41 vérifications, 0 échec.**
- Endpoints : **rappel 0,957** (44/46), **précision 1,000**. Avec les seuls liens certains : rappel 0,913,
  précision 1,000.
- **0 arbitrage** : aucun désaccord n'a été tranché en faveur du moteur. Les 2 endpoints manquants restent comptés.
- Aucun cas sous F1 0,5. Le plus faible est T1 (F1 0,89).

Mesures de la même exécution. La machine était chargée (processeur à 100 % par d'autres programmes) ; les
exécutions 1 à 3 donnaient 18 à 24 s. 224Connect est en cours de modification : ses chiffres bougent un peu d'une
exécution à l'autre.

| Mesure | Valeur |
|---|---|
| Indexation complète (code + graphe) | 48,9 s, dont rejeu des migrations 0,4 s et écriture du graphe 1,8 s |
| Réindexation sans changement | 20,3 s, **0 ligne réécrite** (code et graphe) |
| Endpoints à chemin complet | 1 328 (114/116 montages résolus, 45 routes hors montage) |
| Usages de tables / dépendances d'endpoints | 8 282 / 55 835 |
| Analyse d'impact | 85 ms en moyenne, 736 ms au plus (le premier appel charge le graphe) |
| base1-coeur | 323 migrations, 366 tables, 3 222 fonctions (984 exposées par l'API, 0 à risque, 124 à revoir), 67 politiques (0 à risque), 604 déclencheurs, 705 index, 994 clés étrangères ; 102 blocs DO non modélisés |
| base2-activite | 51 migrations, 56 tables, 220 fonctions, 28 déclencheurs, 80 index, 15 clés étrangères ; 5 blocs DO non modélisés |

Vérifications indépendantes de la même exécution :

- 422/422 tables du modèle ont leur `CREATE` (ou `RENAME`) dans les migrations de leur base, relues par la preuve.
- 1 320/1 328 endpoints pointent une ligne qui contient leur route écrite, et leur chemin complet finit par ce
  chemin. Le seuil de la preuve est 99 %. Les 8 autres sont listés dans un fichier privé de la preuve
  (`endpoints-unmatched.json`, dossier temporaire) pour relecture.
- Aucun chemin exclu ouvert, lu, listé ni interrogé (8 324 accès tracés). 2 581 lectures = 2 581 fichiers déclarés
  lus : le graphe ne relit rien.
- Aucun programme lancé sauf l'interpréteur Python isolé (`-I -S -B`, 4 lancements). Aucune connexion hors de la
  machine pendant toute la vie du processus.
- Pendant l'analyse d'impact : aucun fichier touché, aucun programme, aucune connexion.
- Clé agent refusée sur les routes du graphe (403). Audit : 2 constructions du graphe, compteurs seulement, sans SQL.
  Chaîne d'audit intègre.

### Ce qui manque encore (2 endpoints sur 46)

- **Un endpoint interne du service Python** (F5 et T1). La chaîne passe par `self.content.m()`, une méthode
  appelée sur un attribut typé par un `Protocol`, **à deux sauts** de la cible. Le moteur ne prend des
  liens « par nom » que depuis la cible elle-même. C'est un choix de précision, gardé. Le jeu indépendant
  rencontre la même limite (cas H2, ci-dessous).
- **Registre de tâches dynamique** (un endpoint qui lance une tâche désignée par son nom dans l'URL) : la tâche est
  choisie à l'exécution. Il n'est pas suivi, et les étiquettes ne le comptent pas non plus.
- **Routes à chemin calculé** (déclarées dans une boucle, chemin en gabarit `` `/x/${action}` ``) : non relevées.
  Le jeu indépendant en contient deux (cas H5).

### Jeu indépendant (« held-out »), figé avant toute exécution

Pour mesurer le moteur sans le biais d'ajustement décrit plus haut, un second jeu a été commandé **après**
l'exécution 4. Il a été fait par un autre agent indépendant, avec les mêmes contraintes que le premier : lecture
seule, aucun accès au moteur ni à Soulbah, aucun fichier de secrets.

- **6 cas tirés par une procédure fixée à l'avance**, sans choix à la main : position dans la liste triée des
  modules, des fichiers Python ou des migrations (6e module, 40 %, 60 %, 25 %, 75 %, 40 %), puis le premier élément
  qui convient.
  - 3 fonctions : TypeScript, méthode Python, fonction SQL de base2.
  - 3 tables : 2 de base1, 1 de base2.
  - Les cibles du premier jeu étaient exclues.
- **60 endpoints attendus** au total.
- Fichier privé `test/e2e/private/cc04-heldout-labels.json`, hors git. Empreinte SHA-256 figée le
  2026-12-25T06:13:36Z : `295cbc63dec25cab14d4da2e5cef7190bfec3395c747a642ee97ca0c67cfce01`.
- **Ordre des opérations, dit tel quel :**
  1. les 3 relectures adversariales ont rendu leurs constats ;
  2. les étiquettes sont arrivées et ont été figées ;
  3. les corrections des relectures ont été appliquées. Ce sont **uniquement** les constats écrits avant
     l'arrivée des étiquettes. Aucune correction ne vise un cas du jeu.
  4. le jeu est posé **une seule fois** (`CC04_LABELS=heldout npm run proof:cc04`), avec le protocole et les seuils
     inchangés. Aucune modification du moteur n'est faite après.

### Résultat du jeu indépendant (exécution unique, 2026-12-25) : **ÉCHEC sur le seuil 3**

Le jeu a été posé une fois, moteur figé, empreinte vérifiée (`295cbc63…ce01`), aucun arbitrage.

| Seuil | Résultat |
|---|---|
| 1. Rappel micro ≥ 0,85 | **0,950** (57/60) : atteint |
| 2. Précision micro ≥ 0,85 | **1,000** (aucun endpoint en trop) : atteint |
| 3. Chaque cas a un F1 ≥ 0,5 | **non atteint** : le cas H2 a un F1 de 0 |

Avec les seuls liens certains : rappel 0,950, précision 1,000. 37 vérifications, **2 en échec** (le cas H2 et le
seuil 3).

| Cas | Endpoints trouvés / attendus |
|---|---|
| H1 fonction TypeScript | 25/25 |
| H2 méthode Python | **0/1** (son appelant direct est bien trouvé : 1/1) |
| H3 fonction SQL (base2) | 5/5 |
| H4 table (base1) | 1/1 |
| H5 table (base1) | 19/21 |
| H6 table (base2) | 7/7 |

**Pourquoi H2 échoue.** C'est la limite déjà décrite plus haut (« Ce qui manque encore »), rencontrée cette fois
sur un cas que le moteur n'avait jamais vu :

- la cible est appelée par une autre méthode de la même classe (lien certain, trouvé) ;
- cette méthode est appelée par un service via un attribut typé par un `Protocol` (`self.content.m()`) : un lien
  « par nom » ;
- ce lien est **à un pas de la cible**, pas sur la cible elle-même. Le moteur ne prend des liens « par nom » que
  depuis la cible. La chaîne s'arrête là, et l'unique endpoint attendu manque.

**Les 2 endpoints manquants de H5** viennent d'une autre limite : deux routes sont déclarées dans une boucle, avec
un chemin construit par un gabarit (`` `/…/${action}` ``). Le moteur ne relève que les routes dont le chemin est
écrit en toutes lettres ; ces deux routes n'existent donc pas dans son modèle.

**Ce qui est fait de cet échec.** Rien n'a été modifié dans le moteur après cette exécution, comme le protocole
l'impose : le résultat publié est celui-ci.

- La preuve de sortie du lot, telle que le plan la définit (« vérifié sur 10 cas étiquetés »), est atteinte par le
  premier jeu (exécution 5).
- Le jeu indépendant montre une **précision qui tient** (1,000 sur 60 endpoints jamais vus) et un **rappel qui
  tient globalement** (0,950). Il montre aussi qu'une méthode atteinte seulement par un `Protocol` à plus d'un pas
  de la cible peut perdre tous ses endpoints.
- Piste pour un lot suivant : suivre les liens « par nom » au-delà de la cible quand l'appel porte sur un attribut
  dont le type déclaré est un `Protocol` ou une classe abstraite, et quand la méthode n'a qu'une implémentation
  concrète. Cette piste devra être mesurée sur un **nouveau** jeu indépendant : celui-ci a servi.

## Relectures adversariales (3, rendues avant le jeu indépendant)

Trois relectures indépendantes ont lu le code du lot : **sécurité**, **exactitude du moteur**, **interface, API et
tests**. Leurs constats ont été rendus avant l'arrivée des étiquettes du jeu indépendant. Toutes les corrections
ci-dessous en viennent, chacune avec son test sur un exemple inventé.

### Sécurité (10 constats, 10 corrigés)

| # | Constat | Correction |
|---|---|---|
| S1 | Détection du SQL écrit : retour arrière exponentiel sur une suite de commentaires (`/**/…`) | commentaires de tête parcourus en une passe, examen borné ; test de temps |
| S2 | Montages d'API en cascade : explosion combinatoire des préfixes | mémorisation à toute profondeur, 10 préfixes par plugin, cycles coupés, budget global ; test de temps |
| S3 | Rejeu quadratique (`DROP INDEX` sans schéma, renommages, suppressions) | index nom → clé ; budget de travail par base |
| S4 | `ALTER DEFAULT PRIVILEGES` : expression au coût cubique | au-delà de 600 caractères, instruction comptée non modélisée |
| S5 | Une table nommée `"."` donnait un nom vide, refusé par la base : indexation impossible | noms inutilisables écartés et comptés |
| S6 | Une base relevée pouvait recevoir une chaîne de connexion | champs de connexion vidés à l'écriture ; contrainte `db_sources_repository_never_connects` ; rollback qui retire d'abord les lignes dérivées |
| S7 | Colonnes d'index (expressions) écrites sans masquage | littéraux masqués |
| S8 | L'audit contenait les noms des bases | compteurs seulement |
| S9 | Boucles coûteuses dans le graphe (classe d'une méthode, politiques, déclencheurs) | tables d'accès directes, listes plafonnées |
| S10 | Le cache du graphe survivait au retrait d'un dépôt | version = index + empreinte des dépôts autorisés |

### Exactitude (11 constats, 11 corrigés, une limite gardée)

| # | Constat | Correction |
|---|---|---|
| C1 | Routeurs imbriqués (Express `router.use`, FastAPI `include_router` en chaîne) : préfixes perdus | receveur du montage enregistré, remontée des conteneurs |
| C2 | `Depends(get_session)` comptée comme authentification | dépendances de données exclues |
| C3 | `auth.users` relié à `public.users` | schéma respecté |
| C4 | Fonctions locales et instances liées par symbole englobant, pas par bloc | portée lexicale : blocs, paramètres, `let`, déstructuration, `catch`, boucles |
| C5 | Listage incomplet : le graphe des bases était réécrit à partir d'une partie des migrations | graphe non réécrit, et c'est dit |
| C6 | Liens « par nom » trop larges | méthodes de classe seulement ; fonction SQL : appels SQL seulement ; table : lectures et écritures SQL (`target_kind`) |
| C7 | Texte d'interface pris pour du SQL (« Delete from favorites ») | forme de requête exigée, phrases écartées |
| C8 | Faux relais RPC quand l'appel `rpc…` nomme déjà sa fonction | relais seulement sans nom littéral |
| C9 | Python : type gardé après une boucle, un `with`, un déballage | type oublié |
| C10 | Fonction locale hissée passée en valeur avant sa déclaration : lien perdu | reliée après le parcours |
| C11 | `SET SCHEMA` ignoré pour les index ; clé étrangère sans nom ; préfixe sans « / » | suivis. **Limite gardée** : la définition d'une surcharge supprimée (`DROP FUNCTION f(int)` quand `f(text)` reste) est étiquetée « remplacée » au lieu de « supprimée ». Les deux sont de l'historique, jamais traversées : l'impact n'en dépend pas. |

### Interface, API et tests (12 constats, 12 corrigés)

| # | Constat | Correction |
|---|---|---|
| F1 | « Actualiser » effaçait l'analyse en cours | vue d'ensemble, endpoints et dernière analyse reposés sans rien effacer |
| F2 | Fichier et Ligne, cachés pour une table, bloquaient l'analyse | validés pour une fonction seulement |
| F3 | Listes coupées sans le dire | nombres complets par catégorie (« 500 sur 812 ») |
| F4 | Une fonction SQL choisie perdait ses surcharges | toutes les surcharges de la même base et du même schéma |
| F5 | Tables d'un endpoint comptées deux fois | comptées une fois |
| F6 | Candidat sans symbole (table) impossible à choisir | reposé par nom exact et base ; libellé avec fichier, ligne et base |
| F7 | Base demandée sans la cible : réponse muette | « pas dans cette base » et candidats des autres bases ; une fonction SQL ne masque plus une fonction du code de même nom |
| F8 | Tables dont un défaut ou une contrainte appelle la cible mêlées aux clés étrangères | catégorie à part |
| F9 | Vue d'ensemble : fonctions « à revoir » absentes, politiques « à risque » et « à revoir » confondues | listées et comptées à part ; coupe à 100 signalée |
| F10 | Résumé sans le code ni les tables liées | ajoutés |
| F11 | Accessibilité : formulaires sans nom, erreurs non reliées, nombre d'endpoints non annoncé | corrigés |
| F12 | Tests manquants | ajoutés : actualisation, projet changé, « Réessayer », candidats sans symbole, champ caché, avertissements `act()` supprimés ; tests d'intégration en ensembles exacts |

### Trouvé par la suite d'intégration

- Des migrations sans aucune table (fonctions seules, cas d'un test du LOT 3) faisaient échouer l'écriture du
  graphe (erreur 500 : requête sans paramètre à qui on en passait un). Corrigé : requête toujours paramétrée.
- Un test du LOT 3 comparait exactement les métadonnées d'une route, que le LOT 4 enrichit (authentification,
  receveur). Il compare désormais les champs qu'il vise.

## Suites de tests (2026-12-25, après toutes les corrections)

| Suite | Résultat |
|---|---|
| node-api : `tsc --noEmit` | aucune erreur |
| node-api : `npm test` (unitaires) | 37 fichiers, **582 tests réussis** (89 sautés : les tests d'intégration, qui demandent une base) |
| Base de test recréée (`dev_db.sh testdb`) | 51 migrations appliquées, 47 rejouées sans erreur, schéma identique après rejeu, assertions et 20 tests de migration (dont cc04) réussis |
| node-api : intégration (`dev_db.sh test`, base `soulbah_test`) | **14 fichiers, 89/89 réussis** |
| frontend : `tsc`, `eslint .` | aucune erreur |
| frontend : `vitest run` | 23 fichiers, **261/261 réussis** |

Nouveaux tests du lot :
- `test/codeGraph.test.ts` : 32 tests, dont 12 pour les corrections des relectures (temps borné, prose écartée,
  portée lexicale, relais RPC, types Python, schéma `auth`, routeurs imbriqués, montages en cascade, rejeu, liens
  par nom, base sans la cible) ;
- `test/integration/graph.pg.test.ts` : comparaisons en ensembles exacts (usages par symbole, endpoints, totaux,
  tables par endpoint, audit sans nom de base) ;
- `GraphPanel.test.tsx` : 16 tests, sans avertissement `act()`.

**Exécutions intermédiaires, dites telles quelles :**

- Première passe d'intégration après les corrections : 85/89.
  - 3 échecs dans `graph.pg.test.ts` : le test n'attendait pas le champ `note: null`, désormais toujours rendu, et
    comptait une ligne d'usage par table au lieu d'une par symbole. Les deux attentes ont été corrigées dans le
    test ; le moteur n'a pas changé.
  - 1 échec dans `v2Scheduler.pg.test.ts` (connexion à la base hors délai), processeur à 100 % par d'autres
    programmes. Deuxième passe : préparation de ce fichier hors délai (10 s). Seul, avec un délai allongé :
    9/9. Passe finale, machine moins chargée : 89/89 sans rien changer. Ce fichier n'est pas touché par le lot.
- Sur la base de **dev** (déjà utilisée), le test de migration db01 attend la version 2 de `system_state` et
  trouve 108 : c'est l'état d'une base vivante, pas une régression. Les tests de migration se jugent sur la base
  de test recréée, où ils réussissent tous.

**Migration cc04** : appliquée à la base de dev locale (rejouée, idempotente) et à la base de test recréée.
**Pas appliquée à Supabase** : cela demande votre accord, avec cc01.
