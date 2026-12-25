# CC LOT 3 — Code Indexer (index du code)

Troisième lot du plan unifié (voir `docs/AUTONOMY_LOT0_PROJECT_INTELLIGENCE_READINESS.md`). Soulbah sait
maintenant répondre, **hors ligne**, à la question « **où est défini X, et qui l'appelle ?** » sur le code d'un
projet enregistré. X peut être une fonction, une classe, une méthode, une fonction ou une table SQL, ou une
route.

L'index couvre trois langages :

- **TypeScript / JavaScript** : analysé par le compilateur TypeScript ;
- **Python** : analysé par le module `ast` de Python, dans un interpréteur isolé ;
- **SQL des migrations** : analysé par un lecteur lexical.

Pour chaque fichier, l'index garde :

- son empreinte (SHA-256) ;
- ses symboles ;
- ses références (appels, instanciations, héritages, décorateurs) ;
- les imports résolus vers les fichiers du dépôt ;
- un index lexical des identifiants, par symbole.

Tout se fait **en lecture seule**, par le lecteur du LOT 2. Aucun fichier de secrets n'est jamais ouvert, et
aucun contenu de fichier n'est stocké.

## Ce qui change pour vous

1. **Un onglet « Code » apparaît dans le Control Center** (Admin et plus). Il montre, pour chaque dépôt :
   - l'état de l'index ;
   - les fichiers indexés par langage ;
   - les symboles par type ;
   - la part des références résolues ;
   - les fichiers non indexés, avec la raison.
2. **Le bouton « Indexer le code (lecture seule) »** lit et analyse tout le code du projet. Sur 224Connect, cela
   prend **15 à 20 s** sur ce PC.
   - Une réindexation ne **réécrit que ce qui a changé** : sans changement, rien n'est réécrit.
   - L'indexation est refusée pendant un STOP SOULBAH.
   - Si le STOP est pressé en cours de route, elle s'interrompt et **n'écrit rien**.
3. **La recherche « Où est défini X, qui l'appelle »** affiche :
   - **les définitions**, avec signature et fichier:ligne. Pour une fonction SQL redéfinie migration après
     migration, la **dernière définition** est signalée ;
   - **les appelants résolus** : l'import a été suivi jusqu'à la définition ;
   - **les appels par nom, à vérifier** : même nom, mais la cible n'a pas pu être prouvée ;
   - **les apparitions** de l'identifiant (index lexical).

   Les fichiers de test sont signalés. Un nom mal orthographié donne des suggestions.
4. **224Connect est indexé dans la base de dev**, et l'index y reste. Il compte 2 556 fichiers, 32 395
   symboles et 113 598 références, dont 66 % résolues.

## Ce qui a été construit

### Lecture (`backend/node-api/src/projects/codeIndex/indexer.ts`)

- **Une seule porte d'entrée.** Toute lecture passe par `ProjectReader` (LOT 2) :
  - les exclusions sont décidées sur le nom, avant toute ouverture ;
  - l'emplacement est revérifié ;
  - un fichier à liens physiques multiples n'est jamais lu.

  Une nouvelle méthode `readSource` rend le texte, l'empreinte SHA-256 et la taille, ou la **raison du refus**.
  Cette raison est conservée par fichier dans l'index : exclu, lien physique, trop gros, binaire, illisible.
- **Lectures en parallèle.** Huit fichiers sont lus à la fois, par tranches de 64. Le texte d'une tranche est
  oublié dès qu'il est extrait. La première erreur (un STOP, par exemple) arrête **toutes** les lectures en
  cours : plus rien ne lit une fois l'indexation interrompue.
- **Un fichier à la fois.** La main est rendue au serveur après chaque fichier analysé : un STOP ou une
  consultation passent entre deux analyses.
- **Listage incomplet, rien de supprimé.** Si un dossier est illisible (droits, antivirus) ou si le budget
  d'entrées est atteint, les fichiers déjà indexés qui n'ont pas été vus sont **gardés tels quels**, sans
  événement « supprimé ». Le rapport l'indique (`listing.complete`, `unreadable_dirs`, `preserved`).
