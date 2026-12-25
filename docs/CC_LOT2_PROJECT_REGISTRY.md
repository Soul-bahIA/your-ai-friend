# CC LOT 2 — Project Registry (registre des projets)

Deuxième lot du plan unifié (voir `docs/AUTONOMY_LOT0_PROJECT_INTELLIGENCE_READINESS.md`). Soulbah sait
maintenant quels projets il sert, où se trouvent leurs dépôts et dans quels environnements ils tournent, de
LOCAL à PRODUCTION. Il en tire une première photo technique, la baseline : version, composants, dépendances,
migrations et routes. Tout se fait **en lecture seule**, **sans jamais ouvrir un fichier de secrets** et **sans
lancer aucun programme** du projet.

Ce lot est le socle des lots 3 à 7 (indexation du code, graphes, Project Brain, watcher). Aucun de ces lots ne
lira un fichier autrement que par le lecteur posé ici.

## Ce qui change pour vous

1. **Un onglet « Projets » apparaît dans le Control Center.** Il montre la fiche de chaque projet :
   environnements LOCAL → PRODUCTION, dépôts (en lecture seule), baseline, composants, dépendances, versions
   relevées, fichiers non lus par prudence et la liste de ce que Soulbah ne lit jamais.
2. **Enregistrer un dépôt** et **régler un environnement** sont réservés au PDG et au Super Admin. Il faut une
   raison et un code TOTP (ou une confirmation de moins de 5 minutes). La demande est entièrement vérifiée
   **avant** de consommer le code : une saisie invalide ne brûle pas votre code. **Lancer une analyse** est
   ouvert à l'Admin. L'analyse est refusée pendant un STOP SOULBAH, et elle s'interrompt si le STOP est pressé
   en cours de route.
3. **224Connect est enregistré dans la base de dev** (`Desktop\224`, dépôt `224connect-local`, environnement
   LOCAL) et analysé. La fiche est visible dans le Control Center dès que vous avez amorcé votre rôle PDG (voir
   le LOT 1).
4. **224Solutions** : le projet existe dans le registre, sans dépôt, car son code n'est pas sur cette machine.
   Dès que vous l'y aurez placé, enregistrez son dossier depuis l'onglet « Projets » (Super Admin ou PDG).

## Ce qui a été construit

### Lecteur de projet (`backend/node-api/src/projects/reader.ts`)

C'est le **seul** point de passage entre Soulbah et les fichiers d'un projet enregistré.

- **Exclusion décidée sur le nom, avant tout accès disque.** Un fichier exclu n'est jamais ouvert, et un
  dossier exclu n'est jamais listé. Soulbah ne lit jamais un fichier pour savoir s'il contient un secret.
- **Noms Windows trompeurs refusés.** Sont refusés :
  - les flux de données (`.env:$DATA`) ;
  - les points ou espaces finaux (`.env.`) ;
  - les noms courts (`ENV~1`).

  Sinon l'exclusion jugerait un nom, et le système en ouvrirait un autre.
- **Aucun lien suivi.** Les liens symboliques et les jonctions sont ignorés pendant le parcours. À la lecture,
  le chemin réel doit être exactement « racine + chemin demandé ». Les chemins absolus et les remontées `..`
  sont refusés.
- **Fichiers à liens physiques multiples non lus.** Un lien physique vers un `.env` peut porter un nom anodin
  (`requirements.txt`). L'autre nom n'est jamais cherché, car il peut être exclu ou hors du projet. Ces fichiers
  sont donc comptés et nommés dans la fiche, jamais ouverts.
- **Lecture par descripteur.** Le fichier ouvert doit être celui qui vient d'être vérifié (même identité
  disque, toujours un seul lien). La lecture est bornée par le descripteur : un fichier qui grossit entre-temps
  ne dépasse jamais le plafond.
- **Budgets** : 512 Ko par fichier, 5 000 fichiers lus, 100 000 entrées parcourues. Les fichiers binaires sont
  ignorés. Un fichier verrouillé ou interdit est compté comme illisible, et l'analyse continue.
- **Journal** : chaque fichier ouvert (chemin relatif) et chaque refus (règle et nombre). Les éléments de
  secrets écartés sont journalisés par leur **nom seulement**.

### Liste d'exclusion (`backend/node-api/src/projects/exclusions.ts`)

