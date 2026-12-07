-- migrate:up

CREATE SCHEMA parallax;
REVOKE ALL ON SCHEMA parallax FROM PUBLIC;

CREATE ROLE parallax_request NOLOGIN NOSUPERUSER NOBYPASSRLS;
CREATE ROLE parallax_worker NOLOGIN NOSUPERUSER NOBYPASSRLS;
CREATE ROLE parallax_maintenance NOLOGIN NOSUPERUSER NOBYPASSRLS;
GRANT USAGE ON SCHEMA parallax TO parallax_request, parallax_worker, parallax_maintenance;

-- Compose provisions logins before dbmate. For a fresh hosted database, see db/README.md.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'tandem_web') THEN
    GRANT parallax_request TO tandem_web;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'tandem_orch') THEN
    GRANT parallax_worker TO tandem_orch;
  END IF;
END
$$;

INSERT INTO public.role_scope (role, scope) VALUES
  ('owner', 'parallax:read'), ('admin', 'parallax:read'),
  ('maintainer', 'parallax:read'), ('viewer', 'parallax:read'),
  ('owner', 'parallax:publish'), ('admin', 'parallax:publish'), ('maintainer', 'parallax:publish'),
  ('owner', 'parallax:review'), ('admin', 'parallax:review');

ALTER TABLE public.repo ADD CONSTRAINT repo_workspace_id_unique UNIQUE (workspace_id, id);

CREATE TABLE parallax.workspace_state (
  workspace_id uuid PRIMARY KEY REFERENCES public.workspace(id),
  feed_head bigint NOT NULL DEFAULT 0 CHECK (feed_head >= 0),
  access_generation bigint NOT NULL DEFAULT 0 CHECK (access_generation >= 0),
  recovery_epoch uuid NOT NULL DEFAULT gen_random_uuid(),
  serving_suspended boolean NOT NULL DEFAULT false
);

-- Preserve this identity and generation after deletion. The row contains no source content.
CREATE TABLE parallax.source_lineage (
  workspace_id uuid NOT NULL REFERENCES parallax.workspace_state(workspace_id),
  source_id uuid NOT NULL,
  repo_id uuid NOT NULL,
  owner_id uuid NOT NULL REFERENCES public.principal(id),
  generation bigint NOT NULL DEFAULT 0 CHECK (generation >= 0),
  deleted_at timestamptz,
  PRIMARY KEY (workspace_id, source_id),
  UNIQUE (workspace_id, repo_id, source_id),
  FOREIGN KEY (workspace_id, repo_id) REFERENCES public.repo (workspace_id, id)
);

CREATE TABLE parallax.publication (
  workspace_id uuid NOT NULL REFERENCES parallax.workspace_state(workspace_id),
  publication_id uuid NOT NULL DEFAULT gen_random_uuid(),
  repo_id uuid NOT NULL,
  source_id uuid NOT NULL,
  publisher_id uuid NOT NULL REFERENCES public.principal(id),
  version bigint NOT NULL DEFAULT 0 CHECK (version >= 0),
  deleted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, publication_id),
  UNIQUE (workspace_id, repo_id, publication_id),
  FOREIGN KEY (workspace_id, repo_id, source_id)
    REFERENCES parallax.source_lineage (workspace_id, repo_id, source_id)
);

CREATE TABLE parallax.publication_revision (
  workspace_id uuid NOT NULL,
  publication_id uuid NOT NULL,
  revision_id uuid NOT NULL DEFAULT gen_random_uuid(),
  submitted_by uuid NOT NULL REFERENCES public.principal(id),
  audience text NOT NULL CHECK (audience = 'team'),
  projection jsonb CHECK (jsonb_typeof(projection) = 'object'),
  withdrawn_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, publication_id, revision_id),
  UNIQUE (workspace_id, publication_id, revision_id, submitted_by),
  UNIQUE (workspace_id, publication_id, revision_id, audience),
  FOREIGN KEY (workspace_id, publication_id)
    REFERENCES parallax.publication (workspace_id, publication_id)
);

