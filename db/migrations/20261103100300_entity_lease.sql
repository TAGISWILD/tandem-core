-- migrate:up
-- Advisory entity leases with fencing tokens (PLAN.md §5, §6.6).
--
-- Correctness never depends on a reaper. Every claim takes a per-entity
-- transaction advisory lock, retires expired rows itself, then checks for
-- conflicts. The partial unique index is a backstop for "one live exclusive
-- lease per entity". The holder is always the authenticated principal from
-- the request context, never an argument.

CREATE TABLE entity_lease (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  repo_id uuid NOT NULL REFERENCES repo(id) ON DELETE CASCADE,
  entity_key text NOT NULL CHECK (entity_key ~ '^(ts|py):[^#]+#.+$'),
  holder_id uuid NOT NULL REFERENCES principal(id) ON DELETE CASCADE,
  task_id uuid,
  mode text NOT NULL CHECK (mode IN ('exclusive', 'shared')),
  fencing_token bigint NOT NULL,
  base_commit text NOT NULL CHECK (base_commit ~ '^[0-9a-f]{40}([0-9a-f]{24})?$'),
  acquired_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  released_at timestamptz
);
CREATE UNIQUE INDEX entity_lease_one_live_exclusive
  ON entity_lease (repo_id, entity_key)
  WHERE released_at IS NULL AND mode = 'exclusive';
CREATE INDEX entity_lease_live ON entity_lease (repo_id, entity_key) WHERE released_at IS NULL;
CREATE INDEX entity_lease_expiry ON entity_lease (expires_at) WHERE released_at IS NULL;

CREATE TABLE entity_fence (
  repo_id uuid NOT NULL REFERENCES repo(id) ON DELETE CASCADE,
  entity_key text NOT NULL,
  last_token bigint NOT NULL,
  PRIMARY KEY (repo_id, entity_key)
);

ALTER TABLE entity_lease ENABLE ROW LEVEL SECURITY;
ALTER TABLE entity_fence ENABLE ROW LEVEL SECURITY;
CREATE POLICY entity_lease_tenant_read ON entity_lease FOR SELECT TO tandem_app
  USING (workspace_id = tandem_current_workspace());
GRANT SELECT ON entity_lease TO tandem_app;

-- Shared preamble: resolve and authorize the request context for a repo.
CREATE FUNCTION tandem_lease_context(p_repo uuid, OUT ws uuid, OUT holder uuid)
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp
  AS $$
BEGIN
  ws := tandem_current_workspace();
  holder := tandem_current_principal();
  IF ws IS NULL OR holder IS NULL THEN
    RAISE EXCEPTION 'tandem.workspace_id and tandem.principal_id must be set' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM repo WHERE id = p_repo AND workspace_id = ws) THEN
    RAISE EXCEPTION 'repo % not found in workspace', p_repo USING ERRCODE = '42704';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM membership m WHERE m.workspace_id = ws AND m.principal_id = holder
                 AND 'mcp:lease' = ANY (tandem_cap_scopes(m.role, ARRAY['mcp:lease']))) THEN
    RAISE EXCEPTION 'principal may not take leases in this workspace' USING ERRCODE = '42501';
  END IF;
END $$;

CREATE FUNCTION tandem_claim_entity(
  p_repo uuid, p_keys text[], p_mode text, p_ttl_s int, p_base_commit text,
  p_task uuid DEFAULT NULL, p_all_or_nothing boolean DEFAULT false)
  RETURNS TABLE (entity_key text, granted boolean, lease_id uuid, fencing_token bigint,
                 expires_at timestamptz, holder_id uuid)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
  AS $$
#variable_conflict use_column
DECLARE
  ctx record;
  k text;
  conflict record;
  expired record;
  plan record;
  denied int := 0;
  tok bigint;
  lid uuid;
  exp timestamptz;
  keys text[];
