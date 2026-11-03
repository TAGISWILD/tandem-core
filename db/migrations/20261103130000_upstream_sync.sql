-- migrate:up
-- Upstream sync engine (PLAN.md §8, §8.0) and dashboard plumbing.
--
-- Outbound: a push to refs/tandem/milestones/<name> queues a `promote` job
-- for every upstream link of the repo. The orchestrator pushes the milestone
-- to `tandem/<name>` upstream, opens or updates the PR/MR and posts gate
-- statuses.
--
-- Inbound: verified provider webhooks queue `inbound` jobs. The worker
-- fetches into refs/tandem/upstream/<link>/<branch>, drops echoes of Tandem's
-- own commits (Tandem-Origin trailers), and sends anything foreign through
-- the normal merge queue.

-- ── Merge queue: upstream refs, and an origin seq for trailers ─────────
ALTER TABLE merge_request DROP CONSTRAINT merge_request_ref_check;
ALTER TABLE merge_request ADD CONSTRAINT merge_request_ref_check
  CHECK (ref LIKE 'refs/tandem/agents/%' OR ref LIKE 'refs/tandem/upstream/%');
-- seq of the merge.queued event; merge commits carry it as `Tandem-Origin: <seq>`.
ALTER TABLE merge_request ADD COLUMN queued_seq bigint;

CREATE OR REPLACE FUNCTION tandem_merge_enqueue_as(
  p_workspace uuid, p_repo uuid, p_ref text, p_new text, p_pusher uuid)
  RETURNS bigint
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
  AS $$
DECLARE mid bigint; qseq bigint;
BEGIN
  UPDATE merge_request SET status = 'superseded', finished_at = now()
  WHERE repo_id = p_repo AND ref = p_ref AND status = 'queued';
  IF p_new !~ '[^0]' THEN
    RETURN NULL;
  END IF;
  INSERT INTO merge_request (workspace_id, repo_id, ref, sha, principal_id)
  VALUES (p_workspace, p_repo, p_ref, p_new, p_pusher)
  RETURNING id INTO mid;
  SELECT seq INTO qseq FROM tandem_append_event_as(p_workspace, 'repo:' || p_repo || '/merge', NULL, 'merge.queued',
    p_pusher, jsonb_build_object('merge_request_id', mid, 'repo_id', p_repo, 'ref', p_ref, 'sha', p_new,
                                 'target_ref', 'refs/heads/main', 'principal_id', p_pusher));
  UPDATE merge_request SET queued_seq = qseq WHERE id = mid;
  RETURN mid;
END $$;
REVOKE ALL ON FUNCTION tandem_merge_enqueue_as(uuid, uuid, text, text, uuid) FROM PUBLIC;

CREATE OR REPLACE FUNCTION tandem_merge_enqueue(p_repo uuid, p_ref text, p_old text, p_new text)
  RETURNS bigint
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
  AS $$
DECLARE ws uuid := tandem_current_workspace(); pusher uuid := tandem_current_principal(); link record;
BEGIN
  IF ws IS NULL OR pusher IS NULL THEN
    RAISE EXCEPTION 'tandem.workspace_id and tandem.principal_id must be set' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM repo WHERE id = p_repo AND workspace_id = ws) THEN
    RAISE EXCEPTION 'repo % not found in workspace', p_repo USING ERRCODE = '42704';
  END IF;

  PERFORM tandem_append_event_as(ws, 'repo:' || p_repo, NULL, 'git.ref.updated', pusher,
    jsonb_build_object('repo_id', p_repo, 'ref', p_ref, 'old_oid', p_old, 'new_oid', p_new, 'pusher', pusher));

  -- Milestones are promoted upstream (pre-receive keeps agents off these refs).
  IF p_ref LIKE 'refs/tandem/milestones/%' AND p_new ~ '[^0]' THEN
    FOR link IN SELECT id FROM upstream_link WHERE repo_id = p_repo LOOP
      INSERT INTO upstream_job (workspace_id, link_id, kind, milestone, sha)
      VALUES (ws, link.id, 'promote', substr(p_ref, length('refs/tandem/milestones/') + 1), p_new);
    END LOOP;
    RETURN NULL;
  END IF;

  IF p_ref NOT LIKE 'refs/tandem/agents/%' THEN
    RETURN NULL;
  END IF;
  RETURN tandem_merge_enqueue_as(ws, p_repo, p_ref, p_new, pusher);