| Groupe | Exemples | Retirable ? |
| --- | --- | --- |
| Secrets obligatoires | `.env`, `.env.*`, `*.env`, `*.pem`, `*.key`, `id_rsa*`, `.npmrc`, `.git-credentials`, `service-account*.json`, `*.tfstate`, `.claude`, `.copilot`, `.local`, `.vscode`, `.ssh`, `.aws`, `.soulbah`, `.data`, `*.sqlite`, `*.rtf`, `*.docx`, `*.kdbx`, `.git` | **Jamais** |
| Indices de nom | `*credential*`, `*secret*`, `*password*`, `*apikey*`… : tout dossier, et tout fichier qui n'est pas du code source | **Jamais** |
| Bruit | `node_modules`, `.venv`, `dist`, `build`, caches, `*.lock`, `*.map`, `*.log` | Non (fixe) |
| Motifs du dépôt | saisis à l'enregistrement (`docs/private/**`…), 50 au plus | Ils **s'ajoutent** seulement |

Règles de correspondance des motifs :

- Un motif sans `/` s'applique à chaque segment du chemin, à toute profondeur.
- Un motif avec `/` s'applique au chemin depuis la racine. Un `/` initial est accepté (`/private/**`).
- La comparaison ignore la casse (Windows).
- La correspondance se fait sans retour arrière : un motif hostile ne peut pas bloquer le serveur.
- Les motifs suivants sont refusés à la saisie : `\`, `..`, lettre de lecteur, `./`, motif vide.

### Baseline (`backend/node-api/src/projects/baseline.ts`)

- **Composants** : un par `package.json`, `pyproject.toml` ou `requirements*.txt`, classés interface, serveur,
  mobile, tâches de fond ou bibliothèque d'après leurs dépendances.
- **Dépendances** npm et PyPI, d'exécution et de développement, rangées par composant. Les tableaux TOML sur
  plusieurs lignes sont lus. Une ligne `CLE=valeur` d'un `requirements.txt` n'est pas prise pour une dépendance.
- **Migrations** : fichiers des dossiers `migrations/` et `alembic/versions/`, regroupés par dossier (nombre,
  première, dernière).
- **Routes** déclarées : Fastify/Express et FastAPI/Flask, avec fichier et ligne, hors tests.
  - Formes reconnues : sur une ligne ou plusieurs, et avec des paramètres de type imbriqués.
  - Les composants d'interface et mobiles sont ignorés, car un `api.get('/x')` y est un appel client et non une
    route servie.
  - Les préfixes de montage seront résolus au LOT 4.
- **Version** du projet (manifeste racine) et **présence de git**. Elle est déduite du seul nom `.git` vu à la
  racine, sans l'ouvrir.
- **Aucun programme lancé.** Le binaire `git` n'est pas appelé : la configuration d'un dépôt (`core.fsmonitor`,
  filtres `clean`) peut exécuter une commande et lire les `.env`. La branche et le commit arriveront au LOT 7,
  lus sans exécuter le dépôt.
- **Rien du contenu n'est stocké** : noms, versions, chemins et compteurs seulement. Les valeurs extraites sont
  masquées si elles portent :
  - un identifiant d'URL (`//jeton@hôte`) ;
  - des paramètres d'URL (`?token=…`) ;
  - un long segment qui ressemble à un jeton ;
  - un secret reconnaissable : clé d'API, JWT, `DB_PASSWORD=…`.

### Registre (`backend/node-api/src/projects/registry.ts`) et routes (`backend/node-api/src/routes/projects.ts`)

| Route | Droit | Effet |
| --- | --- | --- |
| `GET /api/admin/projects` | Admin | Projets, dépôts, environnements, dernière analyse (résumé calculé en base), liste d'exclusion |
| `GET /api/admin/projects/:slug` | Admin | Fiche complète, avec le nombre total de dépendances |
| `POST /api/admin/projects/:slug/repositories` | Super Admin / PDG + confirmation + raison | Dépôt local, **lecture seule forcée** (aucun champ ne permet autre chose) |
| `PUT /api/admin/projects/:slug/environments/:env` | Super Admin / PDG + confirmation + raison | URL http(s) sans identifiants, actif ou non |
| `POST /api/admin/projects/:slug/scan` | Admin, 6 par minute | Baseline ; 423 pendant un STOP ; une analyse à la fois par projet |

