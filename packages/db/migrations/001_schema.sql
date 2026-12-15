-- Incident Room schema. Every tenant table has row-level security keyed on the transaction setting app.tenant_id.
-- The application connects as `incident_app`, which owns nothing and has no BYPASSRLS.

CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE tenants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email text NOT NULL,
  display_name text NOT NULL,
  password_hash text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX users_email_key ON users (lower(email));

CREATE TABLE sessions (
  token_hash text PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL
);

CREATE TABLE memberships (
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role text NOT NULL CHECK (role IN ('viewer', 'responder', 'commander', 'admin')),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, user_id)
);

CREATE TABLE invitations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  email text NOT NULL,
  role text NOT NULL CHECK (role IN ('viewer', 'responder', 'commander', 'admin')),
  token_hash text NOT NULL UNIQUE,
  invited_by uuid NOT NULL REFERENCES users(id),
  expires_at timestamptz NOT NULL,
  used_at timestamptz
);

CREATE TABLE incidents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  title text NOT NULL CHECK (length(title) BETWEEN 1 AND 300),
  severity smallint NOT NULL DEFAULT 3 CHECK (severity BETWEEN 1 AND 5),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved')),
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  closed_at timestamptz
);

-- The history of a document: one row per CRDT update, in arrival order. Never updated, never deleted.
CREATE TABLE updates (
  seq bigserial PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  incident_id uuid NOT NULL REFERENCES incidents(id) ON DELETE CASCADE,
  author uuid REFERENCES users(id),
  source text NOT NULL DEFAULT 'client',
  data bytea NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX updates_incident_seq ON updates (incident_id, seq);

CREATE TABLE snapshots (
  incident_id uuid NOT NULL REFERENCES incidents(id) ON DELETE CASCADE,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  last_seq bigint NOT NULL,
  data bytea NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (incident_id, last_seq)
);

CREATE TABLE audit (
  id bigserial PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  actor uuid REFERENCES users(id),
  action text NOT NULL,
  target text,
  detail jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

-- Alert intake: one signing secret per endpoint, and a record of every accepted delivery so a captured request cannot be replayed.
CREATE TABLE webhook_endpoints (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  secret text NOT NULL,
  acts_as uuid NOT NULL REFERENCES users(id), -- the member whose role the alert is written with
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE webhook_deliveries (
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  signature_hash text NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, signature_hash)
);

-- ---- row-level security ----
CREATE FUNCTION app_tenant() RETURNS uuid LANGUAGE sql STABLE AS
  $$ SELECT nullif(current_setting('app.tenant_id', true), '')::uuid $$;
CREATE FUNCTION app_user() RETURNS uuid LANGUAGE sql STABLE AS
  $$ SELECT nullif(current_setting('app.user_id', true), '')::uuid $$;

-- True when the current user holds one of the roles in this tenant. SECURITY DEFINER so that the policy on memberships
-- can use it without calling itself; it only ever looks at the row for (app.tenant_id, app.user_id).
CREATE FUNCTION app_has_role(VARIADIC roles text[]) RETURNS boolean LANGUAGE sql STABLE
  SECURITY DEFINER SET search_path = public, pg_temp AS
  $$ SELECT EXISTS (SELECT 1 FROM memberships m
                    WHERE m.tenant_id = app_tenant() AND m.user_id = app_user() AND m.role = ANY (roles)) $$;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['tenants', 'webhook_endpoints', 'webhook_deliveries', 'memberships', 'invitations', 'incidents', 'updates', 'snapshots', 'audit'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
  END LOOP;
END $$;

-- Naming a tenant is not enough: the current user must be a member of it. Every read policy says so.
CREATE FUNCTION app_is_member() RETURNS boolean LANGUAGE sql STABLE AS
  $$ SELECT app_has_role('viewer', 'responder', 'commander', 'admin') $$;

CREATE POLICY wh_admin ON webhook_endpoints FOR ALL
  USING (tenant_id = app_tenant() AND app_has_role('admin'))
  WITH CHECK (tenant_id = app_tenant() AND app_has_role('admin'));

CREATE POLICY tenant_read ON tenants FOR SELECT USING (id = app_tenant() AND app_is_member());

CREATE POLICY m_read ON memberships FOR SELECT USING (tenant_id = app_tenant() AND app_is_member());
CREATE POLICY m_admin ON memberships FOR ALL
  USING (tenant_id = app_tenant() AND app_has_role('admin'))
  WITH CHECK (tenant_id = app_tenant() AND app_has_role('admin'));

-- A member may invite only to a role no higher than their own, so a commander cannot create admins.
CREATE FUNCTION role_rank(r text) RETURNS int LANGUAGE sql IMMUTABLE AS
  $$ SELECT CASE r WHEN 'viewer' THEN 1 WHEN 'responder' THEN 2 WHEN 'commander' THEN 3 WHEN 'admin' THEN 4 ELSE 99 END $$;
CREATE FUNCTION app_role_rank() RETURNS int LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS
  $$ SELECT COALESCE((SELECT role_rank(m.role) FROM memberships m WHERE m.tenant_id = app_tenant() AND m.user_id = app_user()), 0) $$;

CREATE POLICY inv_admin ON invitations FOR ALL
  USING (tenant_id = app_tenant() AND app_has_role('admin', 'commander') AND role_rank(role) <= app_role_rank())
  WITH CHECK (tenant_id = app_tenant() AND app_has_role('admin', 'commander') AND role_rank(role) <= app_role_rank());

CREATE POLICY inc_read ON incidents FOR SELECT USING (tenant_id = app_tenant() AND app_is_member());
CREATE POLICY inc_insert ON incidents FOR INSERT
  WITH CHECK (tenant_id = app_tenant() AND app_has_role('responder', 'commander', 'admin'));
CREATE POLICY inc_update ON incidents FOR UPDATE
  USING (tenant_id = app_tenant() AND app_has_role('commander', 'admin'))
  WITH CHECK (tenant_id = app_tenant());

CREATE POLICY upd_read ON updates FOR SELECT USING (tenant_id = app_tenant() AND app_is_member());
CREATE POLICY upd_insert ON updates FOR INSERT
  WITH CHECK (tenant_id = app_tenant() AND app_has_role('responder', 'commander', 'admin'));

CREATE POLICY snap_read ON snapshots FOR SELECT USING (tenant_id = app_tenant() AND app_is_member());
CREATE POLICY snap_insert ON snapshots FOR INSERT WITH CHECK (tenant_id = app_tenant() AND app_has_role('responder', 'commander', 'admin'));

CREATE POLICY audit_read ON audit FOR SELECT USING (tenant_id = app_tenant() AND app_has_role('admin', 'commander'));
CREATE POLICY audit_insert ON audit FOR INSERT
  WITH CHECK (tenant_id = app_tenant() AND app_is_member() AND actor = app_user());

-- ---- the few operations that must act across tenants ----
-- These run with the owner's rights (they bypass RLS on purpose) and each does exactly one thing.
CREATE FUNCTION create_tenant(p_name text, p_user uuid) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE tid uuid;
BEGIN
  INSERT INTO tenants (name) VALUES (p_name) RETURNING id INTO tid;
  INSERT INTO memberships (tenant_id, user_id, role) VALUES (tid, p_user, 'admin');
  INSERT INTO audit (tenant_id, actor, action, target) VALUES (tid, p_user, 'tenant.create', tid::text);
  RETURN tid;
END $$;

CREATE FUNCTION my_tenants(p_user uuid) RETURNS TABLE (tenant_id uuid, name text, role text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT t.id, t.name, m.role FROM memberships m JOIN tenants t ON t.id = m.tenant_id WHERE m.user_id = p_user
$$;

-- Which tenant an incident belongs to. The sync server needs it before it knows the tenant; it reveals nothing else, and
-- the caller still has to be a member of the tenant it names.
CREATE FUNCTION incident_tenant(p_incident uuid) RETURNS uuid LANGUAGE sql STABLE
  SECURITY DEFINER SET search_path = public, pg_temp AS $$ SELECT tenant_id FROM incidents WHERE id = p_incident $$;

-- Single use: the UPDATE only matches an unused, unexpired invitation for this e-mail address, so two callers racing for
-- the same token cannot both win.
CREATE FUNCTION accept_invitation(p_token_hash text, p_user uuid) RETURNS TABLE (out_tenant uuid, out_role text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE inv invitations%ROWTYPE; mail text;
BEGIN
  SELECT lower(email) INTO mail FROM users WHERE id = p_user;
  UPDATE invitations SET used_at = now()
   WHERE token_hash = p_token_hash AND used_at IS NULL AND expires_at > now() AND lower(email) = mail
   RETURNING * INTO inv;
  IF NOT FOUND THEN RETURN; END IF;
  INSERT INTO memberships (tenant_id, user_id, role) VALUES (inv.tenant_id, p_user, inv.role)
    ON CONFLICT (tenant_id, user_id) DO UPDATE
      SET role = CASE WHEN role_rank(EXCLUDED.role) > role_rank(memberships.role) THEN EXCLUDED.role ELSE memberships.role END;
  INSERT INTO audit (tenant_id, actor, action, target, detail)
    VALUES (inv.tenant_id, p_user, 'invitation.accept', inv.id::text, jsonb_build_object('role', inv.role));
  out_tenant := inv.tenant_id; out_role := inv.role;
  RETURN NEXT;
END $$;

-- The webhook sender is not a user, so the secret is looked up before any tenant context exists.
CREATE FUNCTION webhook_secrets(p_tenant uuid) RETURNS TABLE (secret text, acts_as uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT secret, acts_as FROM webhook_endpoints WHERE tenant_id = p_tenant
$$;

-- True the first time a signature is seen for a tenant, false for every later one.
CREATE FUNCTION record_delivery(p_tenant uuid, p_hash text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  DELETE FROM webhook_deliveries WHERE received_at < now() - interval '15 minutes'; -- older than the signature window
  INSERT INTO webhook_deliveries (tenant_id, signature_hash) VALUES (p_tenant, p_hash);
  RETURN true;
EXCEPTION WHEN unique_violation THEN
  RETURN false;
END $$;

-- ---- the application role ----
-- (created by the setup code, which knows the password; grants are here so they live next to the tables)
CREATE OR REPLACE FUNCTION grant_app(role_name text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  EXECUTE format('GRANT USAGE ON SCHEMA public TO %I', role_name);
  EXECUTE format('GRANT SELECT ON tenants, memberships, invitations, incidents, updates, snapshots, audit TO %I', role_name);
  EXECUTE format('GRANT INSERT, UPDATE, DELETE ON memberships, invitations TO %I', role_name);
  EXECUTE format('GRANT SELECT, INSERT, DELETE ON webhook_endpoints TO %I', role_name);
  EXECUTE format('GRANT INSERT ON incidents, updates, snapshots, audit TO %I', role_name);
  EXECUTE format('GRANT UPDATE ON incidents TO %I', role_name);
  EXECUTE format('GRANT SELECT, INSERT, UPDATE ON users TO %I', role_name);
  EXECUTE format('GRANT SELECT, INSERT, DELETE ON sessions TO %I', role_name);
  EXECUTE format('GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO %I', role_name);
  EXECUTE format('GRANT EXECUTE ON FUNCTION create_tenant(text, uuid), my_tenants(uuid), accept_invitation(text, uuid), incident_tenant(uuid), webhook_secrets(uuid), record_delivery(uuid, text) TO %I', role_name);
  EXECUTE format('REVOKE ALL ON FUNCTION create_tenant(text, uuid), my_tenants(uuid), accept_invitation(text, uuid), incident_tenant(uuid), webhook_secrets(uuid), record_delivery(uuid, text) FROM PUBLIC');
END $$;