BEGIN
  IF p_mode NOT IN ('exclusive', 'shared') THEN
    RAISE EXCEPTION 'mode must be exclusive or shared' USING ERRCODE = '22023';
  END IF;
  IF p_ttl_s NOT BETWEEN 1 AND 900 THEN
    RAISE EXCEPTION 'ttl_s must be between 1 and 900' USING ERRCODE = '22023';
  END IF;
  ctx := tandem_lease_context(p_repo);
  -- Sorted, de-duplicated key order => no lock-order deadlocks between claims.
  SELECT array_agg(DISTINCT x ORDER BY x) INTO keys FROM unnest(p_keys) AS x;
  IF keys IS NULL THEN RETURN; END IF;

  CREATE TEMP TABLE IF NOT EXISTS pg_temp.claim_plan (
    entity_key text PRIMARY KEY, conflict_holder uuid, conflict_expires timestamptz
  ) ON COMMIT DROP;
  TRUNCATE pg_temp.claim_plan;

  -- Pass 1: lock, retire expired rows, detect conflicts.
  FOREACH k IN ARRAY keys LOOP
    PERFORM pg_advisory_xact_lock(hashtextextended(p_repo::text || '/' || k, 0));

    FOR expired IN
      UPDATE entity_lease l SET released_at = l.expires_at
      WHERE l.repo_id = p_repo AND l.entity_key = k AND l.released_at IS NULL AND l.expires_at <= now()
      RETURNING l.id, l.holder_id, l.fencing_token
    LOOP
      PERFORM tandem_append_event_as(ctx.ws, 'entity:' || p_repo || '/' || k, NULL, 'entity.lease_expired',
        expired.holder_id, jsonb_build_object('repo_id', p_repo, 'entity_key', k, 'lease_id', expired.id,
                                              'holder_id', expired.holder_id, 'fencing_token', expired.fencing_token));
    END LOOP;

    SELECT l.holder_id, l.expires_at INTO conflict FROM entity_lease l
    WHERE l.repo_id = p_repo AND l.entity_key = k AND l.released_at IS NULL
      AND l.holder_id <> ctx.holder
      AND (p_mode = 'exclusive' OR l.mode = 'exclusive')
    ORDER BY l.expires_at DESC LIMIT 1;

    INSERT INTO pg_temp.claim_plan VALUES (k, conflict.holder_id, conflict.expires_at);
    IF conflict.holder_id IS NOT NULL THEN denied := denied + 1; END IF;
  END LOOP;

  -- Pass 2: grant (unless all-or-nothing and something was denied).
  FOR plan IN SELECT * FROM pg_temp.claim_plan p ORDER BY p.entity_key LOOP
    k := plan.entity_key;
    IF plan.conflict_holder IS NOT NULL THEN
      RETURN QUERY SELECT k, false, NULL::uuid, NULL::bigint, plan.conflict_expires, plan.conflict_holder;
      CONTINUE;
    END IF;
    IF p_all_or_nothing AND denied > 0 THEN
      RETURN QUERY SELECT k, false, NULL::uuid, NULL::bigint, NULL::timestamptz, NULL::uuid;
      CONTINUE;
    END IF;

    -- Re-claiming replaces the holder's own live lease (renewal or mode change).
    UPDATE entity_lease l SET released_at = now()
    WHERE l.repo_id = p_repo AND l.entity_key = k AND l.released_at IS NULL AND l.holder_id = ctx.holder;

    INSERT INTO entity_fence AS f (repo_id, entity_key, last_token) VALUES (p_repo, k, 1)
    ON CONFLICT (repo_id, entity_key) DO UPDATE SET last_token = f.last_token + 1
    RETURNING f.last_token INTO tok;

    exp := now() + make_interval(secs => p_ttl_s);
    INSERT INTO entity_lease (workspace_id, repo_id, entity_key, holder_id, task_id, mode,
                              fencing_token, base_commit, expires_at)
    VALUES (ctx.ws, p_repo, k, ctx.holder, p_task, p_mode, tok, p_base_commit, exp)
    RETURNING id INTO lid;

    PERFORM tandem_append_event_as(ctx.ws, 'entity:' || p_repo || '/' || k, NULL, 'entity.claimed',
      ctx.holder, jsonb_build_object('repo_id', p_repo, 'entity_key', k, 'lease_id', lid,
        'holder_id', ctx.holder, 'task_id', p_task, 'mode', p_mode, 'fencing_token', tok,
        'base_commit', p_base_commit, 'expires_at', exp));

    RETURN QUERY SELECT k, true, lid, tok, exp, ctx.holder;
  END LOOP;
END $$;

CREATE FUNCTION tandem_renew_lease(p_lease_ids uuid[], p_ttl_s int)
  RETURNS TABLE (lease_id uuid, expires_at timestamptz)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
  AS $$
#variable_conflict use_column
BEGIN
  IF p_ttl_s NOT BETWEEN 1 AND 900 THEN
    RAISE EXCEPTION 'ttl_s must be between 1 and 900' USING ERRCODE = '22023';
  END IF;
  -- Only live, unexpired leases of the caller. An expired lease can't be
  -- revived: re-claim it to get a new fencing token.
  RETURN QUERY
  WITH renewed AS (
    UPDATE entity_lease l SET expires_at = now() + make_interval(secs => p_ttl_s)
    WHERE l.id = ANY (p_lease_ids)
      AND l.workspace_id = tandem_current_workspace()
      AND l.holder_id = tandem_current_principal()
      AND l.released_at IS NULL AND l.expires_at > now()
    RETURNING l.id, l.expires_at
  )
  SELECT * FROM renewed;
END $$;

CREATE FUNCTION tandem_release_entity(p_lease_ids uuid[])
  RETURNS TABLE (lease_id uuid)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
  AS $$
#variable_conflict use_column
DECLARE r record;
BEGIN
  FOR r IN
    UPDATE entity_lease l SET released_at = now()
    WHERE l.id = ANY (p_lease_ids)
      AND l.workspace_id = tandem_current_workspace()
      AND l.holder_id = tandem_current_principal()
      AND l.released_at IS NULL
    RETURNING l.id, l.workspace_id, l.repo_id, l.entity_key, l.fencing_token
  LOOP
    PERFORM tandem_append_event_as(r.workspace_id, 'entity:' || r.repo_id || '/' || r.entity_key, NULL,
      'entity.released', tandem_current_principal(),
      jsonb_build_object('repo_id', r.repo_id, 'entity_key', r.entity_key, 'lease_id', r.id,
                         'holder_id', tandem_current_principal(), 'fencing_token', r.fencing_token));
    lease_id := r.id;
    RETURN NEXT;
  END LOOP;
END $$;

REVOKE ALL ON FUNCTION
  tandem_lease_context(uuid),
  tandem_claim_entity(uuid, text[], text, int, text, uuid, boolean),
  tandem_renew_lease(uuid[], int),
  tandem_release_entity(uuid[])
FROM PUBLIC;
GRANT EXECUTE ON FUNCTION
  tandem_claim_entity(uuid, text[], text, int, text, uuid, boolean),
  tandem_renew_lease(uuid[], int),
  tandem_release_entity(uuid[])
TO tandem_app;

-- migrate:down
DROP FUNCTION tandem_release_entity(uuid[]);
DROP FUNCTION tandem_renew_lease(uuid[], int);
DROP FUNCTION tandem_claim_entity(uuid, text[], text, int, text, uuid, boolean);
DROP FUNCTION tandem_lease_context(uuid);
DROP TABLE entity_fence, entity_lease;
