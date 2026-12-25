-- =============================================================================
-- CC LOT 1 — Trusted Core : identité d'administration (second facteur TOTP local, sessions d'administration
-- qui expirent) et garde des rôles d'administration en base.
-- soulbah:rollback=YES
-- soulbah:recovery=20261003000100_cc01_trusted_core_identity.down.sql (inscriptions TOTP et sessions d'administration perdues : réinscrire par la commande locale admin:bootstrap)
-- soulbah:transaction=single
-- Dépend de : db01 (aides communes, trusted_core_unlocked), db04 (roles, principal_roles).
--
-- Réutilise soulbah.roles / soulbah.principal_roles (DB LOT 4) pour les rôles ; ajoute seulement :
--  1. soulbah.admin_credentials : second facteur TOTP (RFC 6238) des comptes d'administration — secret chiffré
--     AES-256-GCM par node-api (clé hors base : SOULBAH_TRUSTED_CORE_KEY ou fichier local), dernier pas accepté
--     (anti-rejeu), compteur d'échecs et verrouillage, empreintes HMAC des codes de secours à usage unique ;
--  2. soulbah.admin_sessions : sessions d'administration (empreinte SHA-256 du jeton, jamais le jeton),
--     inactivité et durée absolue bornées par node-api, révocation, dernière confirmation renforcée ;
--  3. garde de soulbah.principal_roles : un rôle d'administration (rang ≥ 50) ne change que sous
--     soulbah.trusted_core = 'unlocked' ; un agent n'en reçoit jamais ; le rôle pdg ne se gère jamais par le
--     rôle applicatif soulbah_api (commande locale sur la connexion d'administration seulement) ;
--  4. soulbah.auth_user_emails() : existence et e-mail de comptes, pour la gestion des rôles (node-api n'a
--     aucun droit sur le schéma auth).
-- Idempotente et additive (docs/db/DB_MIGRATION_CONVENTIONS.md) ; RLS sans policy, aucun droit client.
-- =============================================================================

-- 1. Second facteur des administrateurs ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS soulbah.admin_credentials (
  user_id               uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  -- v1.<iv 12 octets>.<tag 16 octets>.<chiffré>, base64url, AES-256-GCM, données associées = identifiant du compte.
  totp_secret_enc       text NOT NULL CONSTRAINT admin_credentials_secret_format
                        CHECK (length(totp_secret_enc) <= 512 AND totp_secret_enc ~ '^v1\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{20,}$'),
  -- Empreinte publique de la clé de chiffrement utilisée (détecte un changement de clé, ne la révèle pas).
  key_id                text NOT NULL CONSTRAINT admin_credentials_key_id_format CHECK (key_id ~ '^[0-9a-f]{16}$'),
  -- Dernier pas TOTP accepté (secondes Unix / 30) : un code d'un pas inférieur ou égal est un rejeu.
  totp_last_step        bigint CONSTRAINT admin_credentials_last_step_positive CHECK (totp_last_step IS NULL OR totp_last_step >= 0),
  failed_attempts       integer NOT NULL DEFAULT 0 CONSTRAINT admin_credentials_failed_range CHECK (failed_attempts BETWEEN 0 AND 1000),
  locked_until          timestamptz,
  -- Empreintes HMAC-SHA256 (hex) des codes de secours encore valables ; un code utilisé est retiré.
  recovery_code_hashes  jsonb NOT NULL DEFAULT '[]'::jsonb CONSTRAINT admin_credentials_recovery_array
                        CHECK (CASE WHEN jsonb_typeof(recovery_code_hashes) = 'array' THEN jsonb_array_length(recovery_code_hashes) <= 20 ELSE false END),
  enrolled_by           text NOT NULL CONSTRAINT admin_credentials_enrolled_by_length CHECK (length(enrolled_by) BETWEEN 1 AND 200),
  enrolled_at           timestamptz NOT NULL DEFAULT now(),
  last_used_at          timestamptz,
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now()
);
COMMENT ON TABLE soulbah.admin_credentials IS 'Trusted Core — second facteur TOTP local des comptes d''administration (secret chiffré AES-256-GCM, clé hors base, anti-rejeu par pas, verrouillage, codes de secours hachés) ; inscrit par la commande locale admin:bootstrap.';
ALTER TABLE soulbah.admin_credentials ENABLE ROW LEVEL SECURITY;
SELECT soulbah.assert_table_shape('soulbah.admin_credentials', '{"user_id": "uuid", "totp_secret_enc": "text", "key_id": "text", "totp_last_step": "bigint", "failed_attempts": "integer", "locked_until": "timestamp with time zone", "recovery_code_hashes": "jsonb", "enrolled_by": "text", "enrolled_at": "timestamp with time zone", "last_used_at": "timestamp with time zone"}');
DROP TRIGGER IF EXISTS admin_credentials_set_updated_at ON soulbah.admin_credentials;
CREATE TRIGGER admin_credentials_set_updated_at BEFORE UPDATE ON soulbah.admin_credentials
  FOR EACH ROW EXECUTE FUNCTION soulbah.set_updated_at();

-- 2. Sessions d'administration -------------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS soulbah.admin_sessions (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- SHA-256 (hex) du jeton remis une seule fois au navigateur ; le jeton lui-même n'est jamais stocké.
  token_hash        text NOT NULL CONSTRAINT admin_sessions_token_hash_format CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  user_id           uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  created_at        timestamptz NOT NULL DEFAULT now(),
  last_activity_at  timestamptz NOT NULL DEFAULT now(),
  -- Durée absolue (60 min) ; l'inactivité (15 min) se calcule depuis last_activity_at.
  expires_at        timestamptz NOT NULL,
  revoked_at        timestamptz,
  revoked_reason    text CONSTRAINT admin_sessions_revoked_reason_length CHECK (revoked_reason IS NULL OR length(revoked_reason) <= 200),
  ip                text CONSTRAINT admin_sessions_ip_length CHECK (ip IS NULL OR length(ip) <= 100),
  user_agent        text CONSTRAINT admin_sessions_user_agent_length CHECK (user_agent IS NULL OR length(user_agent) <= 500),
  -- Dernière confirmation renforcée (code TOTP frais) : valable 5 min pour les actions critiques.
  step_up_at        timestamptz,
  CONSTRAINT admin_sessions_token_hash_unique UNIQUE (token_hash),
  CONSTRAINT admin_sessions_expiry_after_creation CHECK (expires_at > created_at)
);
COMMENT ON TABLE soulbah.admin_sessions IS 'Trusted Core — sessions d''administration (empreinte du jeton, expiration absolue et par inactivité, révocation, dernière confirmation renforcée) ; jamais ouvertes par une clé agent ni un runtime.';
ALTER TABLE soulbah.admin_sessions ENABLE ROW LEVEL SECURITY;
SELECT soulbah.assert_table_shape('soulbah.admin_sessions', '{"id": "uuid", "token_hash": "text", "user_id": "uuid", "created_at": "timestamp with time zone", "last_activity_at": "timestamp with time zone", "expires_at": "timestamp with time zone", "revoked_at": "timestamp with time zone", "revoked_reason": "text", "ip": "text", "user_agent": "text", "step_up_at": "timestamp with time zone"}');
CREATE INDEX IF NOT EXISTS idx_admin_sessions_user ON soulbah.admin_sessions (user_id, expires_at);

-- 3. Garde des rôles d'administration (soulbah.principal_roles, DB LOT 4) -------------------------------------------
CREATE OR REPLACE FUNCTION soulbah.principal_roles_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = soulbah, pg_temp
AS $$
DECLARE
  old_name text;
  old_rank integer := 0;
  new_name text;
  new_rank integer := 0;
BEGIN
  IF TG_OP IN ('UPDATE', 'DELETE') THEN
    SELECT name, rank INTO old_name, old_rank FROM soulbah.roles WHERE id = OLD.role_id;
  END IF;
  IF TG_OP IN ('INSERT', 'UPDATE') THEN
    SELECT name, rank INTO new_name, new_rank FROM soulbah.roles WHERE id = NEW.role_id;
    -- Aucune auto-élévation : un agent ne reçoit jamais un rôle d'administration.
    IF NEW.principal_type <> 'user' AND coalesce(new_rank, 0) >= 50 THEN
      RAISE EXCEPTION 'soulbah.principal_roles : le rôle « % » est réservé aux personnes (jamais attribué à un agent)', new_name
        USING ERRCODE = 'insufficient_privilege';
    END IF;
  END IF;
  -- Rôle d'administration (admin, super_admin, pdg) : seulement par le chemin habilité du Trusted Core.
  IF (coalesce(old_rank, 0) >= 50 OR coalesce(new_rank, 0) >= 50) AND NOT soulbah.trusted_core_unlocked() THEN
    RAISE EXCEPTION 'soulbah.principal_roles : rôle d''administration modifié hors du chemin habilité (Trusted Core)'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  -- Le rang PDG (≥ 100, quel que soit le nom du rôle) ne se gère jamais par le rôle applicatif de node-api :
  -- commande locale, connexion d'administration.
  IF (coalesce(old_rank, 0) >= 100 OR coalesce(new_rank, 0) >= 100) AND current_user = 'soulbah_api' THEN
    RAISE EXCEPTION 'soulbah.principal_roles : le rôle pdg ne s''attribue ni ne se retire par l''API (commande locale admin:bootstrap)'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;
COMMENT ON FUNCTION soulbah.principal_roles_guard() IS 'Trigger : rôles d''administration seulement sous Trusted Core déverrouillé, jamais pour un agent ; pdg jamais par soulbah_api.';
DROP TRIGGER IF EXISTS principal_roles_guard ON soulbah.principal_roles;
CREATE TRIGGER principal_roles_guard
  BEFORE INSERT OR UPDATE OR DELETE ON soulbah.principal_roles FOR EACH ROW EXECUTE FUNCTION soulbah.principal_roles_guard();

-- 3 bis. Catalogue des rôles : un rôle de rang administrateur (≥ 50) ne se crée ni ne s'obtient par changement de
-- rang ou de nom hors d'une migration (connexion d'administration, Trusted Core déverrouillé), jamais par le rôle
-- applicatif de node-api : sinon un rôle « owner » de rang 100 inséré puis attribué contournerait la règle du PDG.
CREATE OR REPLACE FUNCTION soulbah.roles_admin_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  -- Re-semis idempotent (INSERT … ON CONFLICT DO NOTHING d'un rôle identique déjà présent) : ne crée rien.
  IF TG_OP = 'INSERT' AND EXISTS (SELECT 1 FROM soulbah.roles r WHERE r.name = NEW.name AND r.rank = NEW.rank) THEN
    RETURN NEW;
  END IF;
  IF NEW.rank >= 50
     AND (TG_OP = 'INSERT' OR NEW.rank IS DISTINCT FROM OLD.rank OR NEW.name IS DISTINCT FROM OLD.name)
     AND (current_user = 'soulbah_api' OR NOT soulbah.trusted_core_unlocked()) THEN
    RAISE EXCEPTION 'soulbah.roles : rôle de rang administrateur (% « % ») défini hors d''une migration habilitée', NEW.rank, NEW.name
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END $$;
COMMENT ON FUNCTION soulbah.roles_admin_guard() IS 'Trigger : rôle de rang ≥ 50 défini seulement par une migration habilitée (Trusted Core déverrouillé), jamais par soulbah_api.';
DROP TRIGGER IF EXISTS roles_admin_guard ON soulbah.roles;
CREATE TRIGGER roles_admin_guard BEFORE INSERT OR UPDATE ON soulbah.roles FOR EACH ROW EXECUTE FUNCTION soulbah.roles_admin_guard();
DO $$
BEGIN
  -- node-api n'écrit jamais le catalogue des rôles (défense en profondeur avec le trigger ci-dessus).
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'soulbah_api') THEN
    REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON soulbah.roles FROM soulbah_api;
  END IF;