- **Marque d'ordre d'octets (BOM) retirée** avant l'analyse : fréquente sous Windows, elle faisait échouer
  `ast.parse` sur des fichiers Python valides.
- **Python pendant le reste.** Les fichiers Python sont lus d'abord, puis confiés à l'interpréteur isolé en
  arrière-plan, pendant que TypeScript et SQL sont extraits.
- **STOP SOULBAH vérifié en continu** : avant chaque lecture, au plus une fois par seconde, et toutes les
  500 ms pendant l'analyse Python. Un STOP arrête aussitôt les interpréteurs.
- **Code minifié ou empaqueté écarté** (lignes moyennes de plus de 1 000 caractères). Les `*.min.js` sont déjà
  exclus comme bruit par le lecteur.
- **Le lecteur a été accéléré** (`exclusions.ts`, `reader.ts`) :
  - la comparaison des motifs d'exclusion est réécrite sans changer les règles ;
  - le tampon de lecture est dimensionné au fichier.

  Effet : lire les 1 686 fichiers de code de 224Connect prend 0,9 s au lieu de 5,2 s.

### Extraction

- **TypeScript / JavaScript** (`tsExtractor.ts`). Le compilateur TypeScript fait l'analyse syntaxique seule :
  il n'exécute rien et ne résout aucun type. Il relève :
  - les fonctions et les composants React ;
  - les classes et leurs méthodes (`Classe.méthode`) ;
  - les interfaces, types, énumérations, constantes et variables de module ;
  - les objets de service et leurs méthodes (`api.create`) ;
  - les exports par défaut et CommonJS ;
  - les routes `app.get('/x', …)`, que le gestionnaire soit écrit sur place ou nommé.

  Côté références, il relève :
  - les appels et les `new` ;
  - le JSX ;
  - `extends` et `implements` ;
  - les décorateurs ;
  - `supabase.rpc('fn')`, rattaché à la fonction SQL ;
  - les imports, ré-exports, `require` et `import()` dynamiques.

  Une imbrication extrême ne fait pas tomber l'indexation : le fichier est marqué « imbrication excessive ».
- **Python** (`pyExtractor.ts`). Le module `ast` de la bibliothèque standard tourne dans un interpréteur
  **isolé** :
  - `python -I -S -B` : ni variables `PYTHON*`, ni `site`, ni fichiers `.pyc` ;
  - dossier de travail privé et vide, créé par `mkdtemp` (jamais le dossier temporaire partagé) ;
  - environnement minimal ;
  - le code arrive sur l'entrée standard, jamais par un chemin ;
  - la sortie est en JSON ASCII, bornée, relue défensivement.

  Le script n'importe que `sys`, `json`, `re` et `ast` : aucun accès disque, réseau ou processus. Les
  fichiers partent par lots de 1 Mo au plus, avec deux interpréteurs à la fois. Le délai d'un lot dépend de sa
  taille (15 s + 30 ms par Ko, 90 s au plus). Un lot en échec est coupé en deux jusqu'à isoler le fichier
  fautif, qui est marqué « erreur de syntaxe », « délai dépassé » ou « analyse impossible ».

  Python **3.9** ou plus récent est requis (`ast.unparse`). L'interpréteur est cherché **sans bloquer le
  serveur** ; une absence est revérifiée après une minute. Sans Python, les `.py` sont marqués « Python
  absent ».
