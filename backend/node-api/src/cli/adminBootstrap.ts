// Commande LOCALE d'amorçage du Trusted Core (CC LOT 1) — jamais exposée par l'API.
//
//   npm run admin:bootstrap -- --user <uuid> --role pdg            premier PDG
//   npm run admin:bootstrap -- --user <uuid> --role super_admin    super administrateur
//   npm run admin:bootstrap -- --user <uuid>                       inscription seule (rôle déjà attribué)
//   ... --reenroll                                                 remplace le second facteur du compte
//   ... --env-file <chemin>                                        charge des variables (ex. ../.env), répétable
//
// Connexion d'ADMINISTRATION : DATABASE_ADMIN_URL, sinon DATABASE_URL (DATABASE_SSL / PG_SSL_CA respectés).
// Le secret TOTP, l'URI otpauth:// et les 10 codes de secours s'affichent UNE seule fois, et seulement dans un
// terminal interactif (jamais redirigés vers un fichier ou un journal) ; une confirmation « OUI » est demandée.
import fs from "node:fs";
import os from "node:os";
import readline from "node:readline/promises";
import pg from "pg";
import { BOOTSTRAP_ROLES, BootstrapError, bootstrapAdmin, lookupAccount, type BootstrapRole } from "../trustedCore/bootstrap.js";
import { keyFilePath } from "../trustedCore/keyring.js";

interface Args {
  user?: string;
  role?: BootstrapRole;
  reenroll: boolean;
  envFiles: string[];
  help: boolean;
}

export function parseArgs(argv: string[]): Args | string {
  const out: Args = { reenroll: false, envFiles: [], help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => (i + 1 < argv.length ? argv[++i] : undefined);
    if (a === "--help" || a === "-h") out.help = true;
    else if (a === "--reenroll") out.reenroll = true;
    else if (a === "--user") out.user = next();
    else if (a === "--role") {
      const r = next();
      if (!r || !(BOOTSTRAP_ROLES as readonly string[]).includes(r)) return "--role : pdg ou super_admin";
      out.role = r as BootstrapRole;
    } else if (a === "--env-file") {
      const f = next();
      if (!f) return "--env-file : chemin attendu";
      out.envFiles.push(f);
    } else return `option inconnue : ${a}`;
  }
  return out;
}

const USAGE = `Usage : npm run admin:bootstrap -- --user <uuid> [--role pdg|super_admin] [--reenroll] [--env-file <chemin>]`;

function adminConnection(env: NodeJS.ProcessEnv): pg.ClientConfig {
  const url = (env.DATABASE_ADMIN_URL ?? "").trim() || (env.DATABASE_URL ?? "").trim();
  if (!url) throw new BootstrapError("DATABASE_ADMIN_URL (ou DATABASE_URL) requis : connexion d'administration de la base");
  const ssl = (env.DATABASE_SSL ?? "").toLowerCase() === "true";
  const ca = (env.PG_SSL_CA ?? "").trim();
  return { connectionString: url, ssl: ssl ? (ca ? { rejectUnauthorized: true, ca: fs.readFileSync(ca, "utf8") } : { rejectUnauthorized: false }) : undefined, connectionTimeoutMillis: 10_000 };
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  if (typeof args === "string") {
    console.error(`admin:bootstrap : ${args}\n${USAGE}`);
    return 2;
  }
  if (args.help || !args.user) {
    console.log(USAGE);
    return args.help ? 0 : 2;
  }
  // Secret affiché une seule fois : terminal interactif obligatoire (pas de redirection, pas d'agent).
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    console.error("admin:bootstrap : terminal interactif requis (le secret ne doit jamais aller dans un fichier ou un journal).");
    console.error("  Sous Git Bash : winpty npm run admin:bootstrap -- …  ; ou PowerShell / Invite de commandes.");
    return 2;
  }
  for (const f of args.envFiles) {
    try {
      process.loadEnvFile(f);
    } catch (e) {
      console.error(`admin:bootstrap : fichier d'environnement illisible « ${f} » (${(e as NodeJS.ErrnoException).code ?? "erreur"})`);
      return 2;
    }
  }
  const client = new pg.Client(adminConnection(process.env));
  await client.connect();
  try {
    const account = await lookupAccount(client, args.user);
    if (!account) {
      console.error(`admin:bootstrap : compte inconnu ${args.user} (auth.users)`);
      return 1;
    }
    const what = args.role ? `rôle ${args.role}` : "inscription du second facteur (rôle déjà attribué)";
    console.log(`Compte : ${account.email ?? "(sans e-mail)"} — ${account.id}`);
    console.log(`Action : ${what}${args.reenroll ? ", RÉINSCRIPTION (ancien secret, codes et sessions invalidés)" : ""}`);
    console.log(`Clé du Trusted Core : ${(process.env.SOULBAH_TRUSTED_CORE_KEY ?? "").trim() ? "variable SOULBAH_TRUSTED_CORE_KEY" : keyFilePath()}`);
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    const answer = (await rl.question("Tapez OUI pour confirmer : ")).trim();
    rl.close();
    if (answer !== "OUI") {
      console.log("Annulé : rien n'a été modifié.");
      return 1;
    }
    const r = await bootstrapAdmin(client, { userId: args.user, role: args.role, reenroll: args.reenroll, actor: `console:${os.hostname()}` });
    console.log("");
    if (r.key.created) console.log(`Clé du Trusted Core CRÉÉE : ${r.key.path} — ${r.key.permissions.detail}`);
    if (r.roleGranted) console.log(`Rôle attribué : ${r.role}`);
    if (r.revokedSessions) console.log(`Sessions d'administration révoquées : ${r.revokedSessions}`);
    console.log("");
    console.log("=== SECOND FACTEUR — affiché UNE SEULE FOIS, à ranger maintenant ===");
    console.log(`URI (application d'authentification) : ${r.otpauthUri}`);
    console.log(`Secret (saisie manuelle, base32)     : ${r.secretBase32.replace(/(.{4})/g, "$1 ").trim()}`);
    console.log("Codes de secours (usage unique) :");
    for (const c of r.recoveryCodes) console.log(`  ${c}`);
    console.log("=====================================================================");
    console.log("Ne les copiez dans aucun fichier du dépôt ni dans une conversation. Effacez ce terminal ensuite.");
    return 0;
  } catch (e) {
    if (e instanceof BootstrapError) {
      console.error(`admin:bootstrap : ${e.message}`);
      return 1;
    }
    throw e;
  } finally {
    await client.end().catch(() => {});
  }
}

const isMain = (() => {
  try {
    return process.argv[1] ? fs.realpathSync(process.argv[1]).replace(/\\/g, "/").includes("cli/adminBootstrap") : false;
  } catch {
    return false;
  }
})();
if (isMain) {
  main().then(
    (code) => process.exit(code),
    (e) => {
      console.error(`admin:bootstrap : échec — ${(e as Error).message}`);
      process.exit(1);
    },
  );
}