END $$;

-- 4. Comptes : existence et e-mail (node-api n'a aucun droit sur le schéma auth) --------------------------------------
CREATE OR REPLACE FUNCTION soulbah.auth_user_emails(p_ids uuid[])
RETURNS TABLE (id uuid, email text)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$ SELECT u.id, u.email::text FROM auth.users u WHERE u.id = ANY (p_ids) $$;
COMMENT ON FUNCTION soulbah.auth_user_emails(uuid[]) IS 'Trusted Core : existence et e-mail des comptes demandés (gestion des rôles d''administration) ; lecture seule de auth.users, rien d''autre.';

-- 5. Aucun droit client sur les objets de ce lot ----------------------------------------------------------------------
DO $$
DECLARE r text;
BEGIN
  REVOKE ALL ON soulbah.admin_credentials, soulbah.admin_sessions FROM PUBLIC;
  REVOKE ALL ON FUNCTION soulbah.principal_roles_guard(), soulbah.auth_user_emails(uuid[]) FROM PUBLIC;
  REVOKE ALL ON FUNCTION soulbah.roles_admin_guard() FROM PUBLIC;
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE ALL ON soulbah.admin_credentials, soulbah.admin_sessions FROM %I', r);
      EXECUTE format('REVOKE ALL ON FUNCTION soulbah.principal_roles_guard(), soulbah.auth_user_emails(uuid[]) FROM %I', r);
    END IF;
  END LOOP;
END $$;