- **SQL** (`sqlExtractor.ts`). Un lecteur lexical **linéaire** gère :
  - les commentaires `--` et `/* */` imbriqués ;
  - les chaînes `''` et `E''` ;
  - les identifiants entre guillemets ;
  - les corps `$tag$ … $tag$`.

  Il conserve chaque fin de ligne : la ligne de chaque appel est exacte, même dans un corps de fonction. Des
  expressions **bornées** relèvent ensuite :
  - les tables et vues ;
  - les fonctions et procédures, avec leur signature **sans valeurs par défaut** ;
  - les déclencheurs, politiques, index, types, séquences et schémas.

  Les références relevées sont les écritures (`INSERT`, `UPDATE`, `ALTER`…), les appels de fonctions et
  l'exécution d'une fonction par un déclencheur. Un fichier de migration porte un symbole « migration ».
- **Rien du contenu n'est stocké.** L'index ne garde que :
  - des chemins et des empreintes ;
  - des noms et des positions ;
  - des signatures **sans valeurs par défaut**, où toute chaîne littérale de 16 caractères ou plus est masquée
    **avant** toute coupe (un type comme `k: "…"` ou `Literal["…"]` ne laisse rien passer, même coupé) ;
  - la **première ligne** de documentation, où tout mot qui ressemble à un jeton est masqué ;
  - des identifiants ;
  - pour un module externe importé, son nom **sans requête ni fragment d'URL**, mots-jetons masqués ;
  - pour un appel `cfg["clé"]()`, la clé seulement si c'est un nom de membre plausible (sinon `…`) ;
  - pour une route Python, le chemin nettoyé comme en TypeScript (`scrubRoutePath`).

  Un identifiant de 24 caractères ou plus mêlant lettres et chiffres (allure de jeton) n'entre jamais dans
  l'index lexical. Le masquage des secrets connus (`redactText`) s'applique en plus.

### Résolution (`resolve.ts`)

**Imports** — un import est rattaché au fichier qu'il désigne :

- chemins relatifs, y compris `./x.js` qui désigne `x.ts` dans les projets ESM ;
- fichiers `index` ;
- alias des `tsconfig` (`paths`, `baseUrl`, commentaires tolérés) ;
- paquets du dépôt (`name` des `package.json`) ;
- modules Python relatifs et absolus, y compris `from paquet import sous_module`. Un import absolu doit partir
  d'une racine de sources plausible : racine du dépôt, dossier qui n'est pas un paquet, ou dossier parent du
  fichier. Il n'est jamais rattaché à un homonyme au fond d'un autre paquet. Les modules de la bibliothèque
  standard (`logging`, `types`…) ne sont jamais rattachés à un fichier du dépôt.

**Appels** — un appel est rattaché à sa définition dans ces cas :

- nom défini dans le fichier ;
- liaison importée : nommée, renommée, par défaut ou espace de noms ;
- ré-exports, suivis sur 4 niveaux. Chaque couple (fichier, nom) n'est visité qu'une fois par recherche, et
  les imports sont bornés à 2 000 par fichier : un `export *` en boucle ou en éventail ne bloque plus le
  serveur ;
- `this.m()` / `self.m()` dans une classe ;
- méthodes d'objets de service.

**Fonctions SQL** — elles sont résolues par nom vers la **dernière** définition dans l'ordre des migrations
(chemin, puis dépôt, puis ligne). La consultation signale la « dernière définition » dans **le même ordre**.
Ce qui ne se résout pas reste une référence **par nom**, présentée comme « à vérifier ».

### Écriture par différence (`writer.ts`)

L'index est écrit en **une transaction**, sous un verrou consultatif propre au projet.

**STOP pendant l'écriture.** Le STOP est revérifié au début de la transaction, puis **sous verrou partagé en
toute dernière instruction avant le COMMIT**. Un STOP validé pendant l'écriture l'annule (ROLLBACK, rien
d'écrit). Un STOP pressé à cet instant n'attend que le COMMIT, jamais toute l'écriture : la règle « STOP < 1 s »
du LOT 1 tient. Avant cette correction, le verrou était pris au début et bloquait le STOP pendant toute
l'écriture, jusqu'à la limite de 30 s des requêtes.

Une écriture qui échoue (hors STOP et refus) marque le dépôt « échec » dans le Control Center.

1. **Identifiants stables.** L'index précédent est relu. Un fichier garde son identifiant (même dépôt, même
   chemin), et un symbole garde le sien (même fichier, même nom qualifié, même ligne).