END $$;

DROP FUNCTION tandem_merge_claim();
CREATE FUNCTION tandem_merge_claim()
  RETURNS TABLE (id bigint, workspace_id uuid, workspace_slug text, repo_id uuid, repo_name text,
                 ref text, sha text, target_ref text, principal_id uuid, queued_seq bigint)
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
    RETURN;
  END;
  RETURN QUERY
  SELECT job.id, job.workspace_id, w.slug::text, job.repo_id, r.name, job.ref, job.sha, job.target_ref,
         job.principal_id, job.queued_seq
  FROM repo r JOIN workspace w ON w.id = r.workspace_id WHERE r.id = job.repo_id;
END $$;
REVOKE ALL ON FUNCTION tandem_merge_claim() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION tandem_merge_claim() TO tandem_worker;

-- ── Upstream links (§8.0) ──────────────────────────────────────────────
CREATE TABLE upstream_link (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  repo_id uuid NOT NULL REFERENCES repo(id) ON DELETE CASCADE,
  provider text NOT NULL CHECK (provider IN ('github', 'gitlab')),
  api_base_url text NOT NULL,              -- https://api.github.com | https://gitlab.com/api/v4 | self-managed
  git_url text NOT NULL,                   -- clone URL, e.g. https://github.com/owner/repo.git
  remote_path text NOT NULL,               -- 'owner/name' | 'group/sub/project'
  credential_ref text NOT NULL CHECK (credential_ref ~ '^env:[A-Z][A-Z0-9_]*$'),  -- names secrets; never holds them
  target_branch text NOT NULL DEFAULT 'main',
  promote_policy text NOT NULL DEFAULT 'change_request' CHECK (promote_policy IN ('change_request', 'direct_ff')),
  last_upstream_sha text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (repo_id, provider, remote_path)
);

CREATE TYPE upstream_job_status AS ENUM ('queued', 'running', 'done', 'ignored', 'failed');
CREATE TABLE upstream_job (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  workspace_id uuid NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  link_id uuid NOT NULL REFERENCES upstream_link(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('promote', 'inbound')),
  milestone text,
  sha text NOT NULL CHECK (sha ~ '^[0-9a-f]{40}([0-9a-f]{24})?$'),
  status upstream_job_status NOT NULL DEFAULT 'queued',
  attempts int NOT NULL DEFAULT 0,
  result jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  started_at timestamptz,
  finished_at timestamptz,
  CHECK ((kind = 'promote') = (milestone IS NOT NULL))
);
CREATE INDEX upstream_job_queued ON upstream_job (id) WHERE status = 'queued';
-- One job at a time per link keeps PR updates and inbound merges ordered.
CREATE UNIQUE INDEX upstream_job_one_running_per_link ON upstream_job (link_id) WHERE status = 'running';

-- Webhook deliveries already seen (providers retry).
CREATE TABLE upstream_delivery (
  link_id uuid NOT NULL REFERENCES upstream_link(id) ON DELETE CASCADE,
  delivery_id text NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (link_id, delivery_id)
);

ALTER TABLE upstream_link ENABLE ROW LEVEL SECURITY;
ALTER TABLE upstream_job ENABLE ROW LEVEL SECURITY;
ALTER TABLE upstream_delivery ENABLE ROW LEVEL SECURITY;
CREATE POLICY upstream_link_tenant ON upstream_link FOR SELECT TO tandem_app USING (workspace_id = tandem_current_workspace());
CREATE POLICY upstream_job_tenant ON upstream_job FOR SELECT TO tandem_app USING (workspace_id = tandem_current_workspace());
CREATE POLICY upstream_link_worker ON upstream_link TO tandem_worker USING (true) WITH CHECK (true);
CREATE POLICY upstream_job_worker ON upstream_job TO tandem_worker USING (true) WITH CHECK (true);
CREATE POLICY upstream_delivery_worker ON upstream_delivery TO tandem_worker USING (true) WITH CHECK (true);
GRANT SELECT ON upstream_link, upstream_job TO tandem_app;
GRANT SELECT, UPDATE (last_upstream_sha) ON upstream_link TO tandem_worker;
GRANT SELECT, INSERT, UPDATE ON upstream_job, upstream_delivery TO tandem_worker;

