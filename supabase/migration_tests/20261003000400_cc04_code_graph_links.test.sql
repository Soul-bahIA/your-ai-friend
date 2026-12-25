-- Test de 20261003000400_cc04_code_graph_links.sql (transaction annulée par le banc d'essai).
DO $$
DECLARE
  p uuid; repo uuid; f1 uuid; s_tab uuid; s_fn uuid; s_pol uuid; s_trg uuid; src uuid; sch uuid; t1 uuid; fn1 uuid; pol1 uuid; trg1 uuid;
  n integer;
BEGIN
  -- Forme des colonnes ajoutées
  PERFORM soulbah.assert_table_shape('soulbah.db_sources', '{"repository_id": "uuid", "migrations_path": "text"}');
  PERFORM soulbah.assert_table_shape('soulbah.db_tables', '{"definition_symbol_id": "uuid"}');
  PERFORM soulbah.assert_table_shape('soulbah.db_functions', '{"definition_symbol_id": "uuid"}');
  PERFORM soulbah.assert_table_shape('soulbah.db_policies', '{"definition_symbol_id": "uuid"}');
  PERFORM soulbah.assert_table_shape('soulbah.db_triggers', '{"definition_symbol_id": "uuid"}');
  PERFORM soulbah.assert_table_shape('soulbah.code_references', '{"target_kind": "text"}');

  SELECT id INTO p FROM soulbah.projects WHERE slug = '224connect';
  INSERT INTO soulbah.project_repositories (project_id, name, location) VALUES (p, 'repo-cc04', 'C:\tmp\cc04') RETURNING id INTO repo;
  INSERT INTO soulbah.code_files (project_id, repository_id, path, language) VALUES (p, repo, 'db/migrations/0001_init.sql', 'sql') RETURNING id INTO f1;
  INSERT INTO soulbah.code_symbols (project_id, file_id, kind, name, qualified_name, line_start) VALUES (p, f1, 'sql_table', 'posts', 'public.posts', 1) RETURNING id INTO s_tab;
  INSERT INTO soulbah.code_symbols (project_id, file_id, kind, name, qualified_name, line_start) VALUES (p, f1, 'sql_function', 'create_post', 'public.create_post', 10) RETURNING id INTO s_fn;
  INSERT INTO soulbah.code_symbols (project_id, file_id, kind, name, qualified_name, line_start) VALUES (p, f1, 'other', 'posts_read', 'public.posts:posts_read', 30) RETURNING id INTO s_pol;
  INSERT INTO soulbah.code_symbols (project_id, file_id, kind, name, qualified_name, line_start) VALUES (p, f1, 'other', 'posts_touch', 'public.posts:posts_touch', 40) RETURNING id INTO s_trg;

  -- Base décrite par un dossier de migrations : jamais de chaîne de connexion
  INSERT INTO soulbah.db_sources (project_id, name, kind, environment_name, repository_id, migrations_path)
  VALUES (p, 'cc04-base', 'supabase', 'LOCAL', repo, 'db/migrations') RETURNING id INTO src;
  BEGIN
    UPDATE soulbah.db_sources SET migrations_path = '' WHERE id = src;
    RAISE EXCEPTION 'chemin de migrations vide accepté';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  BEGIN
    UPDATE soulbah.db_sources SET repository_id = gen_random_uuid() WHERE id = src;
    RAISE EXCEPTION 'dépôt inexistant accepté';
  EXCEPTION WHEN foreign_key_violation THEN NULL;
  END;
  -- Base relevée dans un dépôt : aucune connexion possible
  BEGIN
    UPDATE soulbah.db_sources SET connection_ref = 'vault-secret' WHERE id = src;
    RAISE EXCEPTION 'connexion acceptée sur une base relevée dans un dépôt';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  BEGIN
    UPDATE soulbah.db_sources SET authorized = true WHERE id = src;
    RAISE EXCEPTION 'autorisation acceptée sur une base relevée dans un dépôt';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  BEGIN
    UPDATE soulbah.db_sources SET read_only = false WHERE id = src;
    RAISE EXCEPTION 'écriture acceptée sur une base relevée dans un dépôt';
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  INSERT INTO soulbah.db_schemas (source_id, name) VALUES (src, 'public') RETURNING id INTO sch;
  INSERT INTO soulbah.db_tables (schema_id, name, definition_symbol_id) VALUES (sch, 'posts', s_tab) RETURNING id INTO t1;
  INSERT INTO soulbah.db_functions (schema_id, name, args, definition_symbol_id) VALUES (sch, 'create_post', 'text', s_fn) RETURNING id INTO fn1;
  INSERT INTO soulbah.db_policies (table_id, name, command, definition_symbol_id) VALUES (t1, 'posts_read', 'SELECT', s_pol) RETURNING id INTO pol1;
  INSERT INTO soulbah.db_triggers (table_id, name, definition, function_name, definition_symbol_id) VALUES (t1, 'posts_touch', 'BEFORE UPDATE', 'public.touch', s_trg) RETURNING id INTO trg1;
  BEGIN
    UPDATE soulbah.db_tables SET definition_symbol_id = gen_random_uuid() WHERE id = t1;
    RAISE EXCEPTION 'symbole de définition inexistant accepté';
  EXCEPTION WHEN foreign_key_violation THEN NULL;
  END;

  -- Nature SQL d'une référence : fonction ou table seulement
  INSERT INTO soulbah.code_references (project_id, from_symbol_id, to_name, kind, line, target_kind) VALUES (p, s_fn, 'create_post', 'call', 1, 'sql_function');
  BEGIN
    INSERT INTO soulbah.code_references (project_id, from_symbol_id, to_name, kind, line, target_kind) VALUES (p, s_fn, 'x', 'call', 1, 'module');
    RAISE EXCEPTION 'target_kind inconnu accepté';
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  -- Symbole réécrit par l'indexation : le lien passe à NULL, la ligne reste
  DELETE FROM soulbah.code_symbols WHERE id IN (s_tab, s_fn, s_pol, s_trg);
  SELECT count(*) INTO n FROM soulbah.db_tables WHERE id = t1 AND definition_symbol_id IS NULL;
  IF n <> 1 THEN RAISE EXCEPTION 'db_tables : lien non remis à NULL'; END IF;
  SELECT count(*) INTO n FROM soulbah.db_functions WHERE id = fn1 AND definition_symbol_id IS NULL;
  IF n <> 1 THEN RAISE EXCEPTION 'db_functions : lien non remis à NULL'; END IF;
  SELECT count(*) INTO n FROM soulbah.db_policies WHERE id = pol1 AND definition_symbol_id IS NULL;
  IF n <> 1 THEN RAISE EXCEPTION 'db_policies : lien non remis à NULL'; END IF;
  SELECT count(*) INTO n FROM soulbah.db_triggers WHERE id = trg1 AND definition_symbol_id IS NULL;
  IF n <> 1 THEN RAISE EXCEPTION 'db_triggers : lien non remis à NULL'; END IF;

  -- Index présents
  SELECT count(*) INTO n FROM pg_indexes WHERE schemaname = 'soulbah' AND indexname IN (
    'idx_db_sources_repository', 'idx_db_tables_definition_symbol', 'idx_db_functions_definition_symbol',
    'idx_db_policies_definition_symbol', 'idx_db_triggers_definition_symbol');
  IF n <> 5 THEN RAISE EXCEPTION 'index du CC LOT 4 manquants (% sur 5)', n; END IF;

  -- Aucun droit client sur les tables touchées
  IF has_table_privilege('anon', 'soulbah.db_sources', 'SELECT') OR has_table_privilege('authenticated', 'soulbah.db_tables', 'SELECT') THEN
    RAISE EXCEPTION 'droit client sur les tables de l''architecture des bases';
  END IF;

  -- Dépôt supprimé (cas d'un dépôt jamais indexé) : sa base décrite part avec lui
  DELETE FROM soulbah.project_repositories WHERE id = repo;
  SELECT count(*) INTO n FROM soulbah.db_sources WHERE id = src;
  IF n <> 0 THEN RAISE EXCEPTION 'base décrite gardée après la suppression de son dépôt'; END IF;
END $$;
