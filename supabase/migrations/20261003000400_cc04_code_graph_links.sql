-- =============================================================================
-- CC LOT 4 — Code Knowledge Graph : liens entre l'architecture des bases (DB LOT 8, reconstruite depuis les
-- migrations des projets) et le code qui la définit.
-- soulbah:rollback=YES
-- soulbah:recovery=20261003000400_cc04_code_graph_links.down.sql (liens recalculés à la prochaine indexation du code)
-- soulbah:transaction=single
-- Dépend de : db02 (project_repositories), db08 (code_symbols, db_sources, db_tables, db_functions, db_policies,
-- db_triggers).
--
-- Ajoute seulement :
--  1. db_sources.repository_id + migrations_path : base décrite par le dossier de migrations d'un dépôt (lecture
--     des fichiers seulement : Soulbah ne se connecte jamais à la base du projet, connection_ref reste vide) ;
--  2. definition_symbol_id sur db_tables, db_functions, db_policies et db_triggers : l'instruction de migration
--     (symbole de l'index du code, CC LOT 3) qui définit l'état ACTUEL de l'objet — c'est par ce symbole que le
--     graphe relie une table ou une fonction SQL au code qui l'utilise (analyse d'impact) ;
--  3. code_references.target_kind : une référence vise une fonction SQL ou une table (appel RPC, « .from('t') », SQL
--     d'une chaîne) — une référence NON résolue de ce genre ne se confond pas avec un appel du code de même nom ;
--  4. garde-fou : une base relevée dans un dépôt (repository_id) n'a JAMAIS de connexion (connection_ref et
--     host_label vides, non autorisée, lecture seule).
-- ON DELETE SET NULL : un symbole réécrit par l'indexation (fichier modifié) est remplacé dans la même
-- transaction ; ON DELETE CASCADE pour le dépôt, comme code_files (un dépôt indexé s'archive, ne se supprime pas).
-- Idempotente et additive (docs/db/DB_MIGRATION_CONVENTIONS.md) ; aucune donnée transformée, aucun droit client.
-- =============================================================================

-- 1. Base décrite par un dossier de migrations ----------------------------------------------------------------------
ALTER TABLE soulbah.db_sources ADD COLUMN IF NOT EXISTS repository_id uuid;
ALTER TABLE soulbah.db_sources ADD COLUMN IF NOT EXISTS migrations_path text;
SELECT soulbah.assert_table_shape('soulbah.db_sources', '{"repository_id": "uuid", "migrations_path": "text"}');
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'db_sources_repository_id_fkey') THEN
    ALTER TABLE soulbah.db_sources ADD CONSTRAINT db_sources_repository_id_fkey
      FOREIGN KEY (repository_id) REFERENCES soulbah.project_repositories(id) ON DELETE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'db_sources_migrations_path_check') THEN
    ALTER TABLE soulbah.db_sources ADD CONSTRAINT db_sources_migrations_path_check
      CHECK (migrations_path IS NULL OR length(migrations_path) BETWEEN 1 AND 1000);
  END IF;
END $$;
CREATE INDEX IF NOT EXISTS idx_db_sources_repository ON soulbah.db_sources (repository_id);
COMMENT ON COLUMN soulbah.db_sources.migrations_path IS 'Dossier de migrations (relatif au dépôt) dont le schéma est rejoué ; la base elle-même n''est jamais contactée.';

-- 2. Instruction de migration qui définit l'état actuel de chaque objet -------------------------------------------
ALTER TABLE soulbah.db_tables ADD COLUMN IF NOT EXISTS definition_symbol_id uuid;
ALTER TABLE soulbah.db_functions ADD COLUMN IF NOT EXISTS definition_symbol_id uuid;
ALTER TABLE soulbah.db_policies ADD COLUMN IF NOT EXISTS definition_symbol_id uuid;
ALTER TABLE soulbah.db_triggers ADD COLUMN IF NOT EXISTS definition_symbol_id uuid;
SELECT soulbah.assert_table_shape('soulbah.db_tables', '{"definition_symbol_id": "uuid"}');
SELECT soulbah.assert_table_shape('soulbah.db_functions', '{"definition_symbol_id": "uuid"}');
SELECT soulbah.assert_table_shape('soulbah.db_policies', '{"definition_symbol_id": "uuid"}');
SELECT soulbah.assert_table_shape('soulbah.db_triggers', '{"definition_symbol_id": "uuid"}');
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['db_tables', 'db_functions', 'db_policies', 'db_triggers'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = t || '_definition_symbol_id_fkey') THEN
      EXECUTE format('ALTER TABLE soulbah.%I ADD CONSTRAINT %I FOREIGN KEY (definition_symbol_id) REFERENCES soulbah.code_symbols(id) ON DELETE SET NULL',
                     t, t || '_definition_symbol_id_fkey');
    END IF;
  END LOOP;
END $$;
CREATE INDEX IF NOT EXISTS idx_db_tables_definition_symbol ON soulbah.db_tables (definition_symbol_id);
CREATE INDEX IF NOT EXISTS idx_db_functions_definition_symbol ON soulbah.db_functions (definition_symbol_id);
CREATE INDEX IF NOT EXISTS idx_db_policies_definition_symbol ON soulbah.db_policies (definition_symbol_id);
CREATE INDEX IF NOT EXISTS idx_db_triggers_definition_symbol ON soulbah.db_triggers (definition_symbol_id);
COMMENT ON COLUMN soulbah.db_tables.definition_symbol_id IS 'Instruction de migration (symbole de l''index du code) qui définit l''état actuel de la table ou de la vue.';
COMMENT ON COLUMN soulbah.db_functions.definition_symbol_id IS 'Dernière définition (CREATE [OR REPLACE] FUNCTION) dans les migrations : son corps donne les tables lues et écrites.';
COMMENT ON COLUMN soulbah.db_policies.definition_symbol_id IS 'Instruction CREATE POLICY en vigueur (ses expressions donnent les tables et fonctions dont la policy dépend).';
COMMENT ON COLUMN soulbah.db_triggers.definition_symbol_id IS 'Instruction CREATE TRIGGER en vigueur.';

-- 3. Nature SQL de la cible d'une référence ------------------------------------------------------------------------
ALTER TABLE soulbah.code_references ADD COLUMN IF NOT EXISTS target_kind text;
SELECT soulbah.assert_table_shape('soulbah.code_references', '{"target_kind": "text"}');
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'code_references_target_kind_check') THEN
    ALTER TABLE soulbah.code_references ADD CONSTRAINT code_references_target_kind_check
      CHECK (target_kind IS NULL OR target_kind IN ('sql_function', 'sql_table'));
  END IF;
END $$;
COMMENT ON COLUMN soulbah.code_references.target_kind IS 'Cible SQL (fonction appelée, table lue ou écrite) ; NULL pour une référence du code.';

-- 4. Base relevée dans un dépôt : jamais de connexion ----------------------------------------------------------------
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'db_sources_repository_never_connects') THEN
    ALTER TABLE soulbah.db_sources ADD CONSTRAINT db_sources_repository_never_connects
      CHECK (repository_id IS NULL OR (connection_ref IS NULL AND host_label IS NULL AND NOT authorized AND read_only));
  END IF;
END $$;