CREATE FUNCTION tandem_upstream_claim()
  RETURNS TABLE (id bigint, kind text, milestone text, sha text, workspace_id uuid, workspace_slug text,
                 repo_id uuid, repo_name text, link_id uuid, provider text, api_base_url text, git_url text,
                 remote_path text, credential_ref text, target_branch text, promote_policy text,
                 last_upstream_sha text)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
  AS $$
#variable_conflict use_column
DECLARE job upstream_job;
BEGIN
  SELECT j.* INTO job FROM upstream_job j
  WHERE j.status = 'queued'
    AND NOT EXISTS (SELECT 1 FROM upstream_job r WHERE r.link_id = j.link_id AND r.status = 'running')
  ORDER BY j.id FOR UPDATE SKIP LOCKED LIMIT 1;
  IF NOT FOUND THEN RETURN; END IF;
  BEGIN
    UPDATE upstream_job SET status = 'running', started_at = now(), attempts = attempts + 1 WHERE id = job.id;
  EXCEPTION WHEN unique_violation THEN
    RETURN;
  END;
  RETURN QUERY
  SELECT job.id, job.kind, job.milestone, job.sha, job.workspace_id, w.slug::text, r.id, r.name, l.id, l.provider,
         l.api_base_url, l.git_url, l.remote_path, l.credential_ref, l.target_branch, l.promote_policy,
         l.last_upstream_sha
  FROM upstream_link l JOIN repo r ON r.id = l.repo_id JOIN workspace w ON w.id = r.workspace_id
  WHERE l.id = job.link_id;
END $$;

CREATE FUNCTION tandem_upstream_finish(p_id bigint, p_status upstream_job_status, p_result jsonb)
  RETURNS void
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
  AS $$
DECLARE job upstream_job; ev text;
BEGIN
  UPDATE upstream_job SET status = p_status, result = p_result, finished_at = now()
  WHERE id = p_id AND status = 'running' RETURNING * INTO job;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'upstream job % is not running', p_id USING ERRCODE = '55000';
  END IF;
  ev := CASE
    WHEN job.kind = 'promote' AND p_status = 'done' THEN 'upstream.promoted'
    WHEN job.kind = 'inbound' AND p_status = 'done' THEN 'upstream.updated'
    WHEN p_status = 'ignored' THEN 'upstream.echo_ignored'
    ELSE 'upstream.failed' END;
  PERFORM tandem_worker_event(job.workspace_id, 'upstream:' || job.link_id, ev,
    jsonb_build_object('job_id', job.id, 'link_id', job.link_id, 'kind', job.kind, 'milestone', job.milestone,
                       'sha', job.sha, 'status', p_status, 'result', p_result));
END $$;

-- Inbound changes go through the normal merge queue, as `upstream-sync`.
CREATE FUNCTION tandem_upstream_enqueue_merge(p_link uuid, p_ref text, p_sha text)
  RETURNS bigint
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
  AS $$
DECLARE l upstream_link;
BEGIN
  SELECT * INTO l FROM upstream_link WHERE id = p_link;
  IF NOT FOUND THEN RAISE EXCEPTION 'unknown upstream link %', p_link USING ERRCODE = '42704'; END IF;
  IF p_ref NOT LIKE 'refs/tandem/upstream/' || p_link || '/%' THEN
    RAISE EXCEPTION 'inbound refs live under refs/tandem/upstream/<link>/' USING ERRCODE = '22023';
  END IF;
  RETURN tandem_merge_enqueue_as(l.workspace_id, l.repo_id, p_ref, p_sha, tandem_service_principal('upstream-sync'));
END $$;

-- Webhook intake: dedupes by delivery id, queues an inbound job.
CREATE FUNCTION tandem_upstream_webhook(p_link uuid, p_delivery text, p_sha text)
  RETURNS bigint
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
  AS $$
DECLARE l upstream_link; jid bigint;
BEGIN
  SELECT * INTO l FROM upstream_link WHERE id = p_link;
  IF NOT FOUND THEN RAISE EXCEPTION 'unknown upstream link %', p_link USING ERRCODE = '42704'; END IF;
  INSERT INTO upstream_delivery (link_id, delivery_id) VALUES (p_link, p_delivery) ON CONFLICT DO NOTHING;
  IF NOT FOUND THEN RETURN NULL; END IF;  -- provider retry of a delivery we already took
  INSERT INTO upstream_job (workspace_id, link_id, kind, sha) VALUES (l.workspace_id, p_link, 'inbound', p_sha)
  RETURNING id INTO jid;
  RETURN jid;
