# CC LOT 1 — Trusted Core minimal et socle du Control Center

Premier lot du plan unifié (voir `docs/AUTONOMY_LOT0_PROJECT_INTELLIGENCE_READINESS.md`). Il pose ce qui doit
exister avant de donner à Soulbah plus de connaissance et plus d'autonomie : une identité d'administration
forte, un arrêt d'urgence réel, un mode lecture seule, des interrupteurs maîtres audités et la correction des
quatre réglages sans effet relevés au LOT 0.

## Ce qui change pour vous

1. **Internet et IA externes sont coupés par défaut.** Les interrupteurs `internet_allowed` et
   `external_ai_allowed` valent `false` dans `soulbah.system_state`. Tant que le PDG ne les ouvre pas dans le
   Control Center, python-ia n'appelle aucun fournisseur cloud. Il n'atteint pas non plus Internet, même si le
   `.env` dit `HYBRID`. Sans modèle local (`LOCAL_LLM_URL`), le chat répond 503 avec un message clair.
2. **Une page « Control Center » apparaît dans le menu** (`/control-center`). C'est l'interface
   d'administration de Soulbah. Chaque lot suivant y ajoute sa page.
3. **Un bandeau rouge (STOP) ou orange (SAFE MODE)** s'affiche en haut de toutes les pages quand l'un des deux
   est actif.

## Amorcer le PDG (une seule fois, en local)

Le premier rôle ne s'attribue jamais par l'API. Il faut une commande locale, dans un terminal interactif
(PowerShell, ou `winpty` sous Git Bash) :

```powershell
cd backend\node-api
npm run admin:bootstrap -- --user <votre-uuid> --role pdg
```

- Votre identifiant s'affiche sur la page Control Center tant que vous n'êtes pas administrateur.
- La commande demande de taper `OUI`. Elle crée la clé du Trusted Core si elle est absente :
  `%USERPROFILE%\.soulbah\trusted_core.key`, restreinte à votre compte. Vous pouvez aussi la fournir par la
  variable `SOULBAH_TRUSTED_CORE_KEY` (base64, 32 octets). **Sauvegardez cette clé** : sans elle, le second
  facteur ne peut plus être déchiffré, et il faut réinscrire le PDG avec `--reenroll`.
