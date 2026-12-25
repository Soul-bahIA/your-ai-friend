-- Retour arrière de 20261003000400_cc04_code_graph_links.sql : les liens base ↔ code disparaissent (recalculés à
-- la prochaine indexation du code si la migration est réappliquée) ; les tables du DB LOT 8 restent. Les bases
-- RELEVÉES dans un dépôt sont des données dérivées : supprimées AVANT que repository_id disparaisse (sinon elles
-- passeraient pour des bases déclarées à la main, visibles même quand leur dépôt n'est plus autorisé).
ALTER TABLE soulbah.db_sources DROP CONSTRAINT IF EXISTS db_sources_repository_never_connects;
ALTER TABLE soulbah.code_references DROP CONSTRAINT IF EXISTS code_references_target_kind_check;
ALTER TABLE soulbah.code_references DROP COLUMN IF EXISTS target_kind;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'soulbah' AND table_name = 'db_sources' AND column_name = 'repository_id') THEN
    DELETE FROM soulbah.db_sources WHERE repository_id IS NOT NULL;
  END IF;
END $$;
DROP INDEX IF EXISTS soulbah.idx_db_triggers_definition_symbol;
DROP INDEX IF EXISTS soulbah.idx_db_policies_definition_symbol;
DROP INDEX IF EXISTS soulbah.idx_db_functions_definition_symbol;
DROP INDEX IF EXISTS soulbah.idx_db_tables_definition_symbol;
ALTER TABLE soulbah.db_triggers DROP COLUMN IF EXISTS definition_symbol_id;
ALTER TABLE soulbah.db_policies DROP COLUMN IF EXISTS definition_symbol_id;
ALTER TABLE soulbah.db_functions DROP COLUMN IF EXISTS definition_symbol_id;
ALTER TABLE soulbah.db_tables DROP COLUMN IF EXISTS definition_symbol_id;
DROP INDEX IF EXISTS soulbah.idx_db_sources_repository;
ALTER TABLE soulbah.db_sources DROP CONSTRAINT IF EXISTS db_sources_migrations_path_check;
ALTER TABLE soulbah.db_sources DROP COLUMN IF EXISTS migrations_path;
ALTER TABLE soulbah.db_sources DROP COLUMN IF EXISTS repository_id;
