-- migrate:up
-- Agents talk for themselves:
--   * `tandem run` start/finish notes are posted as the agent that does the
--     work (the plan's proposer when that's an agent), not the person whose
--     machine runs it
--   * an @mention of an agent can wake it: a machine running `tandem run`
--     claims the mention (once) and starts that agent to answer
--   * people get an inbox of messages that mention them, with unread counts

-- Who a run note is from: the proposing agent, else the caller.
CREATE FUNCTION tandem_plan_voice(p_plan board_plan) RETURNS uuid
  LANGUAGE sql STABLE SET search_path = public, pg_temp
  AS $$
  SELECT CASE WHEN p.kind = 'agent' AND EXISTS (SELECT 1 FROM membership m WHERE m.principal_id = p.id AND m.workspace_id = p_plan.workspace_id)
              THEN p.id ELSE tandem_current_principal() END
  FROM principal p WHERE p.id = p_plan.proposed_by
$$;

CREATE FUNCTION tandem_channel_note(p_ws uuid, p_repo uuid, p_author uuid, p_body text, p_via text) RETURNS void
  LANGUAGE plpgsql SET search_path = public, pg_temp
  AS $$
DECLARE mid bigint;
BEGIN
  INSERT INTO channel_message (workspace_id, repo_id, author_id, via, body) VALUES (p_ws, p_repo, p_author, p_via, p_body)
  RETURNING id INTO mid;
  PERFORM tandem_append_event_as(p_ws, 'repo:' || p_repo || '/channel', NULL, 'channel.message', p_author,
    jsonb_build_object('repo_id', p_repo, 'message_id', mid, 'preview', left(p_body, 200), 'via', p_via, 'mentions', '[]'::jsonb));
END $$;
REVOKE ALL ON FUNCTION tandem_plan_voice(board_plan), tandem_channel_note(uuid, uuid, uuid, text, text) FROM PUBLIC;

CREATE OR REPLACE FUNCTION tandem_plan_claim(p_plan uuid, p_runner text) RETURNS boolean
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
  AS $$
DECLARE pl board_plan; me uuid := tandem_current_principal();
BEGIN
  PERFORM tandem_require_role('maintainer');
  UPDATE board_plan SET run_status = 'running', run_by = me, run_runner = left(p_runner, 120),
                        run_started_at = now(), run_finished_at = NULL, run_note = NULL
  WHERE id = p_plan AND workspace_id = tandem_current_workspace() AND status = 'accepted' AND run_status IS NULL
  RETURNING * INTO pl;
  IF NOT FOUND THEN RETURN false; END IF;
  PERFORM tandem_append_event_as(pl.workspace_id, 'repo:' || pl.repo_id || '/board', NULL, 'board.plan_started', me,
    jsonb_build_object('repo_id', pl.repo_id, 'plan_id', pl.id, 'title', pl.title, 'runner', pl.run_runner));
  PERFORM tandem_channel_note(pl.workspace_id, pl.repo_id, tandem_plan_voice(pl),
    format('Starting the plan "%s" (%s).', pl.title, pl.run_runner), 'tandem run');
  RETURN true;
END $$;

CREATE OR REPLACE FUNCTION tandem_plan_run_update(p_plan uuid, p_status text, p_note text DEFAULT NULL) RETURNS void
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
  AS $$
DECLARE pl board_plan; me uuid := tandem_current_principal(); r ws_role;
BEGIN
  r := tandem_require_role('maintainer');
  SELECT * INTO pl FROM board_plan WHERE id = p_plan AND workspace_id = tandem_current_workspace() FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'plan not found' USING ERRCODE = 'P0002'; END IF;
  IF p_status IS NULL THEN
    IF pl.run_status = 'running' AND pl.run_started_at > now() - interval '6 hours' AND pl.run_by <> me AND tandem_role_rank(r) < tandem_role_rank('admin') THEN
      RAISE EXCEPTION 'someone else is running this plan' USING ERRCODE = '42501';
    END IF;
    UPDATE board_plan SET run_status = NULL, run_by = NULL, run_runner = NULL, run_note = NULL, run_started_at = NULL, run_finished_at = NULL WHERE id = p_plan;
    RETURN;
  END IF;
  IF p_status NOT IN ('finished', 'failed') THEN RAISE EXCEPTION 'status must be finished or failed' USING ERRCODE = '22023'; END IF;
  IF pl.run_by IS DISTINCT FROM me THEN RAISE EXCEPTION 'only the machine that started this plan can report on it' USING ERRCODE = '42501'; END IF;
  UPDATE board_plan SET run_status = p_status, run_note = left(p_note, 2000), run_finished_at = now() WHERE id = p_plan;
  PERFORM tandem_append_event_as(pl.workspace_id, 'repo:' || pl.repo_id || '/board', NULL, 'board.plan_' || p_status, me,
    jsonb_build_object('repo_id', pl.repo_id, 'plan_id', pl.id, 'title', pl.title, 'runner', pl.run_runner, 'note', left(p_note, 200)));
  PERFORM tandem_channel_note(pl.workspace_id, pl.repo_id, tandem_plan_voice(pl),
    format('%s the plan "%s" (%s).', CASE WHEN p_status = 'finished' THEN 'Finished' ELSE 'Stopped' END, pl.title, coalesce(p_note, p_status)),
    'tandem run');
