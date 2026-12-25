-- Test de 20261003000500_cc05_ui_flows.sql (transaction annulée par le banc d'essai).
DO $$
DECLARE
  p uuid; repo uuid; f_app uuid; f_page uuid; f_api uuid; s_page uuid; s_hook uuid; s_handler uuid;
  surf uuid; comp uuid; r1 uuid; r2 uuid; svc uuid; ep uuid; a1 uuid; c1 uuid; l1 uuid;
  n integer;
BEGIN
  -- Forme des colonnes ajoutées
  PERFORM soulbah.assert_table_shape('soulbah.ui_surfaces', '{"repository_id": "uuid"}');
  PERFORM soulbah.assert_table_shape('soulbah.ui_routes', '{"screen_component_id": "uuid", "declared_file_id": "uuid", "declared_line": "integer", "role": "text", "redirect_to": "text", "guards": "jsonb", "layouts": "jsonb", "lazy": "boolean"}');
  PERFORM soulbah.assert_table_shape('soulbah.ui_actions', '{"target_route_id": "uuid", "symbol_id": "uuid", "line": "integer", "via": "jsonb"}');
  PERFORM soulbah.assert_table_shape('soulbah.ui_api_links', '{"call_symbol_id": "uuid", "line": "integer", "method": "text", "match": "jsonb", "via": "jsonb"}');
  PERFORM soulbah.assert_table_shape('soulbah.ui_api_calls', '{"project_id": "uuid", "surface_id": "uuid", "symbol_id": "uuid", "file_id": "uuid", "line": "integer", "kind": "text", "callee": "text", "method": "text", "path_pattern": "text", "endpoint_id": "uuid", "target_route_id": "uuid", "match": "jsonb"}');
  SELECT count(*) INTO n FROM pg_class c JOIN pg_namespace ns ON ns.oid = c.relnamespace WHERE ns.nspname = 'soulbah' AND c.relname = 'ui_api_calls' AND c.relrowsecurity;
  IF n <> 1 THEN RAISE EXCEPTION 'RLS non activée sur ui_api_calls'; END IF;

  SELECT id INTO p FROM soulbah.projects WHERE slug = '224connect';
  INSERT INTO soulbah.project_repositories (project_id, name, location) VALUES (p, 'repo-cc05', 'C:\tmp\cc05') RETURNING id INTO repo;
  INSERT INTO soulbah.code_files (project_id, repository_id, path, language) VALUES (p, repo, 'web/src/App.tsx', 'tsx') RETURNING id INTO f_app;
  INSERT INTO soulbah.code_files (project_id, repository_id, path, language) VALUES (p, repo, 'web/src/pages/NotesPage.tsx', 'tsx') RETURNING id INTO f_page;
  INSERT INTO soulbah.code_files (project_id, repository_id, path, language) VALUES (p, repo, 'api/src/notes.ts', 'typescript') RETURNING id INTO f_api;
  INSERT INTO soulbah.code_symbols (project_id, file_id, kind, name, qualified_name, line_start) VALUES (p, f_page, 'component', 'NotesPage', 'NotesPage', 3) RETURNING id INTO s_page;
  INSERT INTO soulbah.code_symbols (project_id, file_id, kind, name, qualified_name, line_start) VALUES (p, f_page, 'function', 'useNotes', 'useNotes', 20) RETURNING id INTO s_hook;
  INSERT INTO soulbah.code_symbols (project_id, file_id, kind, name, qualified_name, line_start) VALUES (p, f_api, 'route_handler', 'GET /v1/notes', 'GET /v1/notes', 5) RETURNING id INTO s_handler;

  -- Interface relevée dans un dépôt ; écran ; routes
  INSERT INTO soulbah.ui_surfaces (project_id, name, kind, repository_id) VALUES (p, 'cc05-web', 'web', repo) RETURNING id INTO surf;
  BEGIN
    UPDATE soulbah.ui_surfaces SET repository_id = gen_random_uuid() WHERE id = surf;
    RAISE EXCEPTION 'dépôt inexistant accepté';
  EXCEPTION WHEN foreign_key_violation THEN NULL;
  END;
  INSERT INTO soulbah.ui_components (surface_id, name, kind, file_id, symbol_id) VALUES (surf, 'NotesPage', 'page', f_page, s_page) RETURNING id INTO comp;
  INSERT INTO soulbah.ui_routes (surface_id, path, name, file_id, screen_component_id, declared_file_id, declared_line, guards, layouts, auth_required, roles_required)
  VALUES (surf, '/notes', 'NotesPage', f_page, comp, f_app, 12, '[{"name": "Permit", "values": ["notes.read"]}]', '["Layout"]', true, '["notes.read"]') RETURNING id INTO r1;
  SELECT count(*) INTO n FROM soulbah.ui_routes WHERE id = r1 AND role = 'page' AND NOT lazy;
  IF n <> 1 THEN RAISE EXCEPTION 'valeurs par défaut de la route inattendues'; END IF;
  INSERT INTO soulbah.ui_routes (surface_id, path, role, redirect_to, declared_file_id, declared_line) VALUES (surf, '/old', 'redirect', '/notes', f_app, 14) RETURNING id INTO r2;
  BEGIN
    UPDATE soulbah.ui_routes SET role = 'layout' WHERE id = r1;
    RAISE EXCEPTION 'rôle inconnu accepté';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  BEGIN
    UPDATE soulbah.ui_routes SET declared_line = 0 WHERE id = r1;
    RAISE EXCEPTION 'ligne nulle acceptée';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  BEGIN
    UPDATE soulbah.ui_routes SET guards = '{"name": "x"}' WHERE id = r1;
    RAISE EXCEPTION 'gardes hors tableau acceptées';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  BEGIN
    UPDATE soulbah.ui_routes SET redirect_to = '' WHERE id = r2;
    RAISE EXCEPTION 'redirection vide acceptée';
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  -- Navigation écran → route : une seule par couple
  INSERT INTO soulbah.ui_actions (route_id, name, kind, target_route_id, symbol_id, line, via) VALUES (r2, '/notes', 'link', r1, s_page, 8, jsonb_build_array(s_page)) RETURNING id INTO a1;
  BEGIN
    INSERT INTO soulbah.ui_actions (route_id, name, kind, target_route_id, symbol_id, line) VALUES (r2, '/notes', 'link', r1, s_hook, 9);
    RAISE EXCEPTION 'navigation en double acceptée';
  EXCEPTION WHEN unique_violation THEN NULL;
  END;
  BEGIN
    UPDATE soulbah.ui_actions SET via = '{}' WHERE id = a1;
    RAISE EXCEPTION 'chaîne hors tableau acceptée';
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  -- Endpoint, appel du frontend, lien écran → endpoint
  INSERT INTO soulbah.api_services (project_id, name, kind) VALUES (p, 'cc05-api', 'rest') RETURNING id INTO svc;
  INSERT INTO soulbah.api_endpoints (service_id, method, path, handler_symbol_id) VALUES (svc, 'GET', '/v1/notes', s_handler) RETURNING id INTO ep;
  INSERT INTO soulbah.ui_api_calls (project_id, surface_id, symbol_id, file_id, line, kind, callee, method, path_pattern, endpoint_id, match)
  VALUES (p, surf, s_hook, f_page, 21, 'api', 'call', 'GET', '/v1/notes', ep, '["exact"]') RETURNING id INTO c1;
  -- Appel d'API sans endpoint connu : gardé (zone inconnue)
  INSERT INTO soulbah.ui_api_calls (project_id, surface_id, symbol_id, file_id, line, kind, callee, method, path_pattern, match)
  VALUES (p, surf, s_hook, f_page, 22, 'api', 'call', NULL, '/v1/unknown', '["unmatched"]');
  BEGIN
    INSERT INTO soulbah.ui_api_calls (project_id, surface_id, symbol_id, file_id, line, kind, callee, method, path_pattern, endpoint_id)
    VALUES (p, surf, s_hook, f_page, 21, 'api', 'call', 'GET', '/v1/notes', ep);
    RAISE EXCEPTION 'appel en double accepté';
  EXCEPTION WHEN unique_violation THEN NULL;
  END;
  BEGIN
    INSERT INTO soulbah.ui_api_calls (project_id, symbol_id, file_id, line, kind, callee, path_pattern, target_route_id)
    VALUES (p, s_hook, f_page, 23, 'api', 'call', '/notes', r1);
    RAISE EXCEPTION 'appel d''API vers une route accepté';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  BEGIN
    INSERT INTO soulbah.ui_api_calls (project_id, symbol_id, file_id, line, kind, callee, path_pattern, endpoint_id)
    VALUES (p, s_hook, f_page, 24, 'navigation', 'navigate', '/v1/notes', ep);
    RAISE EXCEPTION 'navigation vers un endpoint acceptée';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  BEGIN
    INSERT INTO soulbah.ui_api_calls (project_id, symbol_id, file_id, line, kind, callee, method, path_pattern)
    VALUES (p, s_hook, f_page, 25, 'api', 'call', 'post', '/v1/notes');
    RAISE EXCEPTION 'méthode en minuscules acceptée';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  BEGIN
    INSERT INTO soulbah.ui_api_calls (project_id, symbol_id, file_id, line, kind, callee, path_pattern)
    VALUES (p, s_hook, f_page, 26, 'websocket', 'call', '/v1/notes');
    RAISE EXCEPTION 'genre d''appel inconnu accepté';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  INSERT INTO soulbah.ui_api_links (endpoint_id, route_id, call_symbol_id, line, method, match, via)
  VALUES (ep, r1, s_hook, 21, 'GET', '["exact"]', jsonb_build_array(s_page, s_hook)) RETURNING id INTO l1;
  BEGIN
    UPDATE soulbah.ui_api_links SET method = 'get' WHERE id = l1;
    RAISE EXCEPTION 'méthode de lien en minuscules acceptée';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  BEGIN
    UPDATE soulbah.ui_api_links SET match = '"exact"' WHERE id = l1;
    RAISE EXCEPTION 'qualité hors tableau acceptée';
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  -- Symbole réécrit par l'indexation : ses appels, navigations et liens disparaissent avec lui
  DELETE FROM soulbah.code_symbols WHERE id = s_hook;
  SELECT count(*) INTO n FROM soulbah.ui_api_calls WHERE symbol_id = s_hook;
  IF n <> 0 THEN RAISE EXCEPTION 'appels orphelins après suppression du symbole : %', n; END IF;
  SELECT count(*) INTO n FROM soulbah.ui_api_links WHERE id = l1;
  IF n <> 0 THEN RAISE EXCEPTION 'lien orphelin après suppression du symbole'; END IF;
  -- Composant d'écran supprimé : la route reste, sans écran
  DELETE FROM soulbah.ui_components WHERE id = comp;
  SELECT count(*) INTO n FROM soulbah.ui_routes WHERE id = r1 AND screen_component_id IS NULL;
  IF n <> 1 THEN RAISE EXCEPTION 'route perdue avec son composant d''écran'; END IF;
  -- Route visée supprimée : la navigation part avec elle
  DELETE FROM soulbah.ui_routes WHERE id = r1;
  SELECT count(*) INTO n FROM soulbah.ui_actions WHERE id = a1;
  IF n <> 0 THEN RAISE EXCEPTION 'navigation orpheline après suppression de la route visée'; END IF;
  -- Dépôt supprimé : son interface (dérivée) part avec lui
  DELETE FROM soulbah.code_symbols WHERE file_id IN (f_app, f_page, f_api);
  DELETE FROM soulbah.code_files WHERE repository_id = repo;
  DELETE FROM soulbah.project_repositories WHERE id = repo;
  SELECT count(*) INTO n FROM soulbah.ui_surfaces WHERE id = surf;
  IF n <> 0 THEN RAISE EXCEPTION 'interface orpheline après suppression du dépôt'; END IF;
END $$;

-- Aucun droit client sur la nouvelle table
DO $$
DECLARE r text;
BEGIN
  IF has_table_privilege('public', 'soulbah.ui_api_calls', 'SELECT') THEN RAISE EXCEPTION 'ui_api_calls lisible par PUBLIC'; END IF;
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) AND (has_table_privilege(r, 'soulbah.ui_api_calls', 'SELECT') OR has_table_privilege(r, 'soulbah.ui_api_calls', 'INSERT') OR has_table_privilege(r, 'soulbah.ui_api_calls', 'TRUNCATE')) THEN
      RAISE EXCEPTION 'ui_api_calls accessible au rôle client %', r;
    END IF;
  END LOOP;