**Emplacements refusés** :

- un chemin relatif ;
- un chemin réseau ou d'espace de noms (`\\serveur\…`, `\\?\…`) ;
- un chemin qui traverse un dossier de secrets (`.ssh`, `.claude`, `.soulbah`…) ;
- le dossier personnel ou l'un de ses parents ;
- les dossiers personnels larges : Bureau, Documents, Téléchargements, la racine de OneDrive et ces mêmes
  dossiers sous OneDrive ;
- `AppData` ;
- le dossier d'un autre utilisateur ;
- une racine de disque.

La règle est vérifiée trois fois :

- sur le chemin saisi ;
- sur le chemin réel, après liens et jonctions ;
- par l'identité disque du dossier, au cas où un alias contournerait les deux premiers contrôles.

Elle l'est à l'enregistrement **et** à chaque analyse.

**Analyse en deux temps** :

1. **Lecture** de tous les dépôts, avec un point de contrôle STOP régulier.
2. **Écriture** dans une seule transaction, sous verrou consultatif par projet, après une nouvelle vérification
   du STOP sous verrou. Les clés de composants sont préfixées par le nom du dépôt : deux dépôts d'un même projet
   ne s'écrasent pas. Un composant disparu du disque est retiré à la ré-analyse.

**Audit** : `project.repository_added`, `project.environment_set` et `project.scanned`, avec auteur et raison.
L'analyse n'enregistre que des compteurs (fichiers lus, exclus, non lus, composants, routes), jamais de contenu.

Aucune nouvelle migration : les tables `soulbah.projects`, `project_repositories`, `project_environments`,
`project_components`, `project_dependencies` et `project_versions` existent depuis le DB LOT 2. Elles sont déjà
appliquées sur Supabase, avec les droits de `soulbah_api`.

Changement transverse : le masqueur commun (`src/v2/security/redactSecrets.ts`, LOT 6) reconnaît désormais les
clés préfixées (`DB_PASSWORD=`, `STRIPE_SECRET=`…), et pas seulement `password=`.

### Control Center : onglet « Projets »

Fichiers : `frontend/src/components/controlCenter/ProjectsPanel.tsx` et `frontend/src/lib/projects.ts`.

- **Fiche de projet**, après le sélecteur de projet :
  - les environnements ;
  - les dépôts : badge « lecture seule », git, date d'analyse ;
  - la baseline :
    - version ;
    - fichiers dans le périmètre et lus ;
    - éléments écartés par catégorie ;
    - noms des secrets écartés ;
    - fichiers non lus par prudence, avec leurs noms ;
    - migrations ;
    - routes ;
  - les composants ;
  - les dépendances : 500 affichées, le reste annoncé ;
  - les versions ;
  - la liste « Jamais lu par Soulbah ».
- **Formulaires** (Super Admin / PDG) :
  - « Enregistrer un dépôt » et « Modifier » un environnement ;
  - raison et code TOTP demandés ;
  - le code est effacé après chaque envoi, jamais renvoyé ;
  - les motifs sont vérifiés avant l'envoi.
- **Bouton « Analyser (lecture seule) »** (Admin) :
  - un compte rendu est affiché : fichiers lus et secrets écartés sans ouverture ;
  - pendant une analyse, le bouton des autres projets est inactif ;
  - le projet affiché ne change pas en silence lors d'une actualisation.

## Preuve de sortie

> « Fiche projet dans le Control Center ; aucun fichier exclu jamais lu. »

### Preuve réelle sur 224Connect

```bash
bash scripts/dev_db/dev_db.sh up
cd backend/node-api && npm run proof:cc02          # --location "C:\autre\projet" pour un autre dossier
```

Le script lance node-api avec un préchargement (`test/e2e/fsTrace.cjs`) qui trace, par chemin, chaque accès
disque et chaque lancement de programme du processus :

- **accès disque** : ouverture, lecture, listage, métadonnées, liens, copie et surveillance. Sont couverts fs,
  fs.promises et les variantes Sync, imports ESM nommés compris.
- **lancements de programme** : `spawn`, `exec`, `execFile`, `fork` et leurs variantes Sync.

Il enregistre ensuite `Desktop\224` en lecture seule, l'analyse et confronte la trace à la liste d'exclusion.
Il confronte aussi les noms présents à une liste de noms sensibles **écrite indépendamment**, à la racine et au
premier niveau.

