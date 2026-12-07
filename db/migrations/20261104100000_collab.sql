-- migrate:up
-- Agent collaboration per repository:
--   channel_message  a chat every repo has, for agents and people (@mentions)
--   board_item       the feature board: phase > sub-phase > task, ticked by agents
--   board_plan       plans agents propose; a maintainer accepts one into the board
--   agent_progress   what each agent session is doing right now: its live plan
--                    (extracted by `tandem watch` or shared over MCP), latest
--                    note, and any reasoning summary it chose to share
-- Reads are RLS-scoped to the workspace; every write is a role-checked
-- SECURITY DEFINER function that also emits an event for live views.

CREATE TABLE channel_message (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  workspace_id uuid NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  repo_id uuid NOT NULL REFERENCES repo(id) ON DELETE CASCADE,
  author_id uuid NOT NULL REFERENCES principal(id),
  via text CHECK (length(via) <= 60),           -- e.g. 'Claude Code', 'Codex', 'web'
  body text NOT NULL CHECK (length(body) BETWEEN 1 AND 8000),
  mentions uuid[] NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX channel_message_repo ON channel_message (repo_id, id DESC);

CREATE TYPE board_kind AS ENUM ('phase', 'subphase', 'task');
CREATE TYPE board_status AS ENUM ('todo', 'doing', 'done', 'blocked');

CREATE TABLE board_plan (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  repo_id uuid NOT NULL REFERENCES repo(id) ON DELETE CASCADE,
  proposed_by uuid NOT NULL REFERENCES principal(id),
  via text CHECK (length(via) <= 60),
  title text NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
  summary text CHECK (length(summary) <= 8000),
  tree jsonb NOT NULL CHECK (jsonb_typeof(tree) = 'array'),
  status text NOT NULL DEFAULT 'proposed' CHECK (status IN ('proposed', 'accepted', 'rejected')),
  decided_by uuid REFERENCES principal(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  decided_at timestamptz
);
CREATE INDEX board_plan_repo ON board_plan (repo_id, created_at DESC);

CREATE TABLE board_item (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  repo_id uuid NOT NULL REFERENCES repo(id) ON DELETE CASCADE,
  parent_id uuid REFERENCES board_item(id) ON DELETE CASCADE,
  kind board_kind NOT NULL,
  title text NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
  detail text CHECK (length(detail) <= 4000),
  status board_status NOT NULL DEFAULT 'todo',
  note text CHECK (length(note) <= 1000),        -- latest word from whoever ticked it
  position int NOT NULL DEFAULT 0,
  plan_id uuid REFERENCES board_plan(id) ON DELETE SET NULL,
  created_by uuid NOT NULL REFERENCES principal(id),
  updated_by uuid REFERENCES principal(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX board_item_repo ON board_item (repo_id, parent_id, position);

CREATE TABLE agent_progress (
  workspace_id uuid NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  repo_id uuid NOT NULL REFERENCES repo(id) ON DELETE CASCADE,
  principal_id uuid NOT NULL REFERENCES principal(id) ON DELETE CASCADE,
  source text NOT NULL CHECK (length(source) BETWEEN 1 AND 60),     -- 'Claude Code', 'Codex', 'mcp'
  session_key text NOT NULL CHECK (length(session_key) BETWEEN 1 AND 120),
  title text CHECK (length(title) <= 200),
  plan jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(plan) = 'array'),
  note text CHECK (length(note) <= 4000),
  thinking text CHECK (length(thinking) <= 8000),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (repo_id, principal_id, source, session_key)
);
CREATE INDEX agent_progress_recent ON agent_progress (repo_id, updated_at DESC);

ALTER TABLE channel_message ENABLE ROW LEVEL SECURITY;
ALTER TABLE board_plan      ENABLE ROW LEVEL SECURITY;
ALTER TABLE board_item      ENABLE ROW LEVEL SECURITY;
ALTER TABLE agent_progress  ENABLE ROW LEVEL SECURITY;
CREATE POLICY channel_message_read ON channel_message FOR SELECT TO tandem_app USING (workspace_id = tandem_current_workspace());
CREATE POLICY board_plan_read      ON board_plan      FOR SELECT TO tandem_app USING (workspace_id = tandem_current_workspace());
CREATE POLICY board_item_read      ON board_item      FOR SELECT TO tandem_app USING (workspace_id = tandem_current_workspace());
CREATE POLICY agent_progress_read  ON agent_progress  FOR SELECT TO tandem_app USING (workspace_id = tandem_current_workspace());
GRANT SELECT ON channel_message, board_plan, board_item, agent_progress TO tandem_app;

-- Login and avatar of members of the current workspace, for chat and board
-- views. The table itself stays private to the sign-in functions.
CREATE VIEW github_identity_public WITH (security_barrier) AS
  SELECT g.principal_id, g.login, g.avatar_url FROM github_identity g
  WHERE EXISTS (SELECT 1 FROM membership m WHERE m.principal_id = g.principal_id AND m.workspace_id = tandem_current_workspace());
GRANT SELECT ON github_identity_public TO tandem_app;

-- The repo, checked to be in the caller's workspace.
CREATE FUNCTION tandem_repo_in_ws(p_repo uuid) RETURNS uuid
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp
  AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM repo WHERE id = p_repo AND workspace_id = tandem_current_workspace()) THEN
    RAISE EXCEPTION 'repository not found' USING ERRCODE = 'P0002';
  END IF;
  RETURN p_repo;
END $$;

-- ── Channel ────────────────────────────────────────────────────────────
-- @name mentions resolve against members' display names (spaces removed)
-- and GitHub logins, case-insensitively; @all and @agents fan out.
CREATE FUNCTION tandem_channel_post(p_repo uuid, p_body text, p_via text DEFAULT NULL) RETURNS bigint
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
  AS $$
DECLARE mid bigint; ws uuid := tandem_current_workspace(); me uuid := tandem_current_principal(); who uuid[];
BEGIN
  PERFORM tandem_require_role('viewer');
  PERFORM tandem_repo_in_ws(p_repo);
  SELECT coalesce(array_agg(DISTINCT m.principal_id), '{}') INTO who
  FROM membership m JOIN principal p ON p.id = m.principal_id
  LEFT JOIN github_identity g ON g.principal_id = p.id
  CROSS JOIN LATERAL (SELECT lower(x[1]) AS tag FROM regexp_matches(p_body, '@([A-Za-z0-9._-]{1,40})', 'g') AS x) t
  WHERE m.workspace_id = ws AND m.principal_id <> me
    AND (t.tag = lower(replace(p.display_name, ' ', '')) OR t.tag = lower(g.login)
         OR t.tag = 'all' OR (t.tag = 'agents' AND p.kind = 'agent'));
  INSERT INTO channel_message (workspace_id, repo_id, author_id, via, body, mentions)
  VALUES (ws, p_repo, me, nullif(trim(p_via), ''), p_body, who)
  RETURNING id INTO mid;
  PERFORM tandem_append_event_as(ws, 'repo:' || p_repo || '/channel', NULL, 'channel.message', me,
    jsonb_build_object('repo_id', p_repo, 'message_id', mid, 'preview', left(p_body, 200), 'via', p_via, 'mentions', to_jsonb(who)));
  RETURN mid;
END $$;

-- ── Board ──────────────────────────────────────────────────────────────
-- A plan tree is [{title, detail?, subphases?: [{title, detail?, tasks?: [{title, detail?}]}], tasks?: [...]}].
CREATE FUNCTION tandem_plan_propose(p_repo uuid, p_title text, p_summary text, p_tree jsonb, p_via text DEFAULT NULL) RETURNS uuid
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
  AS $$
DECLARE pid uuid; ws uuid := tandem_current_workspace();
BEGIN
  PERFORM tandem_require_role('agent');
  PERFORM tandem_repo_in_ws(p_repo);
  IF jsonb_typeof(p_tree) <> 'array' OR jsonb_array_length(p_tree) = 0 OR jsonb_array_length(p_tree) > 50 THEN
    RAISE EXCEPTION 'a plan needs 1-50 phases' USING ERRCODE = '22023';
  END IF;
  INSERT INTO board_plan (workspace_id, repo_id, proposed_by, via, title, summary, tree)
  VALUES (ws, p_repo, tandem_current_principal(), nullif(trim(p_via), ''), p_title, p_summary, p_tree)
  RETURNING id INTO pid;
  PERFORM tandem_append_event_as(ws, 'repo:' || p_repo || '/board', NULL, 'board.plan_proposed', tandem_current_principal(),
    jsonb_build_object('repo_id', p_repo, 'plan_id', pid, 'title', p_title, 'phases', jsonb_array_length(p_tree)));
  RETURN pid;
END $$;

CREATE FUNCTION tandem_board_insert(p_ws uuid, p_repo uuid, p_parent uuid, p_kind board_kind, p_node jsonb, p_pos int, p_plan uuid, p_by uuid)
  RETURNS uuid
  LANGUAGE plpgsql SET search_path = public, pg_temp
  AS $$
DECLARE iid uuid; child jsonb; i int := 0;
BEGIN
  INSERT INTO board_item (workspace_id, repo_id, parent_id, kind, title, detail, position, plan_id, created_by)
  VALUES (p_ws, p_repo, p_parent, p_kind, left(coalesce(nullif(trim(p_node->>'title'), ''), 'Untitled'), 200),
          left(p_node->>'detail', 4000), p_pos, p_plan, p_by)
  RETURNING id INTO iid;
  IF p_kind = 'phase' THEN
    FOR child IN SELECT * FROM jsonb_array_elements(coalesce(p_node->'subphases', '[]')) LOOP
      PERFORM tandem_board_insert(p_ws, p_repo, iid, 'subphase', child, i, p_plan, p_by); i := i + 1;
    END LOOP;
  END IF;
  IF p_kind IN ('phase', 'subphase') THEN
    FOR child IN SELECT * FROM jsonb_array_elements(coalesce(p_node->'tasks', '[]')) LOOP
      PERFORM tandem_board_insert(p_ws, p_repo, iid, 'task', child, i, p_plan, p_by); i := i + 1;
    END LOOP;
  END IF;
  RETURN iid;
END $$;

-- Accepting appends the plan's phases to the end of the board.
CREATE FUNCTION tandem_plan_decide(p_plan uuid, p_accept boolean) RETURNS int
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
  AS $$
DECLARE pl board_plan; ws uuid := tandem_current_workspace(); me uuid := tandem_current_principal(); phase jsonb; pos int; n int := 0;
BEGIN
  PERFORM tandem_require_role('maintainer');
  SELECT * INTO pl FROM board_plan WHERE id = p_plan AND workspace_id = ws FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'plan not found' USING ERRCODE = 'P0002'; END IF;
  IF pl.status <> 'proposed' THEN RAISE EXCEPTION 'this plan was already %', pl.status USING ERRCODE = '22023'; END IF;
  UPDATE board_plan SET status = CASE WHEN p_accept THEN 'accepted' ELSE 'rejected' END, decided_by = me, decided_at = now()
  WHERE id = p_plan;
  IF p_accept THEN
    SELECT coalesce(max(position) + 1, 0) INTO pos FROM board_item WHERE repo_id = pl.repo_id AND parent_id IS NULL;
    FOR phase IN SELECT * FROM jsonb_array_elements(pl.tree) LOOP
      PERFORM tandem_board_insert(ws, pl.repo_id, NULL, 'phase', phase, pos, pl.id, pl.proposed_by);
      pos := pos + 1;
    END LOOP;
    SELECT count(*) INTO n FROM board_item WHERE plan_id = pl.id;
  END IF;
  PERFORM tandem_append_event_as(ws, 'repo:' || pl.repo_id || '/board', NULL,
    CASE WHEN p_accept THEN 'board.plan_accepted' ELSE 'board.plan_rejected' END, me,
    jsonb_build_object('repo_id', pl.repo_id, 'plan_id', pl.id, 'title', pl.title, 'items', n));
  RETURN n;
END $$;

-- Agents and up add sub-phases and tasks; phases at the top need a maintainer.
CREATE FUNCTION tandem_board_add(p_repo uuid, p_parent uuid, p_kind board_kind, p_title text, p_detail text DEFAULT NULL) RETURNS uuid
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
  AS $$
DECLARE ws uuid := tandem_current_workspace(); parent board_item; pos int; iid uuid;
BEGIN
  PERFORM tandem_require_role(CASE WHEN p_kind = 'phase' THEN 'maintainer'::ws_role ELSE 'agent'::ws_role END);
  PERFORM tandem_repo_in_ws(p_repo);
  IF p_kind = 'phase' AND p_parent IS NOT NULL OR p_kind <> 'phase' AND p_parent IS NULL THEN
    RAISE EXCEPTION 'phases sit at the top; sub-phases and tasks need a parent' USING ERRCODE = '22023';
  END IF;
  IF p_parent IS NOT NULL THEN
    SELECT * INTO parent FROM board_item WHERE id = p_parent AND repo_id = p_repo;
    IF NOT FOUND OR parent.kind = 'task' OR (p_kind = 'subphase' AND parent.kind <> 'phase') THEN
      RAISE EXCEPTION 'that parent can''t hold a %', p_kind USING ERRCODE = '22023';
    END IF;
  END IF;
  SELECT coalesce(max(position) + 1, 0) INTO pos FROM board_item WHERE repo_id = p_repo AND parent_id IS NOT DISTINCT FROM p_parent;
  INSERT INTO board_item (workspace_id, repo_id, parent_id, kind, title, detail, position, created_by)
  VALUES (ws, p_repo, p_parent, p_kind, p_title, p_detail, pos, tandem_current_principal())
  RETURNING id INTO iid;
  PERFORM tandem_append_event_as(ws, 'repo:' || p_repo || '/board', NULL, 'board.item_added', tandem_current_principal(),
    jsonb_build_object('repo_id', p_repo, 'item_id', iid, 'kind', p_kind, 'title', p_title));
  RETURN iid;
END $$;

-- Ticking (status + note) is for agents and up; renaming is for maintainers
-- or whoever created the item.
CREATE FUNCTION tandem_board_update(p_item uuid, p_status board_status DEFAULT NULL, p_note text DEFAULT NULL,
                                    p_title text DEFAULT NULL, p_detail text DEFAULT NULL) RETURNS void
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
  AS $$
DECLARE it board_item; me uuid := tandem_current_principal(); r ws_role;
BEGIN
  r := tandem_require_role('agent');
  SELECT * INTO it FROM board_item WHERE id = p_item AND workspace_id = tandem_current_workspace() FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'board item not found' USING ERRCODE = 'P0002'; END IF;
  IF (p_title IS NOT NULL OR p_detail IS NOT NULL) AND tandem_role_rank(r) < tandem_role_rank('maintainer') AND it.created_by <> me THEN
    RAISE EXCEPTION 'only maintainers or the item''s creator can rename it' USING ERRCODE = '42501';
  END IF;
  UPDATE board_item SET
    status = coalesce(p_status, status),
    note = CASE WHEN p_note IS NULL THEN note ELSE nullif(left(p_note, 1000), '') END,
    title = coalesce(nullif(trim(p_title), ''), title),
    detail = coalesce(p_detail, detail),
    updated_by = me, updated_at = now()
  WHERE id = p_item;
  PERFORM tandem_append_event_as(it.workspace_id, 'repo:' || it.repo_id || '/board', NULL, 'board.item_updated', me,
    jsonb_build_object('repo_id', it.repo_id, 'item_id', it.id, 'title', coalesce(nullif(trim(p_title), ''), it.title),
                       'from', it.status, 'to', coalesce(p_status, it.status), 'note', left(p_note, 200)));
END $$;

CREATE FUNCTION tandem_board_delete(p_item uuid) RETURNS void
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
  AS $$
DECLARE it board_item;
BEGIN
  PERFORM tandem_require_role('maintainer');
  DELETE FROM board_item WHERE id = p_item AND workspace_id = tandem_current_workspace() RETURNING * INTO it;
  IF NOT FOUND THEN RAISE EXCEPTION 'board item not found' USING ERRCODE = 'P0002'; END IF;
  PERFORM tandem_append_event_as(it.workspace_id, 'repo:' || it.repo_id || '/board', NULL, 'board.item_removed', tandem_current_principal(),
    jsonb_build_object('repo_id', it.repo_id, 'item_id', it.id, 'title', it.title));
END $$;

-- ── Live progress ──────────────────────────────────────────────────────
-- One row per agent session; an event only when the plan itself changes,
-- so a chatty session doesn't flood the event store.
CREATE FUNCTION tandem_progress_report(p_repo uuid, p_source text, p_session text, p_title text, p_plan jsonb,
                                       p_note text DEFAULT NULL, p_thinking text DEFAULT NULL) RETURNS boolean
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
  AS $$
DECLARE ws uuid := tandem_current_workspace(); me uuid := tandem_current_principal(); prev jsonb; changed boolean;
BEGIN
  PERFORM tandem_require_role('viewer');
  PERFORM tandem_repo_in_ws(p_repo);
  IF jsonb_typeof(p_plan) <> 'array' OR jsonb_array_length(p_plan) > 100 THEN
    RAISE EXCEPTION 'a plan is a list of at most 100 steps' USING ERRCODE = '22023';
  END IF;
  SELECT plan INTO prev FROM agent_progress
  WHERE repo_id = p_repo AND principal_id = me AND source = p_source AND session_key = p_session;
  changed := prev IS DISTINCT FROM p_plan;
  INSERT INTO agent_progress (workspace_id, repo_id, principal_id, source, session_key, title, plan, note, thinking, updated_at)
  VALUES (ws, p_repo, me, p_source, p_session, left(p_title, 200), p_plan, left(p_note, 4000), left(p_thinking, 8000), now())
  ON CONFLICT (repo_id, principal_id, source, session_key) DO UPDATE SET
    title = coalesce(EXCLUDED.title, agent_progress.title),
    plan = EXCLUDED.plan,
    note = coalesce(EXCLUDED.note, agent_progress.note),
    thinking = coalesce(EXCLUDED.thinking, agent_progress.thinking),
    updated_at = now();
  IF changed AND jsonb_array_length(p_plan) > 0 THEN
    PERFORM tandem_append_event_as(ws, 'repo:' || p_repo || '/progress', NULL, 'agent.progress', me,
      jsonb_build_object('repo_id', p_repo, 'source', p_source, 'session', p_session, 'steps', jsonb_array_length(p_plan),
        'done', (SELECT count(*) FROM jsonb_array_elements(p_plan) s WHERE s->>'status' IN ('completed', 'done')),
        'current', (SELECT s->>'step' FROM jsonb_array_elements(p_plan) s WHERE s->>'status' IN ('in_progress', 'doing') LIMIT 1)));
  END IF;
  RETURN changed;
END $$;

REVOKE ALL ON FUNCTION
  tandem_repo_in_ws(uuid), tandem_channel_post(uuid, text, text),
  tandem_plan_propose(uuid, text, text, jsonb, text), tandem_board_insert(uuid, uuid, uuid, board_kind, jsonb, int, uuid, uuid),
  tandem_plan_decide(uuid, boolean), tandem_board_add(uuid, uuid, board_kind, text, text),
  tandem_board_update(uuid, board_status, text, text, text), tandem_board_delete(uuid),
  tandem_progress_report(uuid, text, text, text, jsonb, text, text)
FROM PUBLIC;
GRANT EXECUTE ON FUNCTION
  tandem_channel_post(uuid, text, text),
  tandem_plan_propose(uuid, text, text, jsonb, text), tandem_plan_decide(uuid, boolean),
  tandem_board_add(uuid, uuid, board_kind, text, text),
  tandem_board_update(uuid, board_status, text, text, text), tandem_board_delete(uuid),
  tandem_progress_report(uuid, text, text, text, jsonb, text, text)
TO tandem_app;

-- migrate:down
DROP FUNCTION tandem_progress_report(uuid, text, text, text, jsonb, text, text);
DROP FUNCTION tandem_board_delete(uuid);
DROP FUNCTION tandem_board_update(uuid, board_status, text, text, text);
DROP FUNCTION tandem_board_add(uuid, uuid, board_kind, text, text);
DROP FUNCTION tandem_plan_decide(uuid, boolean);
DROP FUNCTION tandem_board_insert(uuid, uuid, uuid, board_kind, jsonb, int, uuid, uuid);
DROP FUNCTION tandem_plan_propose(uuid, text, text, jsonb, text);
DROP FUNCTION tandem_channel_post(uuid, text, text);
DROP FUNCTION tandem_repo_in_ws(uuid);
DROP VIEW github_identity_public;
DROP TABLE agent_progress, board_item, board_plan, channel_message;
DROP TYPE board_status;
DROP TYPE board_kind;