END $$;

-- Deux composants homonymes d'une interface, dans deux fichiers supprimés ensemble : la suppression passe (deux
-- lignes (interface, nom, NULL) admises, retirées ensuite par l'indexation) ; un fichier qui porte une route ET son
-- écran se supprime aussi.
DO $$
DECLARE p uuid; repo uuid; f1 uuid; f2 uuid; surf uuid; comp uuid; n integer;
BEGIN
  SELECT id INTO p FROM soulbah.projects WHERE slug = '224connect';
  INSERT INTO soulbah.project_repositories (project_id, name, location) VALUES (p, 'repo-cc05-h', 'C:\tmp\cc05h') RETURNING id INTO repo;
  INSERT INTO soulbah.code_files (project_id, repository_id, path, language) VALUES (p, repo, 'web/a/Layout.tsx', 'tsx') RETURNING id INTO f1;
  INSERT INTO soulbah.code_files (project_id, repository_id, path, language) VALUES (p, repo, 'web/b/Layout.tsx', 'tsx') RETURNING id INTO f2;
  INSERT INTO soulbah.ui_surfaces (project_id, name, kind, repository_id) VALUES (p, 'web', 'web', repo) RETURNING id INTO surf;
  INSERT INTO soulbah.ui_components (surface_id, name, kind, file_id) VALUES (surf, 'Layout', 'layout', f1) RETURNING id INTO comp;
  INSERT INTO soulbah.ui_components (surface_id, name, kind, file_id) VALUES (surf, 'Layout', 'layout', f2);
  INSERT INTO soulbah.ui_routes (surface_id, path, name, file_id, screen_component_id, declared_file_id, declared_line)
    VALUES (surf, '/a', 'Layout', f1, comp, f1, 3);
  DELETE FROM soulbah.code_files WHERE id IN (f1, f2);
  SELECT count(*) INTO n FROM soulbah.ui_components WHERE surface_id = surf AND file_id IS NULL;
  IF n <> 2 THEN RAISE EXCEPTION 'composants homonymes : % ligne(s) sans fichier, 2 attendues', n; END IF;
  SELECT count(*) INTO n FROM soulbah.ui_routes WHERE surface_id = surf AND file_id IS NULL AND declared_file_id IS NULL AND screen_component_id IS NOT NULL;
  IF n <> 1 THEN RAISE EXCEPTION 'route d''un fichier supprimé : état inattendu'; END IF;
  -- La même ligne (interface, nom, fichier connu) reste unique.
  INSERT INTO soulbah.code_files (project_id, repository_id, path, language) VALUES (p, repo, 'web/c/Layout.tsx', 'tsx') RETURNING id INTO f1;
  INSERT INTO soulbah.ui_components (surface_id, name, kind, file_id) VALUES (surf, 'Layout', 'layout', f1);
  BEGIN
    INSERT INTO soulbah.ui_components (surface_id, name, kind, file_id) VALUES (surf, 'Layout', 'layout', f1);
    RAISE EXCEPTION 'doublon (interface, nom, fichier) accepté';
  EXCEPTION WHEN unique_violation THEN NULL;
  END;
END $$;