Résultat (2026-12-25, code final) : **30/30 contrôles**.

| Mesure | Valeur |
| --- | --- |
| Éléments de secrets présents, repérés par leur nom | 14 : `.claude`, `.copilot`, `.local`, `.vscode`, `.vscode-shared`, `backend1/.data`, `backend1/.env`, `backend1/.env.example`, `backend1/.env.supabase-cloud`, `backend2/.env`, `backend2/.env.example`, `backend2/.env.supabase-cloud`, `frontend/.env`, `frontend/.env.example` |
| Accès disque du processus sous le projet | 1 705, **dont 0 sur un chemin exclu** |
| Programmes lancés pendant l'analyse | **0** |
| Fichiers lus (trace) / déclarés lus (lecteur) | 420 / 420 |
| Fichiers dans le périmètre | 3 178 (14 secrets et 37 dossiers de bruit écartés sans ouverture) |
| Fichiers non lus par prudence | 98, à liens physiques multiples (tous dans `backend1/shared-types`), nommés dans la fiche, aucun ouvert |
| Composants | 7 : `backend1` et `backend2` (serveurs), `frontend.admin` et `frontend.web` (interfaces), `frontend.design-system` et `frontend.web.scripts.mls-banc` (bibliothèques), et le dossier `frontend` |
| Dépendances | 95 |
| Migrations | 370 fichiers dans 2 dossiers (`base1-coeur`, `base2-activite`) |
| Routes déclarées | 1 313 (`backend1`, `backend2`) |
| Durée de l'analyse | 5,3 s (trace active) |
| STOP | analyse refusée (423), aucun accès disque pendant le refus |

Les chiffres de 224Connect bougent d'une analyse à l'autre (nouvelles migrations), car le projet est en cours
de développement.

Autres contrôles :

- clé agent refusée ;
- accès en écriture impossible à demander ;
- emplacement trop large (le Bureau) refusé ;
- environnement LOCAL audité ;
- fiche et liste conformes à l'analyse ;
- audit sans contenu ;
- chaîne d'audit intègre.

Le dépôt, l'environnement LOCAL et la baseline **restent** dans la base de dev, pour que la fiche soit visible.
Le rôle, le second facteur et les sessions de la preuve sont retirés.

### Tests automatisés

| Suite | Contenu | Résultat |
| --- | --- | --- |
| node-api, `test/projectReader.test.ts` | fixture avec 25 fichiers canari ; espions fs ; jonctions ; dépôt git piégé (`fsmonitor` et filtre `clean`) jamais exécuté ; lien physique vers `.env` ; alias Windows ; motifs hostiles (ReDoS) ; routes multi-lignes et fichiers hostiles ; masquage ; STOP en cours d'analyse | 20/20 |
| node-api, `test/integration/projects.pg.test.ts` | Postgres réel : droits ; confirmation non consommée par une demande invalide ; emplacements ; environnements ; analyse espionnée ; canari absent de la réponse et de la base ; ré-analyse ; analyses simultanées (verrou tenu, déterministe) ; plusieurs dépôts ; STOP | 7/7 |
| frontend, `ProjectsPanel.test.tsx` | — | 12/12 |
| node-api complet | — | 520 réussis, 76 ignorés (base absente) |
| intégration complète (`dev_db.sh test`) | — | 12 fichiers, 76/76 |
| frontend complet | — | 226/226, `tsc` et `eslint` propres |

Les fixtures d'intégration vivent dans `backend/node-api/.test-tmp/` (ignoré par git). Le dossier temporaire du
système est sous `AppData`, que le registre refuse désormais.

## Relectures adversariales

Trois relectures indépendantes ont été menées : sécurité, serveur et interface. Tout ce qu'elles ont trouvé est
corrigé et couvert par un test.

