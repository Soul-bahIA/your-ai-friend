-- Retour arrière de 20261003000500_cc05_ui_flows.sql : les écrans, gardes, navigations et appels relevés
-- disparaissent (données dérivées, recalculées à la prochaine indexation du code si la migration est réappliquée) ;
-- les tables du DB LOT 8 restent. Les interfaces RELEVÉES dans un dépôt sont supprimées AVANT que repository_id
-- disparaisse (sinon elles passeraient pour des interfaces déclarées à la main) ; leurs routes, composants, actions
-- et liens partent avec elles (ON DELETE CASCADE du DB LOT 8).
DROP TABLE IF EXISTS soulbah.ui_api_calls;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'soulbah' AND table_name = 'ui_surfaces' AND column_name = 'repository_id') THEN
    DELETE FROM soulbah.ui_surfaces WHERE repository_id IS NOT NULL;
  END IF;
END $$;

DROP INDEX IF EXISTS soulbah.idx_ui_api_links_call_symbol;
DROP INDEX IF EXISTS soulbah.idx_ui_api_links_endpoint;
ALTER TABLE soulbah.ui_api_links DROP CONSTRAINT IF EXISTS ui_api_links_via_array;
ALTER TABLE soulbah.ui_api_links DROP CONSTRAINT IF EXISTS ui_api_links_match_array;
ALTER TABLE soulbah.ui_api_links DROP CONSTRAINT IF EXISTS ui_api_links_method_format;
ALTER TABLE soulbah.ui_api_links DROP CONSTRAINT IF EXISTS ui_api_links_line_positive;
ALTER TABLE soulbah.ui_api_links DROP CONSTRAINT IF EXISTS ui_api_links_call_symbol_id_fkey;
ALTER TABLE soulbah.ui_api_links DROP COLUMN IF EXISTS via;
ALTER TABLE soulbah.ui_api_links DROP COLUMN IF EXISTS match;
ALTER TABLE soulbah.ui_api_links DROP COLUMN IF EXISTS method;
ALTER TABLE soulbah.ui_api_links DROP COLUMN IF EXISTS line;
ALTER TABLE soulbah.ui_api_links DROP COLUMN IF EXISTS call_symbol_id;

DROP INDEX IF EXISTS soulbah.idx_ui_actions_symbol;
DROP INDEX IF EXISTS soulbah.idx_ui_actions_target_route;
DROP INDEX IF EXISTS soulbah.ui_actions_navigation_unique;
ALTER TABLE soulbah.ui_actions DROP CONSTRAINT IF EXISTS ui_actions_via_array;
ALTER TABLE soulbah.ui_actions DROP CONSTRAINT IF EXISTS ui_actions_line_positive;
ALTER TABLE soulbah.ui_actions DROP CONSTRAINT IF EXISTS ui_actions_symbol_id_fkey;
ALTER TABLE soulbah.ui_actions DROP CONSTRAINT IF EXISTS ui_actions_target_route_id_fkey;
DO $$
BEGIN
  -- Navigations relevées (dérivées) : retirées avant leurs colonnes.
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'soulbah' AND table_name = 'ui_actions' AND column_name = 'target_route_id') THEN
    DELETE FROM soulbah.ui_actions WHERE target_route_id IS NOT NULL OR symbol_id IS NOT NULL;
  END IF;
END $$;
ALTER TABLE soulbah.ui_actions DROP COLUMN IF EXISTS via;
ALTER TABLE soulbah.ui_actions DROP COLUMN IF EXISTS line;
ALTER TABLE soulbah.ui_actions DROP COLUMN IF EXISTS symbol_id;
ALTER TABLE soulbah.ui_actions DROP COLUMN IF EXISTS target_route_id;

DROP INDEX IF EXISTS soulbah.idx_ui_routes_declared_file;
DROP INDEX IF EXISTS soulbah.idx_ui_routes_screen_component;
ALTER TABLE soulbah.ui_routes DROP CONSTRAINT IF EXISTS ui_routes_layouts_array;
ALTER TABLE soulbah.ui_routes DROP CONSTRAINT IF EXISTS ui_routes_guards_array;
ALTER TABLE soulbah.ui_routes DROP CONSTRAINT IF EXISTS ui_routes_redirect_to_length;
ALTER TABLE soulbah.ui_routes DROP CONSTRAINT IF EXISTS ui_routes_role_check;
ALTER TABLE soulbah.ui_routes DROP CONSTRAINT IF EXISTS ui_routes_declared_line_positive;
ALTER TABLE soulbah.ui_routes DROP CONSTRAINT IF EXISTS ui_routes_declared_file_id_fkey;
ALTER TABLE soulbah.ui_routes DROP CONSTRAINT IF EXISTS ui_routes_screen_component_id_fkey;
ALTER TABLE soulbah.ui_routes DROP COLUMN IF EXISTS lazy;
ALTER TABLE soulbah.ui_routes DROP COLUMN IF EXISTS layouts;
ALTER TABLE soulbah.ui_routes DROP COLUMN IF EXISTS guards;
ALTER TABLE soulbah.ui_routes DROP COLUMN IF EXISTS redirect_to;
ALTER TABLE soulbah.ui_routes DROP COLUMN IF EXISTS role;
ALTER TABLE soulbah.ui_routes DROP COLUMN IF EXISTS declared_line;
ALTER TABLE soulbah.ui_routes DROP COLUMN IF EXISTS declared_file_id;
ALTER TABLE soulbah.ui_routes DROP COLUMN IF EXISTS screen_component_id;

DROP INDEX IF EXISTS soulbah.idx_ui_surfaces_repository;
ALTER TABLE soulbah.ui_surfaces DROP CONSTRAINT IF EXISTS ui_surfaces_repository_id_fkey;
ALTER TABLE soulbah.ui_surfaces DROP COLUMN IF EXISTS repository_id;

-- Composants : retour à l'unicité du DB LOT 8 (NULLS NOT DISTINCT) ; homonymes sans fichier dédoublonnés d'abord.
DELETE FROM soulbah.ui_components a USING soulbah.ui_components b
 WHERE a.file_id IS NULL AND b.file_id IS NULL AND a.surface_id = b.surface_id AND a.name = b.name AND a.id > b.id;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ui_components_unique' AND conrelid = 'soulbah.ui_components'::regclass
             AND pg_get_constraintdef(oid) NOT ILIKE '%NULLS NOT DISTINCT%') THEN
    ALTER TABLE soulbah.ui_components DROP CONSTRAINT ui_components_unique;
    ALTER TABLE soulbah.ui_components ADD CONSTRAINT ui_components_unique UNIQUE NULLS NOT DISTINCT (surface_id, name, file_id);
  END IF;
END $$;