2. **Comparaison.**
   - Les symboles sont comparés par une empreinte des colonnes hors clé, rangée dans `metadata.fp`.
   - Les références et dépendances sont comparées ligne à ligne.
3. **Écriture des seuls écarts.** Seuls les écarts sont supprimés, mis à jour ou insérés.

Le remplacement complet coûtait 20 à 30 s sur 224Connect, à cause des contrôles de clés étrangères ligne à
ligne : cinq par symbole supprimé, trois par référence insérée. L'écriture par différence coûte 1,5 à 5 s, et
0 ligne écrite quand rien n'a changé.

Le résultat est identique à un remplacement complet, sans jamais d'index partiel visible. Un fichier modifié
déplace ses symboles, et les appelants des autres fichiers sont re-résolus vers les nouveaux identifiants.

Le journal `code_change_events` est **en ajout seul** : fichiers créés, modifiés, supprimés et résumé de
chaque indexation. Il est relié au dépôt par une clé RESTRICT, donc **un dépôt indexé ne peut plus être
supprimé**. Il peut seulement être archivé, c'est-à-dire rendu non autorisé ; son historique reste intact.
Les recherches et l'état ne consultent que les dépôts autorisés.

Les preuves et tests rejouables archivent au lieu de supprimer (`test/helpers/retireRepositories.ts`). La
preuve du LOT 2 a été adaptée en ce sens.

Conséquence : rejouer `npm run proof:cc02` archive le dépôt `224connect-local` déjà indexé et en enregistre un
neuf, sans index. Relancez ensuite `npm run proof:cc03`, ou indexez depuis l'onglet « Code ».

**Les tests d'intégration ne touchent jamais la base de dev.** Ils créent, modifient et archivent des projets
réels (`224connect`, `soulbah`). Pendant ce lot, un test du LOT 2 lancé à la main avec `.dev_db/dev.env` a
visé la base de dev, car ce fichier pointait `TEST_DATABASE_URL` sur elle. Il y a archivé le vrai dépôt
`224connect-local` et effacé son index. L'état a été reconstruit en rejouant les preuves des LOT 2 et 3. Deux
garde-fous l'empêchent désormais :

- **dans la préparation de tous les tests** (`test/helpers/hermeticSettings.ts`) : si `TEST_DATABASE_URL`
  désigne la même base que `DATABASE_URL`, les tests d'intégration sont ignorés, avec un avertissement ;
- **dans `dev_db.sh seed`** : `dev.env` pointe désormais `TEST_DATABASE_URL` sur la base jetable `soulbah_test`.

Le fichier local `.dev_db/dev.env` de ce PC a été corrigé de la même façon.

### Routes (`backend/node-api/src/routes/code.ts`)

| Route | Accès | Rôle |
| --- | --- | --- |
| `GET /api/admin/projects/:slug/code` | admin | état de l'index par dépôt |
| `GET /api/admin/projects/:slug/code/lookup?name=X[&definition=<id>]` | admin, 120/min | où est défini X, qui l'appelle |
| `POST /api/admin/projects/:slug/code/index` | admin, 4/min | indexation en lecture seule ; 423 pendant un STOP ; 409 si déjà en cours |

Les paramètres inconnus sont refusés, et la clé agent est refusée, comme sur toutes les routes
`/api/admin/*`. Chaque indexation est **auditée** avec des compteurs seulement : fichiers lus, exclus,
symboles, références, écritures.

### Control Center : onglet « Code »

`frontend/src/components/controlCenter/CodePanel.tsx` et `frontend/src/lib/code.ts`.

**Sélection du projet.** Le projet est choisi par des boutons. Le premier projet qui a un dépôt est
sélectionné par défaut.

**État de chaque dépôt :**

