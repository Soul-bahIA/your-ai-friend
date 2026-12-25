-- Retour arrière de 20261003000100_cc01_trusted_core_identity.sql : inscriptions TOTP et sessions d'administration
-- perdues (réinscrire ensuite par la commande locale admin:bootstrap) ; les attributions de rôles
-- (soulbah.principal_roles, DB LOT 4) sont conservées, seule leur garde en base disparaît.
DROP TRIGGER IF EXISTS roles_admin_guard ON soulbah.roles;
DROP FUNCTION IF EXISTS soulbah.roles_admin_guard();
DO $$
BEGIN
  -- Droits de node-api sur le catalogue des rôles rendus comme avant ce lot (DB LOT 16).
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'soulbah_api') THEN
    GRANT INSERT, UPDATE, DELETE ON soulbah.roles TO soulbah_api;
  END IF;
END $$;
DROP TRIGGER IF EXISTS principal_roles_guard ON soulbah.principal_roles;
DROP FUNCTION IF EXISTS soulbah.principal_roles_guard();
DROP FUNCTION IF EXISTS soulbah.auth_user_emails(uuid[]);
DROP TABLE IF EXISTS soulbah.admin_sessions;
DROP TABLE IF EXISTS soulbah.admin_credentials;
