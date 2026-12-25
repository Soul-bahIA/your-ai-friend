-- Test de 20261003000100_cc01_trusted_core_identity.sql (transaction annulée par le banc d'essai).
DO $$
DECLARE
  r text;
  u_pdg uuid := '00000000-0000-4000-8000-0000000cc001';
  u_admin uuid := '00000000-0000-4000-8000-0000000cc002';
  agent_id uuid := '00000000-0000-4000-8000-0000000cc003';
  role_pdg uuid;
  role_admin uuid;
  role_user uuid;
  n integer;
BEGIN
  -- Forme des tables
  PERFORM soulbah.assert_table_shape('soulbah.admin_credentials', '{"user_id": "uuid", "totp_secret_enc": "text", "totp_last_step": "bigint", "failed_attempts": "integer", "recovery_code_hashes": "jsonb"}');
  PERFORM soulbah.assert_table_shape('soulbah.admin_sessions', '{"token_hash": "text", "user_id": "uuid", "expires_at": "timestamp with time zone", "step_up_at": "timestamp with time zone"}');

  INSERT INTO auth.users (id, email) VALUES (u_pdg, 'pdg-cc01@test.invalid'), (u_admin, 'admin-cc01@test.invalid');
  SELECT id INTO role_pdg FROM soulbah.roles WHERE name = 'pdg';
  SELECT id INTO role_admin FROM soulbah.roles WHERE name = 'admin';
  SELECT id INTO role_user FROM soulbah.roles WHERE name = 'user';

  -- Second facteur : format du secret chiffré, bornes, codes de secours en tableau
  INSERT INTO soulbah.admin_credentials (user_id, totp_secret_enc, key_id, enrolled_by)
  VALUES (u_pdg, 'v1.AAAAAAAAAAAAAAAA.BBBBBBBBBBBBBBBBBBBBBB.CCCCCCCCCCCCCCCCCCCCCCCCCCC', '0123456789abcdef', 'console:test');
  BEGIN
    INSERT INTO soulbah.admin_credentials (user_id, totp_secret_enc, key_id, enrolled_by)
    VALUES (u_admin, 'JBSWY3DPEHPK3PXP', '0123456789abcdef', 'console:test');
    RAISE EXCEPTION 'secret TOTP en clair accepté';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  BEGIN
    UPDATE soulbah.admin_credentials SET recovery_code_hashes = '{"a": 1}'::jsonb WHERE user_id = u_pdg;
    RAISE EXCEPTION 'codes de secours hors tableau acceptés';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  BEGIN
    UPDATE soulbah.admin_credentials SET failed_attempts = -1 WHERE user_id = u_pdg;
    RAISE EXCEPTION 'compteur d''échecs négatif accepté';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  UPDATE soulbah.admin_credentials SET totp_last_step = 59000000, failed_attempts = 2 WHERE user_id = u_pdg;

  -- Sessions : empreinte hexadécimale unique, expiration après la création
  INSERT INTO soulbah.admin_sessions (token_hash, user_id, expires_at) VALUES (repeat('a', 64), u_pdg, now() + interval '1 hour');
  BEGIN
    INSERT INTO soulbah.admin_sessions (token_hash, user_id, expires_at) VALUES (repeat('a', 64), u_pdg, now() + interval '1 hour');
    RAISE EXCEPTION 'empreinte de jeton en double acceptée';
  EXCEPTION WHEN unique_violation THEN NULL;
  END;
  BEGIN
    INSERT INTO soulbah.admin_sessions (token_hash, user_id, expires_at) VALUES ('sbadm_en_clair', u_pdg, now() + interval '1 hour');
    RAISE EXCEPTION 'jeton en clair accepté';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  BEGIN
    INSERT INTO soulbah.admin_sessions (token_hash, user_id, created_at, expires_at) VALUES (repeat('b', 64), u_pdg, now(), now() - interval '1 second');
    RAISE EXCEPTION 'session expirée avant sa création acceptée';
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  -- Garde des rôles : rôle d'administration refusé hors Trusted Core
  PERFORM set_config('soulbah.trusted_core', '', true);
  BEGIN
    INSERT INTO soulbah.principal_roles (principal_type, principal_id, role_id) VALUES ('user', u_pdg, role_pdg);
    RAISE EXCEPTION 'rôle pdg attribué hors du chemin habilité';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  -- Le rôle « user » (rang 10) reste libre
  INSERT INTO soulbah.principal_roles (principal_type, principal_id, role_id) VALUES ('user', u_admin, role_user);
  -- Chemin habilité : accepté
  PERFORM set_config('soulbah.trusted_core', 'unlocked', true);
  INSERT INTO soulbah.principal_roles (principal_type, principal_id, role_id) VALUES ('user', u_pdg, role_pdg);
  INSERT INTO soulbah.principal_roles (principal_type, principal_id, role_id) VALUES ('user', u_admin, role_admin);
  -- Jamais pour un agent, même Trusted Core déverrouillé
  BEGIN
    INSERT INTO soulbah.principal_roles (principal_type, principal_id, role_id) VALUES ('agent', agent_id, role_admin);
    RAISE EXCEPTION 'rôle d''administration attribué à un agent';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  PERFORM set_config('soulbah.trusted_core', '', true);
  -- Retrait d'un rôle d'administration hors Trusted Core : refusé
  BEGIN
    DELETE FROM soulbah.principal_roles WHERE principal_id = u_admin AND role_id = role_admin;
    RAISE EXCEPTION 'retrait de rôle d''administration hors du chemin habilité';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  SELECT count(*) INTO n FROM soulbah.principal_roles WHERE principal_id IN (u_pdg, u_admin);
  IF n <> 3 THEN RAISE EXCEPTION '3 attributions attendues, % obtenues', n; END IF;

  -- Catalogue des rôles : un rôle de rang administrateur ne se crée pas hors d'une migration habilitée
  BEGIN
    INSERT INTO soulbah.roles (name, description, rank) VALUES ('owner_cc01', 'contournement du PDG', 100);
    RAISE EXCEPTION 'rôle de rang 100 créé hors du Trusted Core';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  INSERT INTO soulbah.roles (name, description, rank) VALUES ('lecteur_cc01', 'rang bas : libre', 20);
  BEGIN
    UPDATE soulbah.roles SET rank = 100 WHERE name = 'lecteur_cc01';
    RAISE EXCEPTION 'rang élevé à 100 hors du Trusted Core';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  PERFORM set_config('soulbah.trusted_core', 'unlocked', true);
  INSERT INTO soulbah.roles (name, description, rank) VALUES ('owner_cc01', 'migration habilitée', 95);
  PERFORM set_config('soulbah.trusted_core', '', true);
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'soulbah_api') AND has_table_privilege('soulbah_api', 'soulbah.roles', 'INSERT') THEN
    RAISE EXCEPTION 'soulbah_api peut écrire le catalogue des rôles';
  END IF;

  -- Comptes : seuls les identifiants demandés et existants
  SELECT count(*) INTO n FROM soulbah.auth_user_emails(ARRAY[u_pdg, agent_id]);
  IF n <> 1 THEN RAISE EXCEPTION 'auth_user_emails : 1 compte attendu, % obtenus', n; END IF;
  IF (SELECT email FROM soulbah.auth_user_emails(ARRAY[u_pdg])) <> 'pdg-cc01@test.invalid' THEN RAISE EXCEPTION 'auth_user_emails : e-mail'; END IF;
  IF NOT (SELECT prosecdef FROM pg_proc WHERE oid = 'soulbah.auth_user_emails(uuid[])'::regprocedure) THEN
    RAISE EXCEPTION 'auth_user_emails doit être SECURITY DEFINER';
  END IF;

  -- RLS et droits
  FOR r IN SELECT unnest(ARRAY['admin_credentials', 'admin_sessions']) LOOP
    IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = ('soulbah.' || r)::regclass) THEN
      RAISE EXCEPTION 'RLS non activée sur soulbah.%', r;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = ('soulbah.' || r)::regclass) THEN
      RAISE EXCEPTION 'policy inattendue sur soulbah.%', r;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') AND has_table_privilege('anon', 'soulbah.' || r, 'SELECT') THEN
      RAISE EXCEPTION 'anon lit soulbah.%', r;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') AND has_table_privilege('authenticated', 'soulbah.' || r, 'SELECT') THEN
      RAISE EXCEPTION 'authenticated lit soulbah.%', r;
    END IF;
    IF obj_description(('soulbah.' || r)::regclass, 'pg_class') IS NULL THEN RAISE EXCEPTION 'commentaire absent sur soulbah.%', r; END IF;
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated')
     AND (has_function_privilege('authenticated', 'soulbah.auth_user_emails(uuid[])', 'EXECUTE')
          OR has_function_privilege('anon', 'soulbah.auth_user_emails(uuid[])', 'EXECUTE')) THEN
    RAISE EXCEPTION 'auth_user_emails exécutable par un rôle client';
  END IF;
  -- Index de la clé étrangère des sessions
  IF NOT EXISTS (SELECT 1 FROM pg_indexes WHERE schemaname = 'soulbah' AND indexname = 'idx_admin_sessions_user') THEN
    RAISE EXCEPTION 'index idx_admin_sessions_user absent';
  END IF;
END $$;