- badge d'état ;
- totaux ;
- tableau par langage ;
- symboles par type ;
- fichiers non indexés et pourquoi, **échecs d'abord**, avec le total réel.

Nombres au format français (« 113 493 », « 15,4 s ») ; une part n'est jamais arrondie à tort à 100 %.

**Indexation.** Le bouton est désactivé pendant l'opération. Le résumé nomme le projet et indique la durée, les
fichiers en échec et ce qui a été réellement réécrit (fichiers, symboles, références, dépendances). Après un
succès comme après un échec, l'état affiché est relu. Une indexation lancée ailleurs (autre onglet, autre
administrateur) est suivie jusqu'à sa fin.

**Recherche :**

- résultats titrés par la question qui les a produits ; pendant une nouvelle recherche, les anciens résultats
  sont grisés et signalés ;
- définitions, avec un filtre des appelants **par définition** quand il y en a plusieurs ;
- appelants résolus et appelants par nom, chacun avec son propre plafond (100 par nom) et le reste annoncé ;
- apparitions ;
- suggestions cliquables ;
- message « index vide ».

Une recherche faite pendant l'indexation est rejouée à la fin. Changer de projet pendant une recherche ne
bloque plus la recherche. Accessibilité : chaque filtre porte le nom de sa définition, l'erreur de saisie est
reliée au champ, et le résultat d'une recherche est annoncé aux lecteurs d'écran.

Une session d'administration perdue ramène à la connexion.

## Preuve de sortie

> « Où est défini X, qui l'appelle » hors ligne sur 224Connect.

### Preuve réelle sur 224Connect (`npm run proof:cc03`)

La preuve lance node-api avec le préchargement `test/e2e/fsTrace.cjs`. Dans le processus, celui-ci trace :

- **chaque accès disque** sous le projet ;
- **chaque processus lancé**, avec ses arguments et son dossier ;
- **chaque connexion réseau sortante** (TCP, TLS, fetch, pg).

Ces deux dernières traces sont nouvelles dans ce lot.

Résultat du dernier passage (25 décembre 2026) : **40 contrôles sur 40 réussis**.

| Mesure | Valeur |
| --- | --- |
| Fichiers candidats / indexés / en échec / écartés | 2 722 / **2 556** / 2 / 164 |
| Par langage (indexés) | TypeScript 1 058, TSX 513, SQL 675, Python 192, JavaScript 118 |
| Symboles / références / résolues | 32 395 / 113 598 / 74 749 (66 %) |
| Dépendances entre fichiers / externes | 8 860 / 4 691 |
| Lectures tracées = fichiers déclarés lus | **2 570 = 2 570** |
| Chemins exclus touchés | **0** (14 éléments de secrets écartés sans ouverture) |
| Processus lancés | 4 interpréteurs Python isolés (`-I -S -B -c`, dossier privé hors du projet, aucun chemin du projet en argument) ; ni git ni outil du projet |
| Connexions hors de la machine | **0** (indexation, consultation, toute la vie du processus) |
| Indexation complète | **16,8 s** (lecture et extraction 13,0 s, résolution 1,8 s, écriture 1,9 s) |
| Réindexation sans changement | **12,4 s, 0 ligne réécrite** |
| Consultation « où est défini X, qui l'appelle » | **337 ms** en moyenne, 446 ms au plus (définitions, appelants, apparitions) |
| Exactitude des lignes, tout l'index | **100 %** (94 940 références relues ; 1 nom masqué, non vérifiable par nature) |
| Rappel contre grep (`parseInput`) | **109 / 109 fichiers (100 %)** |

Mesures prises machine au calme. Les durées dépendent de la charge, mais les 40 contrôles ont réussi à
chaque passage :

- **processeur à 100 %** (serveurs de développement de 224Connect et autres suites en cours) : 45,5 s pour
  l'indexation, 875 ms par consultation ;
- **pendant l'autovacuum de PostgreSQL**, juste après l'archivage d'un index complet : 35,7 s pour
  l'indexation, 506 ms par consultation.