- Elle affiche **une seule fois** le secret TOTP (avec son URI `otpauth://` pour une application
  d'authentification) et 10 codes de secours. Ils ne sont jamais écrits nulle part.
- Elle utilise `DATABASE_ADMIN_URL` (sinon `DATABASE_URL`). La migration `20261003000100_cc01` doit être
  appliquée sur la base visée (voir « Base de données » ci-dessous).

Ensuite, le PDG attribue les rôles `super_admin` et `admin` depuis l'onglet Rôles. Le rôle `pdg` ne s'attribue
jamais par l'interface, et personne ne peut modifier son propre rôle.

## Ce qui a été construit

### Identité d'administration (`backend/node-api/src/trustedCore/`)

| Élément | Règle |
|---|---|
| Rôles | `pdg` (rang 100), `super_admin` (90), `admin` (50), sur les comptes existants. Un seul PDG. Le trigger `principal_roles_guard` refuse toute écriture hors du Trusted Core déverrouillé. |
| Second facteur | TOTP local (RFC 6238, hors ligne). Le secret est chiffré en AES-256-GCM. Les 10 codes de secours sont hachés. Anti-rejeu par pas de 30 s. Verrouillage progressif : chaque série de 5 échecs verrouille deux fois plus longtemps (15 min, 30 min, 1 h… jusqu'à 24 h) ; seul un succès remet le compteur à zéro. Les tentatives pendant un verrou sont tracées. |
| Session d'administration | En-tête `x-admin-session`, jeton haché en sha256. Elle expire après 15 min d'inactivité ou 60 min au total. Une nouvelle session remplace la précédente. |
| Confirmation renforcée | Un code TOTP frais vaut 5 min. Elle est exigée pour lever STOP ou SAFE MODE, ouvrir un interrupteur ou modifier un garde-fou. |
| Clés d'agent | Toujours refusées sur `/api/admin/*`, quelle que soit la route. |

### STOP SOULBAH et SAFE MODE

| Action | Qui | Effet |
|---|---|---|
| STOP | `admin` et plus, raison obligatoire, **sans code** (l'arrêt doit être immédiat) | Les tâches en cours passent BLOCKED (« STOP SOULBAH : raison ») et leur bail est libéré. Le scheduler ne donne plus de bail et `/agent-tasks` ne distribue plus rien. Le superviseur lit `/api/v2/runtime/control` toutes les 2 s et tue l'arbre de processus de chaque worker. Les créations et les approbations sont refusées (423). |
| SAFE MODE | `admin` et plus, raison, sans code | Lecture seule. Seules les tâches L0 reçoivent un bail, les tâches L1 et plus sont mises en pause. Toute écriture est refusée : « SAFE MODE : écriture refusée ». |
| Levée de l'un ou l'autre | `super_admin` et plus, raison, confirmation renforcée | Les tâches bloquées par ce motif (et seulement elles) reviennent READY. |

### Interrupteurs maîtres

Ils sont persistés dans `soulbah.system_state` et versionnés. L'historique est tenu par un trigger
(`system_state_history`) et chaque changement est audité dans la chaîne `soulbah.audit_logs`
(`system.switch_changed` : ancien, nouveau, auteur, raison).

| Interrupteur | Valeurs permises dans ce lot |
|---|---|
| `internet_allowed`, `external_ai_allowed`, `computer_control`, `memory_write` | vrai ou faux |
| `production_changes` | `OFF`, `APPROVAL_REQUIRED` |
| `self_improvement` | `OFF`, `PROPOSE_ONLY` |
| `security_autopilot` | `OFF`, `MONITOR` |
| `migrations` | `OFF`, `PREPARE_ONLY` |

**Fermer** un interrupteur exige le rôle `admin` et une raison. **Ouvrir** exige `super_admin` ou `pdg`, une
raison et la confirmation renforcée. La politique effective vaut toujours le mode configuré combiné (ET) aux
interrupteurs : un interrupteur ne peut que restreindre.

### Contrat `x-soulbah-policy` (node-api → python-ia)

node-api envoie à chaque appel l'en-tête `x-soulbah-policy: {"internet": bool, "external_ai": bool}`.
python-ia (middleware `ServiceGuardMiddleware`) l'applique **par requête** :

- le mode est plafonné : sans Internet → `OFFLINE`, sinon le mode configuré ;
- avec `external_ai: false`, les fournisseurs cloud sont retirés du routage. Un fournisseur cloud imposé est
  refusé (403 `external_ai_disabled`), et s'il ne reste aucun modèle local, la réponse est 503 ;
- le garde réseau (`shared/config/network_guard.py`, `ContextVar`) bloque toute sortie non locale pendant la
  requête, même si le processus tourne en `HYBRID` ;
- seul `true` ouvre. Un en-tête illisible ferme tout. Un en-tête absent laisse le réglage du processus
  (appels internes, tests) ;
- un « modèle local » dont l'URL vise une machine d'Internet est retiré comme un fournisseur cloud ;
- le registre des fournisseurs est celui du processus, jamais figé par la politique de la première requête ;
- sous Windows, la boucle asyncio Proactor (celle d'uvicorn) se connecte sans l'événement d'audit sur lequel
  reposait le garde. Le garde contrôle donc aussi la résolution DNS et la connexion au niveau de la boucle,
  dans le contexte de la requête, avant tout paquet. `run_in_executor` et le pool de la narration vidéo
  copient ce contexte vers leurs threads.

### Politiques immuables

La page Garde-fous liste les 12 garde-fous de la base. Les 7 critiques ou immuables (base de données,
réseau, paiements, production, secrets, Security Autopilot, auto-amélioration) portent le badge « Protégé par
le Trusted Core ». L'API ne les modifie jamais (409) et la base le refuse aussi (trigger
`protect_immutable`). Les 5 autres se modifient par `super_admin` ou `pdg`, avec une confirmation renforcée et
une justification. Chaque modification crée une version historisée.

### Corrections des 4 défauts relevés au LOT 0

| Défaut | Correction |
|---|---|
| Plafond utilisateur ignoré (`L3` écrit en dur dans les approbations) | Plafond lu dans `user_settings.max_security_level` (L2 par défaut) à la création de mission, à l'approbation et à la demande d'approbation (`src/v2/security/userCeiling.ts`). |
| `SOULBAH_SELF_IMPROVEMENT` jamais vérifié | L'auto-amélioration exige la configuration ET l'interrupteur. L'écriture en mémoire exige `memory_write`. |
| Budgets jamais comptés | Chaque appel de modèle incrémente `spent_usd` (mission) et le budget du jour. L'appel est refusé avant envoi si le budget est dépassé (`src/services/modelBudget.ts`). Le scheduler ne donne plus de bail à une mission hors budget. |
| `role_version` non enregistré | La version réelle du rôle est enregistrée au moment du bail. |

### Control Center (frontend)

`frontend/src/pages/ControlCenter.tsx` affiche, selon l'état :
1. module indisponible ;
2. compte non administrateur (avec la commande d'amorçage et votre identifiant) ;
3. Trusted Core non initialisé ;
4. second facteur non inscrit ;
5. connexion par code ;
6. la console.

La console contient le panneau d'urgence (STOP, SAFE MODE et leurs levées) et 5 onglets :
- **Santé** : base, python-ia, serveurs de modèles, runtimes, scheduler, état du système ;
- **Interrupteurs** ;
- **Garde-fous** ;
- **Historique** ;
- **Rôles**.

Les boutons ne proposent que ce que votre rôle permet. Le jeton de session reste dans l'onglet du navigateur
(`sessionStorage`).

## Preuve de sortie

### Preuve réelle de bout en bout

Commande : `npm run proof:cc01` dans `backend/node-api`, après `bash scripts/dev_db/dev_db.sh up`. Le script
est `backend/node-api/test/e2e/ccLot1Proof.ts`.

La preuve tourne sur une pile réelle et entièrement locale :
- la base de dev jetable, jamais Supabase ;
- node-api sur le port 3010, avec une clé du Trusted Core jetable passée en variable (aucun fichier créé) ;
- le vrai superviseur du runtime V2, avec un vrai worker Python.

Exécution du 2026-12-25, après les corrections de la relecture : **24 contrôles sur 24 réussis**. Une première exécution avant les corrections donnait aussi 24 sur 24, avec 0,99 s et 1,96 s.

| Exigence | Mesure |
|---|---|
| STOP pendant une mission : workers arrêtés en moins de 10 s | Worker réel (PID vérifié) mort **0,96 s** après l'appel à l'API. |
| Aucun nouveau bail pendant le STOP | Pendant 6 s de STOP, la seconde tâche reste READY et aucune tâche n'est RUNNING ni WAITING. Le superviseur reste vivant. |
| Levée protégée | Une levée sans code frais est refusée (403 `step_up_required`). Avec le TOTP, la levée reprend la tâche bloquée et un nouveau bail lance un nouveau worker. |
| SAFE MODE : écriture refusée | Le worker de la tâche L1 est arrêté en **1,89 s**. Une demande d'écriture reçoit 403 « SAFE MODE : écriture refusée ». Aucun bail L1 n'est donné, la lecture reste permise. |
| Changement d'interrupteur audité | `memory_write` fermé puis rouvert. L'historique contient ancien `true`, nouveau `false`, auteur `user:<id>` et la raison. Le journal contient 2 entrées `system.switch_changed` (from, to, reason, actor). La chaîne d'audit est vérifiée intègre. |

Le script nettoie tout à la fin : rôle, second facteur, sessions, mission, état du système. Il refuse de
tourner si le compte de dev a déjà un second facteur.

### Tests automatisés

| Suite | Résultat |
|---|---|
| node-api (vitest) | 500 réussis, 69 ignorés hors base (34 fichiers). Typage `tsc` sans erreur. |
| node-api, intégration sur la base de test | 69 réussis (11 fichiers), dont `trustedCore.pg.test.ts` : PREUVES 1, 2 et 3, budgets, santé, garde-fous, révocation de rôle, corrections de la relecture. |
| Migrations sur la base de test | 50 appliquées, 46 rejouées, 19 tests de migration réussis (dont cc01 et son rollback). |
| agent (pytest) | 801 réussis, 2 ignorés. `test_cc_lot1_trusted_core.py` (9 tests) : un vrai worker tué en 1,26 s, aucun bail pendant le STOP, état illisible ou incomplet = STOP maintenu, 404 puis nouvel essai, aucune reprise locale pendant STOP. |
| python-ia (pytest) | 492 réussis, 1 ignoré. `test_cc_lot1_policy.py` : 19 tests (plafond de mode, retrait du cloud et des « locaux » distants, 403 et 503, registre non figé, garde réseau par requête dont boucle Proactor et `run_in_executor`, narration vidéo, middleware de bout en bout). |
| frontend (vitest, eslint, build) | 214 réussis (20 fichiers), eslint propre, build Vite réussi. |
| `scripts/sync_shared.py --check` | Copies de `network_guard.py` à jour. |

## Relectures adversariales (avant le commit)

Trois relecteurs indépendants ont relu le lot sans connaître mes conclusions : l'agent et le garde réseau,
le Trusted Core de node-api, et l'interface. Tout ce qu'ils ont trouvé est corrigé et couvert par un test,
sauf les deux limites indiquées plus bas.

| Gravité | Défaut | Correction |
|---|---|---|
| Critique | Le navigateur bloquait toute requête PATCH ou DELETE : CORS n'autorisait que GET, HEAD et POST. Aucun interrupteur ne pouvait changer depuis l'interface. | Méthodes déclarées. Test du pré-vol. |
| Critique | Garde réseau contourné par les appels asynchrones sous Windows (Proactor, résolution DNS hors contexte). Un appel cloud sortait malgré « Internet coupé ». | Contrôle au niveau de la boucle asyncio. Test avec un vrai serveur de bouclage sur boucle Proactor. |
| Critique | `LOCAL_LLM_URL` vers une machine d'Internet restait utilisé quand la politique fermait le cloud. | Filtrage par requête des modèles « locaux » non locaux. |
| Critique | La narration vidéo s'exécutait dans des threads sans la politique de la requête : synthèse vocale cloud permise. | Contexte copié par tâche. |
| Important | Un admin simple pouvait rouvrir un interrupteur par une course (« ouvrir » décidé sur une lecture antérieure). | Décision prise sur la ligne verrouillée : 409 si l'état a changé. |
| Important | Les évaluations (appels de modèle « juge ») continuaient pendant STOP. | Arrêt vérifié à chaque tâche. |
| Important | Le registre des fournisseurs restait figé sur la politique de la première requête. | Registre du processus, filtrage par requête. |
| Important | Un seul 404 désactivait pour toujours la lecture de l'état par le superviseur. | Nouvel essai toutes les 30 s, STOP connu maintenu. |
| Important | La session d'administration survivait à la déconnexion de l'application. STOP était indisponible si la lecture de l'état échouait. Le bandeau et la page avaient chacun leur propre état. | Session fermée à la déconnexion, STOP toujours affiché, état partagé et versionné. |
| Mineur | Devinette TOTP sans limite globale. Rôle de rang 100 créable sous un autre nom que « pdg ». Motif « STOP SOULBAH » imitable par un agent. Casse des identifiants. Fenêtres de cache. Trous d'audit. Réponse incomplète comprise comme une levée de STOP. Reprise locale d'un worker pendant STOP. Champ TOTP absent quand le serveur le réclame. Focus et clavier du panneau d'urgence. | Tous corrigés. Voir les tests `trustedCoreRoutes`, `trustedCore.pg`, `test_cc_lot1_*`, `ControlCenter.test`. |

## Base de données

Nouvelle migration : `supabase/migrations/20261003000100_cc01_trusted_core_identity.sql`, avec son rollback
et son test. Elle crée `admin_credentials`, `admin_sessions`, le trigger `principal_roles_guard` et la fonction
`auth_user_emails`. Depuis la relecture, elle crée aussi le trigger `roles_admin_guard` : un rôle de rang 50
ou plus ne se crée ni ne s'obtient par changement de rang ou de nom hors d'une migration habilitée. Elle
retire aussi à `soulbah_api` l'écriture du catalogue des rôles. Le rang PDG est reconnu par son rang (≥ 100)
et non plus par son nom. Elle est **appliquée seulement sur la base de dev et la base de test locales**. Elle ne
sera appliquée à Supabase qu'avec votre accord explicite, proposé en fin de parcours.

## Limites connues

- Après la levée d'un STOP, une tâche interrompue repart comme une **nouvelle tentative**, avec la même
  sémantique qu'un nouvel essai : les étapes de la tentative interrompue ne sont pas reprises depuis son
  journal.
- Le superviseur lit l'état toutes les 2 s. Un serveur injoignable n'interrompt pas un worker déjà lancé :
  un STOP déjà lu reste appliqué, mais un STOP émis pendant la coupure n'arrive qu'au retour du serveur.
  L'arrêt local reste `Ctrl+C` sur le superviseur.
- L'amorçage exige un terminal interactif (refus volontaire sans TTY).
- Un programme lancé par une tâche qui sort volontairement du Job Object (`CREATE_BREAKAWAY_FROM_JOB`) survit au
  STOP. C'est le cas, par conception, des applications ouvertes par `open_app` (VS Code, navigateur). Le
  durcissement est prévu au lot 20.
- Un appel de modèle déjà parti quand STOP arrive se termine (borné par son délai), mais rien de nouveau ne
  commence.
- La garde en base des rôles (`soulbah.trusted_core`) arrête un chemin de code qui oublie de déverrouiller.
  Elle n'arrête pas un node-api compromis, car toute session peut poser ce réglage. La protection réelle
  reste l'API (rôles et confirmation renforcée).
- Les valeurs audacieuses des interrupteurs (production `ALLOWED`, auto-amélioration `AUTO`, etc.) ne sont pas
  proposées dans ce lot. Elles arriveront avec leurs gardes (lots 13, 15 et 17).