CREATE TABLE parallax.audience_grant (
  workspace_id uuid NOT NULL,
  publication_id uuid NOT NULL,
  revision_id uuid NOT NULL,
  audience text NOT NULL,
  field_name text NOT NULL CHECK (btrim(field_name) <> ''),
  -- NULL grants the field to the team. A principal grant still requires live workspace membership.
  grantee_id uuid REFERENCES public.principal(id),
  revoked_at timestamptz,
  UNIQUE NULLS NOT DISTINCT (workspace_id, publication_id, revision_id, field_name, grantee_id),
  FOREIGN KEY (workspace_id, publication_id, revision_id, audience)
    REFERENCES parallax.publication_revision (workspace_id, publication_id, revision_id, audience)
);

CREATE TABLE parallax.moderation (
  workspace_id uuid NOT NULL,
  publication_id uuid NOT NULL,
  revision_id uuid NOT NULL,
  moderation_id uuid NOT NULL DEFAULT gen_random_uuid(),
  submitted_by uuid NOT NULL,
  reviewer_id uuid NOT NULL REFERENCES public.principal(id),
  decision text NOT NULL CHECK (decision IN ('approve', 'reject', 'quarantine')),
  recorded_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, publication_id, revision_id, moderation_id),
  CHECK (reviewer_id <> submitted_by),
  FOREIGN KEY (workspace_id, publication_id, revision_id, submitted_by)
    REFERENCES parallax.publication_revision (workspace_id, publication_id, revision_id, submitted_by)
);

CREATE TABLE parallax.conflict_set (
  workspace_id uuid NOT NULL REFERENCES parallax.workspace_state(workspace_id),
  repo_id uuid NOT NULL,
  conflict_id uuid NOT NULL DEFAULT gen_random_uuid(),
  resolved_at timestamptz,
  PRIMARY KEY (workspace_id, repo_id, conflict_id),
  FOREIGN KEY (workspace_id, repo_id) REFERENCES public.repo (workspace_id, id)
);

CREATE TABLE parallax.conflict_member (
  workspace_id uuid NOT NULL,
  repo_id uuid NOT NULL,
  conflict_id uuid NOT NULL,
  publication_id uuid NOT NULL,
  revision_id uuid NOT NULL,
  PRIMARY KEY (workspace_id, repo_id, conflict_id, publication_id, revision_id),
  FOREIGN KEY (workspace_id, repo_id, conflict_id)
    REFERENCES parallax.conflict_set (workspace_id, repo_id, conflict_id),
  FOREIGN KEY (workspace_id, repo_id, publication_id)
    REFERENCES parallax.publication (workspace_id, repo_id, publication_id),
  FOREIGN KEY (workspace_id, publication_id, revision_id)
    REFERENCES parallax.publication_revision (workspace_id, publication_id, revision_id)
);

CREATE TABLE parallax.deletion_generation (
  workspace_id uuid NOT NULL REFERENCES parallax.workspace_state(workspace_id),
  deletion_id uuid NOT NULL DEFAULT gen_random_uuid(),
  generation bigint NOT NULL CHECK (generation > 0),
  actor_id uuid NOT NULL REFERENCES public.principal(id),
  source_id uuid,
  publication_id uuid,
  revision_id uuid,
  recorded_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, deletion_id),
  UNIQUE NULLS NOT DISTINCT (workspace_id, source_id, publication_id, revision_id, generation),
  CHECK (
    (source_id IS NOT NULL AND publication_id IS NULL AND revision_id IS NULL)
    OR (source_id IS NULL AND publication_id IS NOT NULL)
  ),
  FOREIGN KEY (workspace_id, source_id) REFERENCES parallax.source_lineage (workspace_id, source_id),
  FOREIGN KEY (workspace_id, publication_id) REFERENCES parallax.publication (workspace_id, publication_id),
  FOREIGN KEY (workspace_id, publication_id, revision_id)
    REFERENCES parallax.publication_revision (workspace_id, publication_id, revision_id)
);

