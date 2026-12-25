-- =============================================================================
-- CC LOT 5 — UI / User Flow Intelligence : écrans, contrôles d'accès, appels d'API et navigation des frontends,
-- reliés au code (index CC LOT 3) et aux endpoints (graphe CC LOT 4).
-- soulbah:rollback=YES
-- soulbah:recovery=20261003000500_cc05_ui_flows.down.sql (données dérivées : recalculées à la prochaine indexation du code)
-- soulbah:transaction=single
-- Dépend de : db02 (project_repositories), db08 (ui_surfaces, ui_routes, ui_components, ui_actions, ui_api_links,
-- api_endpoints, code_files, code_symbols).
--
-- Ajoute seulement :
--  1. ui_surfaces.repository_id : interface relevée dans un dépôt indexé (donnée dérivée, retirée avec le dépôt) ;
--  2. ui_routes : écran (ui_components), fichier et ligne de déclaration, rôle (page / redirection), redirection,
--     contrôles d'accès relevés (gardes), mises en page parentes, chargement à la demande ;
--  3. ui_actions : navigation d'un écran vers une autre route (lien, « navigate »), symbole et ligne de la preuve,
--     chaîne d'appels depuis l'écran ; une seule navigation par couple (écran, route visée) ;
--  4. ui_api_links : appel qui prouve le lien écran → endpoint (symbole, ligne, méthode, qualité de la
--     correspondance, chaîne d'appels depuis l'écran) ;
--  5. ui_api_calls (nouvelle) : chaque chemin appelé par un frontend (API ou navigation), relié à l'endpoint ou à la
--     route visée — un appel d'API sans endpoint connu reste visible (zone inconnue) ;
--  6. ui_components_unique : (interface, nom, fichier) unique seulement pour un fichier connu — deux composants
--     homonymes (« Layout », « Component ») dont les fichiers disparaissent ensemble deviennent deux (interface, nom,
--     NULL) par le SET NULL du DB LOT 8 ; l'ancienne contrainte (NULLS NOT DISTINCT) faisait alors échouer la
--     suppression des fichiers, donc toute indexation suivante. Les lignes sans fichier sont retirées par l'indexation.
-- Toutes ces lignes sont DÉRIVÉES de l'index du code : écrites par l'indexation (par écarts, une réindexation sans
-- changement n'écrit rien), jamais saisies. ON DELETE CASCADE vers les symboles et les fichiers : un symbole réécrit
-- par l'indexation est recalculé dans la même transaction.
-- Idempotente et additive (docs/db/DB_MIGRATION_CONVENTIONS.md) ; aucune donnée transformée, aucun droit client.
-- =============================================================================

-- 1. Interface relevée dans un dépôt --------------------------------------------------------------------------------
ALTER TABLE soulbah.ui_surfaces ADD COLUMN IF NOT EXISTS repository_id uuid;
SELECT soulbah.assert_table_shape('soulbah.ui_surfaces', '{"repository_id": "uuid"}');
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ui_surfaces_repository_id_fkey') THEN
    ALTER TABLE soulbah.ui_surfaces ADD CONSTRAINT ui_surfaces_repository_id_fkey
      FOREIGN KEY (repository_id) REFERENCES soulbah.project_repositories(id) ON DELETE CASCADE;
  END IF;
END $$;
CREATE INDEX IF NOT EXISTS idx_ui_surfaces_repository ON soulbah.ui_surfaces (repository_id);
COMMENT ON COLUMN soulbah.ui_surfaces.repository_id IS 'Dépôt indexé dont l''interface est relevée (donnée dérivée de l''index du code).';

-- 1 bis. Composants homonymes sans fichier admis ---------------------------------------------------------------------
-- (Un ON DELETE CASCADE sur le fichier ne convient pas : supprimer un fichier qui porte une route ET son écran
-- mettrait la route à jour pendant que son écran est supprimé, et la clé étrangère de l'écran refuserait.)
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ui_components_unique' AND conrelid = 'soulbah.ui_components'::regclass
             AND pg_get_constraintdef(oid) ILIKE '%NULLS NOT DISTINCT%') THEN
    ALTER TABLE soulbah.ui_components DROP CONSTRAINT ui_components_unique;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ui_components_unique' AND conrelid = 'soulbah.ui_components'::regclass) THEN
    ALTER TABLE soulbah.ui_components ADD CONSTRAINT ui_components_unique UNIQUE (surface_id, name, file_id);
  END IF;
END $$;

-- 2. Routes : écran, déclaration, rôle, gardes -----------------------------------------------------------------------
ALTER TABLE soulbah.ui_routes ADD COLUMN IF NOT EXISTS screen_component_id uuid;
ALTER TABLE soulbah.ui_routes ADD COLUMN IF NOT EXISTS declared_file_id uuid;
ALTER TABLE soulbah.ui_routes ADD COLUMN IF NOT EXISTS declared_line integer;
ALTER TABLE soulbah.ui_routes ADD COLUMN IF NOT EXISTS role text NOT NULL DEFAULT 'page';
ALTER TABLE soulbah.ui_routes ADD COLUMN IF NOT EXISTS redirect_to text;
ALTER TABLE soulbah.ui_routes ADD COLUMN IF NOT EXISTS guards jsonb NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE soulbah.ui_routes ADD COLUMN IF NOT EXISTS layouts jsonb NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE soulbah.ui_routes ADD COLUMN IF NOT EXISTS lazy boolean NOT NULL DEFAULT false;
SELECT soulbah.assert_table_shape('soulbah.ui_routes', '{"screen_component_id": "uuid", "declared_file_id": "uuid", "declared_line": "integer", "role": "text", "redirect_to": "text", "guards": "jsonb", "layouts": "jsonb", "lazy": "boolean"}');
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ui_routes_screen_component_id_fkey') THEN
    ALTER TABLE soulbah.ui_routes ADD CONSTRAINT ui_routes_screen_component_id_fkey
      FOREIGN KEY (screen_component_id) REFERENCES soulbah.ui_components(id) ON DELETE SET NULL;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ui_routes_declared_file_id_fkey') THEN
    ALTER TABLE soulbah.ui_routes ADD CONSTRAINT ui_routes_declared_file_id_fkey
      FOREIGN KEY (declared_file_id) REFERENCES soulbah.code_files(id) ON DELETE SET NULL;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ui_routes_declared_line_positive') THEN
    ALTER TABLE soulbah.ui_routes ADD CONSTRAINT ui_routes_declared_line_positive CHECK (declared_line IS NULL OR declared_line >= 1);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ui_routes_role_check') THEN
    ALTER TABLE soulbah.ui_routes ADD CONSTRAINT ui_routes_role_check CHECK (role IN ('page', 'redirect'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ui_routes_redirect_to_length') THEN
    ALTER TABLE soulbah.ui_routes ADD CONSTRAINT ui_routes_redirect_to_length CHECK (redirect_to IS NULL OR length(redirect_to) BETWEEN 1 AND 500);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ui_routes_guards_array') THEN
    ALTER TABLE soulbah.ui_routes ADD CONSTRAINT ui_routes_guards_array CHECK (soulbah.is_json_array(guards));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ui_routes_layouts_array') THEN
    ALTER TABLE soulbah.ui_routes ADD CONSTRAINT ui_routes_layouts_array CHECK (soulbah.is_json_array(layouts));
  END IF;
END $$;
CREATE INDEX IF NOT EXISTS idx_ui_routes_screen_component ON soulbah.ui_routes (screen_component_id);
CREATE INDEX IF NOT EXISTS idx_ui_routes_declared_file ON soulbah.ui_routes (declared_file_id);
COMMENT ON COLUMN soulbah.ui_routes.screen_component_id IS 'Écran affiché par la route (composant résolu dans l''index du code).';
COMMENT ON COLUMN soulbah.ui_routes.role IS 'page : la route affiche un écran ; redirect : la route renvoie ailleurs (redirect_to).';
COMMENT ON COLUMN soulbah.ui_routes.guards IS 'Contrôles d''accès relevés (enveloppe de garde, permission littérale, condition) sur la route ou ses parents ; jamais devinés.';
COMMENT ON COLUMN soulbah.ui_routes.layouts IS 'Mises en page (routes parentes sans chemin) qui entourent l''écran.';

-- 3. Navigation d'un écran vers une autre route ----------------------------------------------------------------------
ALTER TABLE soulbah.ui_actions ADD COLUMN IF NOT EXISTS target_route_id uuid;
ALTER TABLE soulbah.ui_actions ADD COLUMN IF NOT EXISTS symbol_id uuid;
ALTER TABLE soulbah.ui_actions ADD COLUMN IF NOT EXISTS line integer;
ALTER TABLE soulbah.ui_actions ADD COLUMN IF NOT EXISTS via jsonb NOT NULL DEFAULT '[]'::jsonb;
SELECT soulbah.assert_table_shape('soulbah.ui_actions', '{"target_route_id": "uuid", "symbol_id": "uuid", "line": "integer", "via": "jsonb"}');
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ui_actions_target_route_id_fkey') THEN
    ALTER TABLE soulbah.ui_actions ADD CONSTRAINT ui_actions_target_route_id_fkey
      FOREIGN KEY (target_route_id) REFERENCES soulbah.ui_routes(id) ON DELETE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ui_actions_symbol_id_fkey') THEN
    ALTER TABLE soulbah.ui_actions ADD CONSTRAINT ui_actions_symbol_id_fkey
      FOREIGN KEY (symbol_id) REFERENCES soulbah.code_symbols(id) ON DELETE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ui_actions_line_positive') THEN
    ALTER TABLE soulbah.ui_actions ADD CONSTRAINT ui_actions_line_positive CHECK (line IS NULL OR line >= 1);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ui_actions_via_array') THEN
    ALTER TABLE soulbah.ui_actions ADD CONSTRAINT ui_actions_via_array CHECK (soulbah.is_json_array(via));
  END IF;
END $$;
CREATE UNIQUE INDEX IF NOT EXISTS ui_actions_navigation_unique ON soulbah.ui_actions (route_id, target_route_id) WHERE target_route_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_ui_actions_target_route ON soulbah.ui_actions (target_route_id);
CREATE INDEX IF NOT EXISTS idx_ui_actions_symbol ON soulbah.ui_actions (symbol_id);
COMMENT ON COLUMN soulbah.ui_actions.target_route_id IS 'Navigation : route visée par un lien ou un « navigate » de l''écran (route_id).';
COMMENT ON COLUMN soulbah.ui_actions.via IS 'Chaîne de symboles de l''écran jusqu''à l''appel (preuve), bornée.';

-- 4. Preuve des liens écran → endpoint -------------------------------------------------------------------------------
ALTER TABLE soulbah.ui_api_links ADD COLUMN IF NOT EXISTS call_symbol_id uuid;
ALTER TABLE soulbah.ui_api_links ADD COLUMN IF NOT EXISTS line integer;
ALTER TABLE soulbah.ui_api_links ADD COLUMN IF NOT EXISTS method text;
ALTER TABLE soulbah.ui_api_links ADD COLUMN IF NOT EXISTS match jsonb NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE soulbah.ui_api_links ADD COLUMN IF NOT EXISTS via jsonb NOT NULL DEFAULT '[]'::jsonb;
SELECT soulbah.assert_table_shape('soulbah.ui_api_links', '{"call_symbol_id": "uuid", "line": "integer", "method": "text", "match": "jsonb", "via": "jsonb"}');
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ui_api_links_call_symbol_id_fkey') THEN
    ALTER TABLE soulbah.ui_api_links ADD CONSTRAINT ui_api_links_call_symbol_id_fkey
      FOREIGN KEY (call_symbol_id) REFERENCES soulbah.code_symbols(id) ON DELETE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ui_api_links_line_positive') THEN
    ALTER TABLE soulbah.ui_api_links ADD CONSTRAINT ui_api_links_line_positive CHECK (line IS NULL OR line >= 1);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ui_api_links_method_format') THEN
    ALTER TABLE soulbah.ui_api_links ADD CONSTRAINT ui_api_links_method_format CHECK (method IS NULL OR method ~ '^[A-Z]{3,7}$');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ui_api_links_match_array') THEN
    ALTER TABLE soulbah.ui_api_links ADD CONSTRAINT ui_api_links_match_array CHECK (soulbah.is_json_array(match));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ui_api_links_via_array') THEN
    ALTER TABLE soulbah.ui_api_links ADD CONSTRAINT ui_api_links_via_array CHECK (soulbah.is_json_array(via));
  END IF;
END $$;
CREATE INDEX IF NOT EXISTS idx_ui_api_links_endpoint ON soulbah.ui_api_links (endpoint_id);
CREATE INDEX IF NOT EXISTS idx_ui_api_links_call_symbol ON soulbah.ui_api_links (call_symbol_id);
COMMENT ON COLUMN soulbah.ui_api_links.match IS 'Qualité de la correspondance chemin appelé ↔ endpoint : exact, param, suffix, proxy, ambiguous, method_assumed.';

-- 5. Chemins appelés par les frontends -------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS soulbah.ui_api_calls (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id       uuid NOT NULL REFERENCES soulbah.projects(id) ON DELETE CASCADE,
  surface_id       uuid REFERENCES soulbah.ui_surfaces(id) ON DELETE CASCADE,
  symbol_id        uuid NOT NULL REFERENCES soulbah.code_symbols(id) ON DELETE CASCADE,
  file_id          uuid NOT NULL REFERENCES soulbah.code_files(id) ON DELETE CASCADE,
  line             integer NOT NULL CONSTRAINT ui_api_calls_line_positive CHECK (line >= 1),
  kind             text NOT NULL CONSTRAINT ui_api_calls_kind_check CHECK (kind IN ('api', 'navigation')),
  callee           text NOT NULL CONSTRAINT ui_api_calls_callee_length CHECK (length(callee) BETWEEN 1 AND 200),
  method           text CONSTRAINT ui_api_calls_method_format CHECK (method IS NULL OR method ~ '^[A-Z]{3,7}$'),
  path_pattern     text NOT NULL CONSTRAINT ui_api_calls_path_length CHECK (length(path_pattern) BETWEEN 1 AND 300),
  endpoint_id      uuid REFERENCES soulbah.api_endpoints(id) ON DELETE CASCADE,
  target_route_id  uuid REFERENCES soulbah.ui_routes(id) ON DELETE CASCADE,
  match            jsonb NOT NULL DEFAULT '[]'::jsonb CONSTRAINT ui_api_calls_match_array CHECK (soulbah.is_json_array(match)),
  created_at       timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT ui_api_calls_target CHECK (NOT (endpoint_id IS NOT NULL AND target_route_id IS NOT NULL)),
  CONSTRAINT ui_api_calls_kind_target CHECK ((kind = 'api' AND target_route_id IS NULL) OR (kind = 'navigation' AND endpoint_id IS NULL)),
  CONSTRAINT ui_api_calls_unique UNIQUE NULLS NOT DISTINCT (symbol_id, line, kind, method, path_pattern, endpoint_id, target_route_id)
);
SELECT soulbah.assert_table_shape('soulbah.ui_api_calls', '{"project_id": "uuid", "surface_id": "uuid", "symbol_id": "uuid", "file_id": "uuid", "line": "integer", "kind": "text", "callee": "text", "method": "text", "path_pattern": "text", "endpoint_id": "uuid", "target_route_id": "uuid", "match": "jsonb"}');
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ui_api_calls_unique' AND conrelid = 'soulbah.ui_api_calls'::regclass) OR NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ui_api_calls_kind_target' AND conrelid = 'soulbah.ui_api_calls'::regclass) THEN
    RAISE EXCEPTION 'soulbah.ui_api_calls existe sans ses contraintes (unicité, cohérence) : table d''un essai interrompu à retirer avant d''appliquer cc05';
  END IF;
END $$;
ALTER TABLE soulbah.ui_api_calls ENABLE ROW LEVEL SECURITY;
COMMENT ON TABLE soulbah.ui_api_calls IS 'Chemins appelés par les frontends (appel d''API ou navigation), reliés à l''endpoint ou à la route visés ; un appel d''API sans endpoint connu est une zone inconnue. Dérivé de l''index du code.';
CREATE INDEX IF NOT EXISTS idx_ui_api_calls_project ON soulbah.ui_api_calls (project_id);
CREATE INDEX IF NOT EXISTS idx_ui_api_calls_surface ON soulbah.ui_api_calls (surface_id);
CREATE INDEX IF NOT EXISTS idx_ui_api_calls_symbol ON soulbah.ui_api_calls (symbol_id);
CREATE INDEX IF NOT EXISTS idx_ui_api_calls_file ON soulbah.ui_api_calls (file_id);
CREATE INDEX IF NOT EXISTS idx_ui_api_calls_endpoint ON soulbah.ui_api_calls (endpoint_id);
CREATE INDEX IF NOT EXISTS idx_ui_api_calls_target_route ON soulbah.ui_api_calls (target_route_id);
CREATE INDEX IF NOT EXISTS idx_ui_api_calls_unmatched ON soulbah.ui_api_calls (project_id) WHERE kind = 'api' AND endpoint_id IS NULL;

-- 6. Aucun droit client sur la table de ce lot (l'API passe par son propre rôle) ------------------------------------
DO $$
DECLARE r text;
BEGIN
  REVOKE ALL ON soulbah.ui_api_calls FROM PUBLIC;
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE ALL ON soulbah.ui_api_calls FROM %I', r);
    END IF;
  END LOOP;
END $$;
