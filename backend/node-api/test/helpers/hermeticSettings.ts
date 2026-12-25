// V3 LOT 1 : configuration centrale hermétique pour tous les tests — ni variable SOULBAH_*
// de configuration héritée du shell, ni soulbah.config.json local à la racine du dépôt :
// l'exemple versionné (HYBRID, valeurs par défaut) est imposé. Un test qui veut un autre
// mode pose la variable puis appelle resetSettingsCache().
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ENV_KEYS } from "../../src/lib/soulbahSettings";

for (const k of Object.keys(ENV_KEYS)) delete process.env[k];
process.env.SOULBAH_CONFIG = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../../shared/config/soulbah.config.example.json");

// CC LOT 3 : les tests d'intégration ne tournent JAMAIS sur la base de l'application. Ils créent, modifient et
// archivent des projets réels (« 224connect », « soulbah ») : sur la base de dev, ils effaceraient l'index et la
// fiche du vrai projet. TEST_DATABASE_URL doit désigner une base jetable DISTINCTE de DATABASE_URL (en local :
// « bash scripts/dev_db/dev_db.sh test », base soulbah_test ; en CI : un Postgres neuf, sans DATABASE_URL).
function databaseOf(url: string): string | null {
  try {
    const u = new URL(url);
    const host = u.hostname === "localhost" || u.hostname === "::1" || u.hostname === "[::1]" ? "127.0.0.1" : u.hostname.toLowerCase();
    return `${host}:${u.port || "5432"}${decodeURIComponent(u.pathname) || "/"}`;
  } catch {
    return null;
  }
}
const testDb = databaseOf((process.env.TEST_DATABASE_URL ?? "").trim());
const appDb = databaseOf((process.env.DATABASE_URL ?? "").trim());
if (testDb && appDb && testDb === appDb) {
  delete process.env.TEST_DATABASE_URL;
  console.warn(`TEST_DATABASE_URL désigne la base de l'application (${appDb}) : tests d'intégration IGNORÉS. Utilisez « bash scripts/dev_db/dev_db.sh test ».`);
}