| Constat | Gravité | Correction |
| --- | --- | --- |
| `git status` sur un dépôt piégé exécute une commande (`core.fsmonitor`, filtre `clean`) et lit les `.env` | Critique | git n'est plus lancé du tout ; présence déduite du nom `.git` ; la preuve vérifie qu'aucun programme n'est lancé |
| Chemins réseau `\\serveur\partage` acceptés | Haute | Refusés, ainsi que `\\?\` |
| `AppData`, OneDrive et dossiers d'autres utilisateurs acceptés | Haute | Refusés ; contrôle supplémentaire par identité disque |
| Lien physique vers un `.env` lu sous un nom anodin | Haute | Fichiers à liens multiples jamais lus ; lecture par descripteur vérifié |
| Alias Windows (`.env:$DATA`, `.env.`, `ENV~1`) | Haute | Refusés, ou jugés sur le nom résolu |
| Motif hostile bloquant le serveur (ReDoS) | Moyenne | Correspondance sans retour arrière |
| Recherche de routes quadratique sur un fichier hostile | Moyenne | Lignes comptées au fil de l'eau, expressions bornées |
| Deux dépôts d'un projet s'écrasent leurs composants | Moyenne | Clés préfixées par le dépôt, nettoyage par dépôt |
| Composants disparus jamais retirés | Moyenne | Retirés à la ré-analyse |
| STOP pressé pendant une analyse longue ignoré | Moyenne | Points de contrôle, puis nouvelle vérification sous verrou avant écriture |
| Code TOTP consommé par une demande invalide | Moyenne | Toute la validation avant la confirmation |
| Environnement modifiable sur un projet inactif | Basse | Refusé (409) |
| Masquage incomplet (paramètres d'URL, `DB_PASSWORD=`) | Moyenne | Masqués ; masqueur commun du LOT 6 étendu |
| Tableaux TOML multi-lignes, noms vides, `CLE=valeur` pris pour une dépendance | Basse | Corrigés |
| Interface : fiche vidée en recliquant, code TOTP gardé après refus, projet qui change en silence, liste de dépendances sans plafond | Basse | Corrigés |

Deux défauts ont été trouvés en relisant les mesures de la preuve, après les relectures :

- **Routes multi-lignes manquées.** Le premier correctif anti-ReDoS ne reconnaissait plus `app.get(` suivi
  d'un retour à la ligne : 820 routes au lieu de 1 313. Les blancs sont de nouveau acceptés, mais bornés. Un
  contrôle sur 224Connect donne le même résultat qu'avant ce correctif : 1 313 contre 1 313, aucun écart. Un
  test couvre ces formes.
- **Fichiers non lus invisibles.** Les fichiers à liens multiples, trop gros, binaires ou illisibles étaient
  comptés mais absents de la fiche. Ils y sont maintenant, avec des exemples de noms.

## Limites connues

- **L'exclusion se fait sur les noms.** Un secret écrit en dur dans un fichier source au nom anodin
  (`config.ts`) sera lu par l'analyse. Il n'est pas stocké, car seuls les routes, noms et versions sont extraits,
  et ces valeurs sont masquées. La détection par contenu, avec SAFE MODE automatique, arrive au LOT 13.
- **`backend1/shared-types` n'est pas lu** : ses 167 fichiers ont un second lien physique hors du périmètre
  lisible (ailleurs sur le disque, ou sous un dossier exclu comme `node_modules`). Le composant n'apparaît donc
  pas. Pour qu'il soit analysé, remplacez ces liens par de vraies copies (ou un lien symbolique côté
  consommateur).
- **Routes** : relevé fichier par fichier, sans résoudre les préfixes de montage (`register(…, { prefix })`).
  Les routes déclarées autrement qu'avec `app.get('/…')` ou `@app.get('/…')` ne sont pas vues. Un `api.get('/x')`
  écrit dans un composant serveur est compté comme une route. Résolution au LOT 4.
- **Branche et commit git** : non relevés (git n'est pas lancé). Ils arriveront au LOT 7, lus sans exécuter le
  dépôt.
- **Une analyse à la fois par projet, dans ce processus.** Deux instances de node-api pourraient lancer la même
  analyse en même temps. Leurs écritures sont alors sérialisées par le verrou consultatif : la seconde attend
  la fin de la première, puis réécrit la même baseline.
- **Dossier personnel** : c'est celui du compte qui fait tourner node-api. Si node-api tourne un jour comme
  service sous un autre compte, la règle protège le dossier de ce compte, pas le vôtre.
- **La trace de la preuve couvre l'API fs de Node et les lancements de programmes.** Elle ne couvre pas un module
  natif ; le lecteur n'en utilise aucun.
- **224Solutions** : pas de dépôt tant que son code n'est pas sur la machine.