CREATE TABLE parallax.operation_receipt (
  workspace_id uuid NOT NULL REFERENCES parallax.workspace_state(workspace_id),
  operation_id uuid NOT NULL,
  actor_id uuid NOT NULL REFERENCES public.principal(id),
  repo_id uuid NOT NULL,
  action text NOT NULL CHECK (btrim(action) <> ''),
  request_digest bytea NOT NULL CHECK (octet_length(request_digest) = 32),
  protocol_version integer NOT NULL CHECK (protocol_version > 0),
  result text NOT NULL CHECK (result IN ('applied', 'conflict', 'rejected', 'expired')),
  object_version bigint CHECK (object_version >= 0),
  recorded_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  CHECK (expires_at > recorded_at),
  PRIMARY KEY (workspace_id, operation_id),
  FOREIGN KEY (workspace_id, repo_id) REFERENCES public.repo (workspace_id, id)
);

-- Access-generation changes can have a feed position without a publication or receipt.
CREATE TABLE parallax.feed (
  workspace_id uuid NOT NULL REFERENCES parallax.workspace_state(workspace_id),
  seq bigint NOT NULL CHECK (seq > 0),
  kind text NOT NULL CHECK (kind IN ('publication', 'tombstone', 'access_changed')),
  operation_id uuid,
  publication_id uuid,
  revision_id uuid,
  recorded_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, seq),
  CHECK ((kind = 'access_changed') = (publication_id IS NULL)),
  CHECK (publication_id IS NOT NULL OR revision_id IS NULL),
  -- The feed window is longer than the receipt window.
  FOREIGN KEY (workspace_id, operation_id) REFERENCES parallax.operation_receipt (workspace_id, operation_id)
    ON DELETE SET NULL (operation_id),
  FOREIGN KEY (workspace_id, publication_id) REFERENCES parallax.publication (workspace_id, publication_id),
  FOREIGN KEY (workspace_id, publication_id, revision_id)
    REFERENCES parallax.publication_revision (workspace_id, publication_id, revision_id)
);

CREATE TABLE parallax.advisory_claim (
  workspace_id uuid NOT NULL REFERENCES parallax.workspace_state(workspace_id),
  repo_id uuid NOT NULL,
  session_id uuid NOT NULL,
  task_id uuid NOT NULL,
  holder_id uuid NOT NULL REFERENCES public.principal(id),
  generation bigint NOT NULL CHECK (generation > 0),
  expires_at timestamptz NOT NULL,
  PRIMARY KEY (workspace_id, repo_id, session_id, task_id),
  FOREIGN KEY (workspace_id, repo_id) REFERENCES public.repo (workspace_id, id)
);

CREATE TABLE parallax.maintenance_audit (
  audit_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES parallax.workspace_state(workspace_id),
  operator_login name NOT NULL,
  reason text NOT NULL CHECK (reason IN ('restore', 'security_hold')),
  recorded_at timestamptz NOT NULL DEFAULT now()
);

-- S01 ships no base-table runtime grants. Subsequent slices expose scoped operations and projections.
ALTER TABLE parallax.workspace_state ENABLE ROW LEVEL SECURITY;
ALTER TABLE parallax.source_lineage ENABLE ROW LEVEL SECURITY;
ALTER TABLE parallax.publication ENABLE ROW LEVEL SECURITY;
ALTER TABLE parallax.publication_revision ENABLE ROW LEVEL SECURITY;
ALTER TABLE parallax.audience_grant ENABLE ROW LEVEL SECURITY;
ALTER TABLE parallax.moderation ENABLE ROW LEVEL SECURITY;
ALTER TABLE parallax.conflict_set ENABLE ROW LEVEL SECURITY;
ALTER TABLE parallax.conflict_member ENABLE ROW LEVEL SECURITY;
ALTER TABLE parallax.deletion_generation ENABLE ROW LEVEL SECURITY;
ALTER TABLE parallax.operation_receipt ENABLE ROW LEVEL SECURITY;
ALTER TABLE parallax.feed ENABLE ROW LEVEL SECURITY;
ALTER TABLE parallax.advisory_claim ENABLE ROW LEVEL SECURITY;
ALTER TABLE parallax.maintenance_audit ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON ALL TABLES IN SCHEMA parallax FROM PUBLIC;