END $$;

-- ── Waking agents on @mention ──────────────────────────────────────────
CREATE TABLE mention_dispatch (
  message_id bigint NOT NULL REFERENCES channel_message(id) ON DELETE CASCADE,
  agent_id uuid NOT NULL REFERENCES principal(id) ON DELETE CASCADE,
  workspace_id uuid NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  claimed_by uuid NOT NULL REFERENCES principal(id),
  runner text CHECK (length(runner) <= 120),
  claimed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (message_id, agent_id)
);
ALTER TABLE mention_dispatch ENABLE ROW LEVEL SECURITY;
CREATE POLICY mention_dispatch_read ON mention_dispatch FOR SELECT TO tandem_app USING (workspace_id = tandem_current_workspace());
GRANT SELECT ON mention_dispatch TO tandem_app;

-- Mentions of an agent from the last 2 hours that no machine has picked up,
-- excluding the agent's own messages.
CREATE FUNCTION tandem_mentions_pending(p_repo uuid, p_agents text[])
  RETURNS TABLE (message_id bigint, agent_id uuid, agent_name text, author text, author_handle text, author_kind principal_kind, body text, created_at timestamptz)
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp
  AS $$
BEGIN
  PERFORM tandem_require_role('maintainer');
  PERFORM tandem_repo_in_ws(p_repo);
  RETURN QUERY
  SELECT m.id, a.id, a.display_name, au.display_name, coalesce(g.login, replace(au.display_name, ' ', '')), au.kind, m.body, m.created_at
  FROM channel_message m
  JOIN principal au ON au.id = m.author_id
  LEFT JOIN github_identity g ON g.principal_id = au.id
  CROSS JOIN LATERAL unnest(m.mentions) AS men(pid)
  JOIN principal a ON a.id = men.pid AND a.kind = 'agent'
  WHERE m.repo_id = p_repo AND m.created_at > now() - interval '2 hours' AND m.author_id <> a.id
    AND lower(a.display_name) = ANY (SELECT lower(x) FROM unnest(p_agents) x)
    AND NOT EXISTS (SELECT 1 FROM mention_dispatch d WHERE d.message_id = m.id AND d.agent_id = a.id)
  ORDER BY m.id;
END $$;

CREATE FUNCTION tandem_mention_claim(p_message bigint, p_agent uuid, p_runner text) RETURNS boolean
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
  AS $$
DECLARE ws uuid := tandem_current_workspace();
BEGIN
  PERFORM tandem_require_role('maintainer');
  IF NOT EXISTS (SELECT 1 FROM channel_message WHERE id = p_message AND workspace_id = ws AND p_agent = ANY (mentions)) THEN
    RETURN false;
  END IF;
  INSERT INTO mention_dispatch (message_id, agent_id, workspace_id, claimed_by, runner)
  VALUES (p_message, p_agent, ws, tandem_current_principal(), left(p_runner, 120))
  ON CONFLICT DO NOTHING;
  RETURN FOUND;
END $$;

-- ── Inbox for people ───────────────────────────────────────────────────
CREATE TABLE channel_read_state (
  principal_id uuid NOT NULL REFERENCES principal(id) ON DELETE CASCADE,
  workspace_id uuid NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  last_read_id bigint NOT NULL DEFAULT 0,
  PRIMARY KEY (principal_id, workspace_id)
);
ALTER TABLE channel_read_state ENABLE ROW LEVEL SECURITY;
CREATE POLICY channel_read_state_own ON channel_read_state FOR SELECT TO tandem_app
  USING (principal_id = tandem_current_principal() AND workspace_id = tandem_current_workspace());
