-- migrate:up
-- Tenancy, principals and RBAC (PLAN.md §5).
--
-- Access model:
--   * The migration owner owns every table and bypasses RLS. Never connect
--     application services as the owner.
--   * tandem_app   — web, git-http, mcp. RLS-scoped to one workspace per
--                    transaction via SET LOCAL tandem.workspace_id / tandem.principal_id.
--   * tandem_relay — the events-gw outbox consumer. Reads events across workspaces.
--   Both are NOLOGIN group roles; deployments create login users and GRANT them.

CREATE EXTENSION IF NOT EXISTS citext;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'tandem_app') THEN
    CREATE ROLE tandem_app NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'tandem_relay') THEN
    CREATE ROLE tandem_relay NOLOGIN;
  END IF;
END $$;

GRANT USAGE ON SCHEMA public TO tandem_app, tandem_relay;

-- Per-transaction request context. missing_ok => NULL => RLS matches nothing.
CREATE FUNCTION tandem_current_workspace() RETURNS uuid
  LANGUAGE sql STABLE
  AS $$ SELECT nullif(current_setting('tandem.workspace_id', true), '')::uuid $$;

CREATE FUNCTION tandem_current_principal() RETURNS uuid
  LANGUAGE sql STABLE
  AS $$ SELECT nullif(current_setting('tandem.principal_id', true), '')::uuid $$;

CREATE TABLE workspace (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug citext NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9][a-z0-9-]{0,62}$'),
  name text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TYPE principal_kind AS ENUM ('human', 'agent', 'service');

CREATE TABLE principal (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind principal_kind NOT NULL,
  display_name text NOT NULL,
  external_ref text,                        -- e.g. 'antigravity:gemini', a GitHub login
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TYPE ws_role AS ENUM ('owner', 'admin', 'maintainer', 'agent', 'viewer');

CREATE TABLE membership (
  workspace_id uuid NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  principal_id uuid NOT NULL REFERENCES principal(id) ON DELETE CASCADE,
  role ws_role NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, principal_id)
);
CREATE INDEX membership_principal ON membership (principal_id);

-- The maximum scopes each role may hold. A token's effective scopes are its
-- own scopes intersected with this set for the holder's *current* role.
CREATE TABLE role_scope (
  role ws_role NOT NULL,
  scope text NOT NULL,
  PRIMARY KEY (role, scope)
);
INSERT INTO role_scope (role, scope)
SELECT r::ws_role, s
FROM (VALUES
  ('owner',      ARRAY['git:read','git:write','mcp:lease','events:read','tokens:delegate','workspace:admin']),
  ('admin',      ARRAY['git:read','git:write','mcp:lease','events:read','tokens:delegate','workspace:admin']),
  ('maintainer', ARRAY['git:read','git:write','mcp:lease','events:read','tokens:delegate']),
  ('agent',      ARRAY['git:read','git:write','mcp:lease','events:read']),
  ('viewer',     ARRAY['git:read','events:read'])
) AS v(r, scopes), unnest(v.scopes) AS s;

CREATE TABLE repo (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  name text NOT NULL CHECK (name ~ '^[a-z0-9][a-z0-9-]{0,62}$'),
  storage_node text NOT NULL DEFAULT 'git-0',  -- shard routing (PLAN.md §1, v2)
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, name)
);

-- ── Row-level security ─────────────────────────────────────────────────
ALTER TABLE workspace  ENABLE ROW LEVEL SECURITY;
ALTER TABLE principal  ENABLE ROW LEVEL SECURITY;
ALTER TABLE membership ENABLE ROW LEVEL SECURITY;
ALTER TABLE repo       ENABLE ROW LEVEL SECURITY;

CREATE POLICY workspace_tenant ON workspace TO tandem_app
  USING (id = tandem_current_workspace());

CREATE POLICY membership_tenant ON membership TO tandem_app
  USING (workspace_id = tandem_current_workspace())
  WITH CHECK (workspace_id = tandem_current_workspace());

-- Principals are global, but a tenant only sees itself and members of the
-- current workspace.
CREATE POLICY principal_visible ON principal FOR SELECT TO tandem_app
  USING (
    id = tandem_current_principal()
    OR EXISTS (SELECT 1 FROM membership m
               WHERE m.principal_id = principal.id
                 AND m.workspace_id = tandem_current_workspace())
  );

CREATE POLICY repo_tenant ON repo TO tandem_app
  USING (workspace_id = tandem_current_workspace())
  WITH CHECK (workspace_id = tandem_current_workspace());

GRANT SELECT ON workspace, principal, role_scope TO tandem_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON membership, repo TO tandem_app;

-- Creating a workspace happens before any workspace context exists, so it
-- goes through a narrow SECURITY DEFINER entry point.
CREATE FUNCTION tandem_create_workspace(p_slug text, p_name text, p_owner uuid)
  RETURNS uuid
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
  AS $$
DECLARE ws uuid;
BEGIN
  IF p_owner IS DISTINCT FROM tandem_current_principal() THEN
    RAISE EXCEPTION 'workspace owner must be the authenticated principal' USING ERRCODE = '42501';
  END IF;
  INSERT INTO workspace (slug, name) VALUES (p_slug, p_name) RETURNING id INTO ws;
  INSERT INTO membership (workspace_id, principal_id, role) VALUES (ws, p_owner, 'owner');
  RETURN ws;
END $$;
REVOKE ALL ON FUNCTION tandem_create_workspace(text, text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION tandem_create_workspace(text, text, uuid) TO tandem_app;

-- migrate:down
DROP FUNCTION tandem_create_workspace(text, text, uuid);
DROP TABLE repo, role_scope, membership, principal, workspace;
DROP TYPE ws_role;
DROP TYPE principal_kind;
DROP FUNCTION tandem_current_principal();
DROP FUNCTION tandem_current_workspace();
-- Roles are cluster-wide and may be granted to login users; drop them manually.