-- Hash the bearer secret in the trusted server. No client-provided actor or workspace
-- appears in this interface. Call it in the transaction that uses the identity.
CREATE FUNCTION parallax.authenticate_request(p_token_hash bytea)
  RETURNS TABLE (workspace_id uuid, principal_id uuid, scopes text[])
  LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
    SELECT auth.workspace_id, auth.principal_id, granted.scopes
    FROM public.tandem_authenticate(p_token_hash) AS auth
    JOIN public.principal AS principal ON principal.id = auth.principal_id
    LEFT JOIN parallax.workspace_state AS state ON state.workspace_id = auth.workspace_id
    CROSS JOIN LATERAL (
      SELECT ARRAY(
        SELECT scope FROM unnest(auth.scopes) AS requested(scope)
        WHERE scope IN ('parallax:read', 'parallax:publish', 'parallax:review')
      ) AS scopes
    ) AS granted
    WHERE auth.kind = 'cli_session'
      AND principal.kind = 'human'
      AND cardinality(granted.scopes) > 0
      AND state.serving_suspended IS DISTINCT FROM true
  $$;

-- Hold both rows until the caller commits its output. A concurrent deletion or
-- suspension must take an incompatible row lock on the row it updates.
CREATE FUNCTION parallax.lock_current_source(p_workspace uuid, p_source uuid, p_generation bigint)
  RETURNS boolean
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
  BEGIN
    -- The feed head comes first in the lock order for all publication writes.
    PERFORM 1 FROM parallax.workspace_state
    WHERE workspace_id = p_workspace AND NOT serving_suspended
    FOR UPDATE;
    IF NOT FOUND THEN
      RETURN false;
    END IF;

    PERFORM 1 FROM parallax.source_lineage
    WHERE workspace_id = p_workspace AND source_id = p_source
      AND generation = p_generation AND deleted_at IS NULL
    FOR SHARE;
    RETURN FOUND;
  END
  $$;

CREATE FUNCTION parallax.suspend_workspace(p_workspace uuid, p_reason text)
  RETURNS void
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
  BEGIN
    UPDATE parallax.workspace_state
    SET serving_suspended = true, access_generation = access_generation + 1,
        recovery_epoch = gen_random_uuid()
    WHERE workspace_id = p_workspace;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'unknown Parallax workspace' USING ERRCODE = '22023';
    END IF;

    INSERT INTO parallax.maintenance_audit (workspace_id, operator_login, reason)
    VALUES (p_workspace, session_user, p_reason);
  END
  $$;

REVOKE ALL ON FUNCTION parallax.authenticate_request(bytea) FROM PUBLIC;
REVOKE ALL ON FUNCTION parallax.lock_current_source(uuid, uuid, bigint) FROM PUBLIC;
REVOKE ALL ON FUNCTION parallax.suspend_workspace(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION parallax.authenticate_request(bytea) TO parallax_request;
GRANT EXECUTE ON FUNCTION parallax.lock_current_source(uuid, uuid, bigint) TO parallax_worker;
GRANT EXECUTE ON FUNCTION parallax.suspend_workspace(uuid, text) TO parallax_maintenance;

-- migrate:down
DROP SCHEMA parallax CASCADE;
ALTER TABLE public.repo DROP CONSTRAINT repo_workspace_id_unique;
DELETE FROM public.role_scope
WHERE scope IN ('parallax:read', 'parallax:publish', 'parallax:review');
DROP ROLE parallax_request, parallax_worker, parallax_maintenance;