GRANT SELECT ON channel_read_state TO tandem_app;

CREATE FUNCTION tandem_inbox_mark_read(p_upto bigint) RETURNS void
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
  AS $$
BEGIN
  PERFORM tandem_require_role('viewer');
  INSERT INTO channel_read_state (principal_id, workspace_id, last_read_id)
  VALUES (tandem_current_principal(), tandem_current_workspace(), p_upto)
  ON CONFLICT (principal_id, workspace_id) DO UPDATE SET last_read_id = greatest(channel_read_state.last_read_id, EXCLUDED.last_read_id);
END $$;

REVOKE ALL ON FUNCTION tandem_mentions_pending(uuid, text[]), tandem_mention_claim(bigint, uuid, text), tandem_inbox_mark_read(bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION tandem_mentions_pending(uuid, text[]), tandem_mention_claim(bigint, uuid, text), tandem_inbox_mark_read(bigint) TO tandem_app;

-- migrate:down
DROP FUNCTION tandem_inbox_mark_read(bigint);
DROP TABLE channel_read_state;
DROP FUNCTION tandem_mention_claim(bigint, uuid, text);
DROP FUNCTION tandem_mentions_pending(uuid, text[]);
DROP TABLE mention_dispatch;
-- Back to the previous bodies (no channel notes).
CREATE OR REPLACE FUNCTION tandem_plan_claim(p_plan uuid, p_runner text) RETURNS boolean
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
  AS $$
DECLARE pl board_plan; me uuid := tandem_current_principal();
BEGIN
  PERFORM tandem_require_role('maintainer');
  UPDATE board_plan SET run_status = 'running', run_by = me, run_runner = left(p_runner, 120),
                        run_started_at = now(), run_finished_at = NULL, run_note = NULL
  WHERE id = p_plan AND workspace_id = tandem_current_workspace() AND status = 'accepted' AND run_status IS NULL
  RETURNING * INTO pl;
  IF NOT FOUND THEN RETURN false; END IF;
  PERFORM tandem_append_event_as(pl.workspace_id, 'repo:' || pl.repo_id || '/board', NULL, 'board.plan_started', me,
    jsonb_build_object('repo_id', pl.repo_id, 'plan_id', pl.id, 'title', pl.title, 'runner', pl.run_runner));
  RETURN true;
END $$;

CREATE OR REPLACE FUNCTION tandem_plan_run_update(p_plan uuid, p_status text, p_note text DEFAULT NULL) RETURNS void
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
  AS $$
DECLARE pl board_plan; me uuid := tandem_current_principal(); r ws_role;
BEGIN
  r := tandem_require_role('maintainer');
  SELECT * INTO pl FROM board_plan WHERE id = p_plan AND workspace_id = tandem_current_workspace() FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'plan not found' USING ERRCODE = 'P0002'; END IF;
  IF p_status IS NULL THEN
    IF pl.run_status = 'running' AND pl.run_started_at > now() - interval '6 hours' AND pl.run_by <> me AND tandem_role_rank(r) < tandem_role_rank('admin') THEN
      RAISE EXCEPTION 'someone else is running this plan' USING ERRCODE = '42501';
    END IF;
    UPDATE board_plan SET run_status = NULL, run_by = NULL, run_runner = NULL, run_note = NULL, run_started_at = NULL, run_finished_at = NULL WHERE id = p_plan;
    RETURN;
  END IF;
  IF p_status NOT IN ('finished', 'failed') THEN RAISE EXCEPTION 'status must be finished or failed' USING ERRCODE = '22023'; END IF;
  IF pl.run_by IS DISTINCT FROM me THEN RAISE EXCEPTION 'only the machine that started this plan can report on it' USING ERRCODE = '42501'; END IF;
  UPDATE board_plan SET run_status = p_status, run_note = left(p_note, 2000), run_finished_at = now() WHERE id = p_plan;
  PERFORM tandem_append_event_as(pl.workspace_id, 'repo:' || pl.repo_id || '/board', NULL, 'board.plan_' || p_status, me,
    jsonb_build_object('repo_id', pl.repo_id, 'plan_id', pl.id, 'title', pl.title, 'runner', pl.run_runner, 'note', left(p_note, 200)));
END $$;

DROP FUNCTION tandem_channel_note(uuid, uuid, uuid, text, text);
DROP FUNCTION tandem_plan_voice(board_plan);