Remesurée seule, au calme, la réindexation prend 19 à 23 s (écriture 1,4 à 1,7 s), et une consultation
180 à 340 ms.

Noms vérifiés par la preuve : `from_fields` (Python, 33 appelants), `raise_code` (SQL, 2 121 appelants) et
`parseInput` (TypeScript, 1 005 appelants).

Les noms sont choisis automatiquement dans l'index : le symbole le plus appelé depuis d'autres fichiers, par
langage. Pour chacun :

- la définition est **relue dans le fichier**, et la ligne indiquée la contient ;
- 15 appelants, répartis sur la liste, sont relus ligne à ligne ;
- le nombre d'appelants rendu par l'API est égal à celui de la base.

**Exactitude des lignes.** Sur **tout** l'index, chaque référence est relue : appel, instanciation, héritage,
implémentation, décorateur. La ligne indiquée contient le nom visé.

**Hors ligne.**

- Les interrupteurs Internet et IA externe sont **fermés** pendant toute la preuve.
- Pendant la consultation, la trace montre **aucun** fichier du projet touché, **aucun** processus lancé, et
  aucune connexion hors de la machine.

### Tests automatisés

| Suite | Contenu |
| --- | --- |
| `test/codeIndexer.test.ts` (30) | extraction TS/JS, SQL, Python ; signatures sans valeurs par défaut (un secret en valeur par défaut n'est jamais stocké) ; index lexical sans jeton ; entrées hostiles (imbrication de 20 000 niveaux, binaire, 500 000 caractères sans fin de chaîne, 50 000 instructions) ; lignes SQL exactes (commentaires, chaînes, corps multilignes) ; conversion défensive de la sortie Python ; script Python sans accès disque/réseau/processus ; résolution (alias tsconfig, paquet du dépôt, ré-exports, espace de noms, `this.m`, Python relatif/sous-module/absolu, dernière fonction SQL, rpc) ; abandon de l'interpréteur ; **corrections des relectures** : lectures arrêtées net au STOP, lignes comme un éditeur (U+2028, `E'…\<saut>'`), ré-exports hostiles bornés, alias `toString`, BOM Python, imports Python absolus sans homonyme ni bibliothèque standard, masquage (URL d'import, `cfg["…"]()`, route Python, littéral long coupé, annotation Python), `*` littéral dans les exclusions, délai des lots |
| `test/integration/codeIndex.pg.test.ts` (8, Postgres réel) | droits (admin, clé agent, compte sans rôle) et paramètres ; **aucun fichier exclu ouvert, listé ni interrogé** pendant l'indexation (open, readdir, readFile, lstat, stat espionnés), canari absent de la réponse et de toute la base ; recherches TS/Python/SQL/route/tests/suggestions, consultation sans ouverture de fichier ; réindexation par différence (0 écriture sans changement ; fichier modifié et supprimé suivis, appelants re-résolus, journal) ; STOP avant et **sous verrou** (rien d'écrit), 409 ; **STOP pressé pendant l'écriture : répond en moins d'une seconde, écriture annulée** ; **listage incomplet : rien supprimé, aucun événement « deleted »** ; échecs listés d'abord ; appels par nom listés à part ; journal en ajout seul, dépôt archivé jamais supprimé |
| `frontend/.../CodePanel.test.tsx` (19) | état, langages, non indexés (total, échecs d'abord) ; Python absent ; indexation (bouton désactivé, résumé, état relu après succès, refus et échec) ; indexation lancée ailleurs suivie ; recherche complète ; appels par nom tronqués annoncés ; plusieurs dépôts ; plusieurs définitions et filtre ; anciens résultats grisés et titrés ; changement de projet pendant une recherche ; recherche faite pendant l'indexation rejouée ; suggestions (focus) ; champ invalide relié ; formats français ; erreurs et session perdue |

Suites complètes, toutes vertes :

- **node-api** : 550 tests unitaires réussis (36 fichiers ; les 84 tests d'intégration sont ignorés sans base
  de test) ; `tsc` sans erreur ;
- **intégration**, sur la base jetable `soulbah_test` (`bash scripts/dev_db/dev_db.sh test`) : **84 / 84**
  (13 fichiers) ;
- **frontend** : 245 / 245 (22 fichiers) ; `tsc` et `eslint` sans erreur ;
- **preuves** : LOT 3 **40 / 40** ; LOT 2 rejouée **30 / 30**.

## Relectures adversariales

Trois relectures indépendantes ont été menées sur le code du lot, sans partir de nos conclusions, chacune
avec des reproductions. Chaque défaut confirmé a été corrigé. La plupart des corrections sont couvertes par un
test dédié ; celles qui touchent au processus (recherche asynchrone de l'interpréteur, dossier privé, main
rendue après chaque fichier) sont vérifiées par la preuve de bout en bout.

| Relecture | Constats confirmés | Correction |
| --- | --- | --- |
| Sécurité | Une boucle d'`export *` faisait exploser la résolution (coût en N⁵ : 50 lignes ≈ 50 s, serveur figé) | Un passage au plus par couple (fichier, nom) et par recherche, résultats gardés, imports bornés à 2 000 |
| Sécurité et backend | **Le STOP attendait toute l'écriture**, et pouvait échouer à 30 s | STOP revérifié au début, puis sous verrou en toute dernière instruction avant le COMMIT ; test « STOP < 1 s pendant l'écriture » |
| Sécurité | Des littéraux passaient le masquage : URL d'import, `cfg["…"]()`, routes Python, types coupés à 80 caractères, quotes mêlées | Masquage avant toute coupe (TypeScript et Python), modules externes nettoyés, clés gardées seulement si ce sont des noms, `scrubRoutePath` côté Python |
| Sécurité | `*` littéral dans un nom de fichier : motif d'exclusion trompé (défaut antérieur au lot) | `*` du motif traité en premier |
| Sécurité | Recherche de l'interpréteur synchrone (jusqu'à 45 s de serveur bloqué) | Recherche asynchrone, dossier de travail privé (`mkdtemp`) |
| Sécurité | Extraction sans rendre la main pendant de longues séries | Main rendue après chaque fichier |
| Backend | Lectures poursuivies après un STOP : jusqu'à 900 fichiers de plus | Arrêt commun ; plus rien ne lit une fois la main rendue |
| Backend | Listage incomplet (dossier illisible) traité comme des suppressions définitives | Fichiers non vus préservés, sans événement « deleted » ; rapport `listing` |
| Backend | BOM : fichiers Python valides marqués « erreur de syntaxe » | BOM retiré avant l'analyse |
| Backend | `import logging` rattaché à un `logging.py` d'un autre paquet | Racines de sources plausibles seulement ; bibliothèque standard ignorée |
| Backend | Lignes décalées : `E'…\<saut>'` en SQL, U+2028 en TypeScript | Lignes comptées comme un éditeur |
| Backend | Python 3.8 accepté sans `ast.unparse` ; jetons Python triés avant la coupe ; échec d'écriture laissé « à jour » ; « dernière définition » SQL calculée dans deux ordres ; doublons comptés ; alias `toString` | 3.9 exigé ; ordre de première apparition ; état « échec » ; un seul ordre ; dédoublonnage avant comptage ; alias sans prototype |
| Backend | Un fichier pathologique pouvait coûter ~12 min de délais | Délai d'un lot proportionnel à sa taille |
| Interface | Changer de projet pendant une recherche bloquait la recherche | Recherche libérée |
| Interface | Après l'indexation, les résultats revenaient à une ancienne recherche | La recherche en cours à la fin est rejouée |
| Interface | Anciens résultats sous un titre qui ne leur correspondait pas | Résultats titrés par leur question, grisés pendant une nouvelle recherche |
| Interface | Appels par nom comptés mais non listés (évincés par les résolus) | Liste à part côté serveur (100), reste annoncé |
| Interface | « En cours » figé ; état non relu après un échec ; échecs cachés derrière les fichiers écartés | Suivi de l'indexation lancée ailleurs, état relu dans tous les cas, échecs d'abord |
| Interface | Formats anglais, accessibilité (noms de boutons identiques, focus perdu, erreur non reliée, résultats non annoncés) | Formats français ; noms explicites, focus, `aria-describedby`, annonces |

Points examinés et **laissés en l'état**, avec la raison :

- La réponse de l'indexation liste les chemins lus, comme l'analyse du LOT 2. Aucun fichier exclu n'y
  figure, et la preuve s'en sert pour comparer la trace.
- La recherche de fautes de frappe est désormais limitée aux noms de 64 caractères au plus, et le débit
  borné à 120 requêtes par minute.
- Une même clé ne peut pas porter deux symboles. Les clés sont calculées sur le nom stocké, puis
  dédoublonnées.
- Un échange de lien symbolique entre le listage et la lecture : le lecteur refuse alors le fichier sans le
  lire (comportement du LOT 2).

## Limites connues

- **Résolution syntaxique, pas sémantique.** Sans résolution de types, `obj.m()` sur un objet de type inconnu
  reste un appel « par nom, à vérifier ». C'est le cas de 34 % des références de 224Connect : surtout des
  méthodes de bibliothèques (Fastify, React, Supabase, zod), de variables locales et de paramètres. Un
  graphe sémantique est prévu au LOT 4 (Code KG).
- **Indexation complète à la demande.** Chaque indexation relit et réanalyse tout le code. Seule l'écriture
  est différentielle. L'indexation incrémentale, déclenchée par un watcher, viendra au LOT 7.
- **Fichiers non indexés de 224Connect :**
  - les **164 fichiers de `backend1/shared-types`** à liens physiques multiples ne sont pas lus (voir le
    LOT 2). Pour les indexer, remplacez ces liens par de vraies copies ;
  - **2 fichiers Python** ont une erreur de syntaxe pour l'interpréteur de ce PC.
- **Recherche « par nom » non indexée.** Le suffixe `.nom` des références non résolues est cherché sans index
  dédié, en 0,2 à 0,5 s sur 113 000 références. Un index trigramme ou fonctionnel demanderait une
  migration ; il sera proposé avec le LOT 4.
- **224Solutions** : son code n'est toujours pas sur cette machine, donc rien n'est indexé pour ce projet.
- **Trous de résolution connus**, qui laissent l'appel « par nom » sans jamais le rattacher à tort :
  - membres d'un `namespace` TypeScript ;
  - surcharges de méthodes (rattachées à la signature sans corps) ;
  - `export default X` quand `X` est lui-même importé ;
  - `from .m import *` dans un `__init__.py` ;
  - `baseUrl: "."` à la racine.
- **Fichiers préservés** (listage incomplet) : leurs propres lignes restent intactes, mais les appels qui
  viennent d'autres fichiers vers eux deviennent « par nom » jusqu'au prochain listage complet.
- **Un très gros fichier TypeScript** (500 Ko) occupe le serveur environ 1,5 s pendant son analyse. Une
  analyse dans un fil séparé est envisageable si cela gêne.
- **Mémoire.** La sortie de chaque lot Python est bornée à 96 Mo, avec deux lots à la fois : un pic de
  quelques centaines de Mo est possible sur un projet géant.
- **Python et `\r` seul.** `ast` compte un `\r` isolé comme une fin de ligne : sur un fichier aux fins de
  ligne Mac classiques, les lignes Python seraient décalées.
- **Projet `cc03-test` dans la base de dev.** Des passages des tests d'intégration sur la base de dev, avant
  le garde-fou, y ont laissé un projet de test. Ses dépôts sont archivés, et le journal en ajout seul empêche
  de les supprimer.
