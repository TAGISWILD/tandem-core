-- migrate:up
-- Sequential merge queue (PLAN.md Phase 7).
--
-- Agent pushes to refs/tandem/agents/* are enqueued by git-http's
-- post-receive hook (tandem_merge_enqueue, as the pushing principal under RLS).
-- The orchestrator's worker (role tandem_worker) claims jobs one repo at a
-- time and runs each through: compliance gate -> 3-way AST merge -> sandbox
-- verification of the merged tree -> compare-and-swap of the target ref.
-- Outcomes are emitted as events, so the pushing agent can self-correct.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'tandem_worker') THEN
    CREATE ROLE tandem_worker NOLOGIN;
  END IF;
END $$;
GRANT USAGE ON SCHEMA public TO tandem_worker;

CREATE TYPE merge_status AS ENUM (
  'queued', 'running', 'merged', 'rejected_compliance', 'rejected_verify', 'conflict', 'failed', 'superseded');

CREATE TABLE merge_request (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  workspace_id uuid NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  repo_id uuid NOT NULL REFERENCES repo(id) ON DELETE CASCADE,
  ref text NOT NULL CHECK (ref LIKE 'refs/tandem/agents/%'),
  sha text NOT NULL CHECK (sha ~ '^[0-9a-f]{40}([0-9a-f]{24})?$'),
  target_ref text NOT NULL DEFAULT 'refs/heads/main' CHECK (target_ref LIKE 'refs/heads/%'),
  principal_id uuid NOT NULL REFERENCES principal(id),
  status merge_status NOT NULL DEFAULT 'queued',
  attempts int NOT NULL DEFAULT 0,
  result jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  started_at timestamptz,
  finished_at timestamptz
);
CREATE INDEX merge_request_queued ON merge_request (id) WHERE status = 'queued';
CREATE INDEX merge_request_by_ref ON merge_request (repo_id, ref, id);
-- Sequential per repo, even with several workers.
CREATE UNIQUE INDEX merge_request_one_running_per_repo ON merge_request (repo_id) WHERE status = 'running';

ALTER TABLE merge_request ENABLE ROW LEVEL SECURITY;
CREATE POLICY merge_request_tenant_read ON merge_request FOR SELECT TO tandem_app
  USING (workspace_id = tandem_current_workspace());
GRANT SELECT ON merge_request TO tandem_app;

-- Service principals (e.g. the orchestrator) act as event authors.
CREATE FUNCTION tandem_service_principal(p_name text) RETURNS uuid
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
  AS $$
DECLARE pid uuid;
BEGIN
  SELECT id INTO pid FROM principal WHERE kind = 'service' AND external_ref = 'tandem:' || p_name;
  IF NOT FOUND THEN
    INSERT INTO principal (kind, display_name, external_ref) VALUES ('service', p_name, 'tandem:' || p_name)
    RETURNING id INTO pid;
  END IF;
  RETURN pid;
END $$;

-- ── Enqueue (git-http post-receive, as the pusher) ─────────────────────
CREATE FUNCTION tandem_merge_enqueue(p_repo uuid, p_ref text, p_old text, p_new text)
  RETURNS bigint
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
  AS $$
DECLARE ws uuid := tandem_current_workspace(); pusher uuid := tandem_current_principal(); mid bigint;
BEGIN
  IF ws IS NULL OR pusher IS NULL THEN
    RAISE EXCEPTION 'tandem.workspace_id and tandem.principal_id must be set' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM repo WHERE id = p_repo AND workspace_id = ws) THEN
    RAISE EXCEPTION 'repo % not found in workspace', p_repo USING ERRCODE = '42704';
  END IF;

  PERFORM tandem_append_event_as(ws, 'repo:' || p_repo, NULL, 'git.ref.updated', pusher,
    jsonb_build_object('repo_id', p_repo, 'ref', p_ref, 'old_oid', p_old, 'new_oid', p_new, 'pusher', pusher));

  IF p_ref NOT LIKE 'refs/tandem/agents/%' THEN
    RETURN NULL;
  END IF;
  -- A newer push to the same ref replaces anything still waiting.
  UPDATE merge_request SET status = 'superseded', finished_at = now()
  WHERE repo_id = p_repo AND ref = p_ref AND status = 'queued';
  IF p_new !~ '[^0]' THEN
    RETURN NULL; -- ref deleted
  END IF;

  INSERT INTO merge_request (workspace_id, repo_id, ref, sha, principal_id)
  VALUES (ws, p_repo, p_ref, p_new, pusher)
  RETURNING id INTO mid;
  PERFORM tandem_append_event_as(ws, 'repo:' || p_repo || '/merge', NULL, 'merge.queued', pusher,
    jsonb_build_object('merge_request_id', mid, 'repo_id', p_repo, 'ref', p_ref, 'sha', p_new,
                       'target_ref', 'refs/heads/main', 'principal_id', pusher));
  RETURN mid;
END $$;

-- ── Worker API (role tandem_worker) ────────────────────────────────────
CREATE FUNCTION tandem_merge_claim()
  RETURNS TABLE (id bigint, workspace_id uuid, workspace_slug text, repo_id uuid, repo_name text,
                 ref text, sha text, target_ref text, principal_id uuid)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
  AS $$
#variable_conflict use_column
DECLARE job merge_request;
BEGIN
  SELECT m.* INTO job FROM merge_request m
  WHERE m.status = 'queued'
    AND NOT EXISTS (SELECT 1 FROM merge_request r WHERE r.repo_id = m.repo_id AND r.status = 'running')
  ORDER BY m.id
  FOR UPDATE SKIP LOCKED
  LIMIT 1;
  IF NOT FOUND THEN RETURN; END IF;

  BEGIN
    UPDATE merge_request SET status = 'running', started_at = now(), attempts = attempts + 1 WHERE id = job.id;
  EXCEPTION WHEN unique_violation THEN
    RETURN; -- another worker started this repo first
  END;

  RETURN QUERY
  SELECT job.id, job.workspace_id, w.slug::text, job.repo_id, r.name, job.ref, job.sha, job.target_ref, job.principal_id
  FROM repo r JOIN workspace w ON w.id = r.workspace_id WHERE r.id = job.repo_id;
END $$;

CREATE FUNCTION tandem_worker_event(p_workspace uuid, p_stream text, p_type text, p_payload jsonb)
  RETURNS bigint
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
  AS $$
DECLARE s bigint;
BEGIN
  SELECT seq INTO s FROM tandem_append_event_as(p_workspace, p_stream, NULL, p_type,
    tandem_service_principal('orchestrator'), p_payload);
  RETURN s;
END $$;

CREATE FUNCTION tandem_merge_finish(p_id bigint, p_status merge_status, p_result jsonb)
  RETURNS void
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
  AS $$
DECLARE job merge_request; ev text;
BEGIN
  IF p_status IN ('queued', 'running', 'superseded') THEN
    RAISE EXCEPTION 'finish needs a terminal status, got %', p_status USING ERRCODE = '22023';
  END IF;
  UPDATE merge_request SET status = p_status, result = p_result, finished_at = now()
  WHERE id = p_id AND status = 'running'
  RETURNING * INTO job;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'merge request % is not running', p_id USING ERRCODE = '55000';
  END IF;
  ev := CASE p_status
    WHEN 'merged' THEN 'merge.completed'
    WHEN 'conflict' THEN 'merge.conflict'
    WHEN 'failed' THEN 'merge.failed'
    ELSE 'merge.rejected' END;
  PERFORM tandem_worker_event(job.workspace_id, 'repo:' || job.repo_id || '/merge', ev,
    jsonb_build_object('merge_request_id', job.id, 'repo_id', job.repo_id, 'ref', job.ref, 'sha', job.sha,
                       'target_ref', job.target_ref, 'principal_id', job.principal_id,
                       'status', p_status, 'result', p_result));
END $$;

-- Target ref moved under us (e.g. a human push): retry, up to 3 attempts.
CREATE FUNCTION tandem_merge_requeue(p_id bigint, p_reason text)
  RETURNS boolean
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
  AS $$
BEGIN
  UPDATE merge_request SET status = 'queued', started_at = NULL,
    result = jsonb_build_object('requeued', p_reason)
  WHERE id = p_id AND status = 'running' AND attempts < 3;
  IF FOUND THEN RETURN true; END IF;
  PERFORM tandem_merge_finish(p_id, 'failed', jsonb_build_object('error', p_reason, 'attempts', 3));
  RETURN false;
END $$;

-- Worker crash recovery: jobs stuck in running go back to the queue.
CREATE FUNCTION tandem_merge_recover(p_stale interval DEFAULT interval '15 minutes')
  RETURNS int
  LANGUAGE sql SECURITY DEFINER SET search_path = public, pg_temp
  AS $$
  WITH r AS (
    UPDATE merge_request SET status = 'queued', started_at = NULL
    WHERE status = 'running' AND started_at < now() - p_stale
    RETURNING 1
  ) SELECT count(*)::int FROM r
$$;

REVOKE ALL ON FUNCTION
  tandem_service_principal(text),
  tandem_merge_enqueue(uuid, text, text, text),
  tandem_merge_claim(),
  tandem_worker_event(uuid, text, text, jsonb),
  tandem_merge_finish(bigint, merge_status, jsonb),
  tandem_merge_requeue(bigint, text),
  tandem_merge_recover(interval)
FROM PUBLIC;
GRANT EXECUTE ON FUNCTION tandem_merge_enqueue(uuid, text, text, text) TO tandem_app;
GRANT EXECUTE ON FUNCTION
  tandem_merge_claim(),
  tandem_worker_event(uuid, text, text, jsonb),
  tandem_merge_finish(bigint, merge_status, jsonb),
  tandem_merge_requeue(bigint, text),
  tandem_merge_recover(interval)
TO tandem_worker;

-- migrate:down
DROP FUNCTION tandem_merge_recover(interval);
DROP FUNCTION tandem_merge_requeue(bigint, text);
DROP FUNCTION tandem_merge_finish(bigint, merge_status, jsonb);
DROP FUNCTION tandem_worker_event(uuid, text, text, jsonb);
DROP FUNCTION tandem_merge_claim();
DROP FUNCTION tandem_merge_enqueue(uuid, text, text, text);
DROP FUNCTION tandem_service_principal(text);
DROP TABLE merge_request;
DROP TYPE merge_status;