END $$;

REVOKE ALL ON FUNCTION tandem_upstream_claim(), tandem_upstream_finish(bigint, upstream_job_status, jsonb),
  tandem_upstream_enqueue_merge(uuid, text, text), tandem_upstream_webhook(uuid, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION tandem_upstream_claim(), tandem_upstream_finish(bigint, upstream_job_status, jsonb),
  tandem_upstream_enqueue_merge(uuid, text, text), tandem_upstream_webhook(uuid, text, text) TO tandem_worker;

-- The promoter reports merge-queue gate results for a milestone commit.
CREATE POLICY merge_request_worker_read ON merge_request FOR SELECT TO tandem_worker USING (true);
GRANT SELECT ON merge_request TO tandem_worker;

-- ── Dashboard: short-lived WebSocket tickets ───────────────────────────
ALTER TABLE api_token DROP CONSTRAINT api_token_kind_check;
ALTER TABLE api_token ADD CONSTRAINT api_token_kind_check
  CHECK (kind IN ('pat', 'cli_session', 'web_session', 'ws_ticket', 'agent', 'service'));
-- events-gw verifies tickets and agent tokens itself, so it can scope each
-- socket to one workspace.
GRANT EXECUTE ON FUNCTION tandem_authenticate(bytea) TO tandem_relay;

-- migrate:down
REVOKE EXECUTE ON FUNCTION tandem_authenticate(bytea) FROM tandem_relay;
REVOKE SELECT ON merge_request FROM tandem_worker;
DROP POLICY merge_request_worker_read ON merge_request;
DELETE FROM api_token WHERE kind = 'ws_ticket';
ALTER TABLE api_token DROP CONSTRAINT api_token_kind_check;
ALTER TABLE api_token ADD CONSTRAINT api_token_kind_check
  CHECK (kind IN ('pat', 'cli_session', 'web_session', 'agent', 'service'));
DROP FUNCTION tandem_upstream_webhook(uuid, text, text);
DROP FUNCTION tandem_upstream_enqueue_merge(uuid, text, text);
DROP FUNCTION tandem_upstream_finish(bigint, upstream_job_status, jsonb);
DROP FUNCTION tandem_upstream_claim();
DROP TABLE upstream_delivery, upstream_job;
DROP TYPE upstream_job_status;
-- tandem_merge_enqueue references upstream_link; restore its Phase 7 body first.
CREATE OR REPLACE FUNCTION tandem_merge_enqueue(p_repo uuid, p_ref text, p_old text, p_new text)
  RETURNS bigint
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
  AS $$
DECLARE ws uuid := tandem_current_workspace(); pusher uuid := tandem_current_principal();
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
  RETURN tandem_merge_enqueue_as(ws, p_repo, p_ref, p_new, pusher);
END $$;
DROP TABLE upstream_link;
DROP FUNCTION tandem_merge_claim();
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
  ORDER BY m.id FOR UPDATE SKIP LOCKED LIMIT 1;
  IF NOT FOUND THEN RETURN; END IF;
  BEGIN
    UPDATE merge_request SET status = 'running', started_at = now(), attempts = attempts + 1 WHERE id = job.id;
  EXCEPTION WHEN unique_violation THEN
    RETURN;
  END;
  RETURN QUERY
  SELECT job.id, job.workspace_id, w.slug::text, job.repo_id, r.name, job.ref, job.sha, job.target_ref, job.principal_id
  FROM repo r JOIN workspace w ON w.id = r.workspace_id WHERE r.id = job.repo_id;
END $$;
REVOKE ALL ON FUNCTION tandem_merge_claim() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION tandem_merge_claim() TO tandem_worker;
DROP FUNCTION tandem_merge_enqueue_as(uuid, uuid, text, text, uuid);
ALTER TABLE merge_request DROP COLUMN queued_seq;
ALTER TABLE merge_request DROP CONSTRAINT merge_request_ref_check;
ALTER TABLE merge_request ADD CONSTRAINT merge_request_ref_check CHECK (ref LIKE 'refs/tandem/agents/%');
