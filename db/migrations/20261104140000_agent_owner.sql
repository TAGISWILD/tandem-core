-- migrate:up
-- Every agent belongs to a person: the machine that runs it is theirs. Only
-- the owner's `tandem run` answers the agent's @mentions and starts plans the
-- agent proposed. Agents without an owner (seeded ones) stay open to any
-- maintainer, as before.

CREATE TABLE agent_owner (
  agent_id uuid PRIMARY KEY REFERENCES principal(id) ON DELETE CASCADE,
  workspace_id uuid NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  owner_id uuid NOT NULL REFERENCES principal(id) ON DELETE CASCADE,
  updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE agent_owner ENABLE ROW LEVEL SECURITY;
CREATE POLICY agent_owner_read ON agent_owner FOR SELECT TO tandem_app USING (workspace_id = tandem_current_workspace());
GRANT SELECT ON agent_owner TO tandem_app;

-- Existing agents: whoever created them.
INSERT INTO agent_owner (agent_id, workspace_id, owner_id)
SELECT DISTINCT ON (p.id) p.id, m.workspace_id, e.actor_id
FROM principal p
JOIN membership m ON m.principal_id = p.id
JOIN event e ON e.workspace_id = m.workspace_id AND e.stream = 'principal:' || p.id
             AND e.type = 'auth.principal_joined' AND e.payload->>'via' = 'created'
JOIN principal a ON a.id = e.actor_id AND a.kind = 'human'
WHERE p.kind = 'agent'
ORDER BY p.id, e.seq
ON CONFLICT DO NOTHING;

-- May the caller run (answer for) this agent? Owner, or anyone if unowned.
CREATE FUNCTION tandem_runs_agent(p_agent uuid) RETURNS boolean
  LANGUAGE sql STABLE SET search_path = public, pg_temp
  AS $$ SELECT coalesce((SELECT owner_id = tandem_current_principal() FROM agent_owner WHERE agent_id = p_agent), true) $$;
REVOKE ALL ON FUNCTION tandem_runs_agent(uuid) FROM PUBLIC;

CREATE OR REPLACE FUNCTION tandem_agent_create(p_name text) RETURNS uuid
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
  AS $$
DECLARE aid uuid; ws uuid := tandem_current_workspace(); name text := trim(p_name);
BEGIN
  PERFORM tandem_require_role('maintainer');
  IF name !~ '^[A-Za-z0-9][A-Za-z0-9 ._-]{0,39}$' THEN
    RAISE EXCEPTION 'agent names are 1-40 letters, digits, spaces, dots, dashes or underscores' USING ERRCODE = '22023';
  END IF;
  IF EXISTS (SELECT 1 FROM membership m JOIN principal p ON p.id = m.principal_id
             WHERE m.workspace_id = ws AND p.kind = 'agent' AND lower(p.display_name) = lower(name)) THEN
    RAISE EXCEPTION 'an agent with that name already exists' USING ERRCODE = '23505';
  END IF;
  INSERT INTO principal (kind, display_name, external_ref) VALUES ('agent', name, 'agent:' || ws)
  RETURNING id INTO aid;
  INSERT INTO membership (workspace_id, principal_id, role) VALUES (ws, aid, 'agent');
  INSERT INTO agent_owner (agent_id, workspace_id, owner_id) VALUES (aid, ws, tandem_current_principal());
  PERFORM tandem_append_event_as(ws, 'principal:' || aid, NULL, 'auth.principal_joined', tandem_current_principal(),
    jsonb_build_object('role', 'agent', 'via', 'created', 'name', name));
  RETURN aid;
END $$;

-- The owner, or an admin, hands an agent to another person in the workspace.
CREATE FUNCTION tandem_agent_set_owner(p_agent uuid, p_owner uuid) RETURNS void
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
  AS $$
DECLARE ws uuid := tandem_current_workspace(); me uuid := tandem_current_principal(); r ws_role; cur uuid;
BEGIN
  r := tandem_require_role('maintainer');
  IF NOT EXISTS (SELECT 1 FROM membership m JOIN principal p ON p.id = m.principal_id
                 WHERE m.workspace_id = ws AND p.id = p_agent AND p.kind = 'agent') THEN
    RAISE EXCEPTION 'agent not found' USING ERRCODE = 'P0002';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM membership m JOIN principal p ON p.id = m.principal_id
                 WHERE m.workspace_id = ws AND p.id = p_owner AND p.kind = 'human' AND tandem_role_rank(m.role) >= tandem_role_rank('maintainer')) THEN
    RAISE EXCEPTION 'an agent''s owner must be a maintainer or above in this workspace' USING ERRCODE = '22023';
  END IF;
  SELECT owner_id INTO cur FROM agent_owner WHERE agent_id = p_agent;
  IF cur IS NOT NULL AND cur <> me AND tandem_role_rank(r) < tandem_role_rank('admin') THEN
    RAISE EXCEPTION 'only the agent''s owner or an admin can hand it over' USING ERRCODE = '42501';
  END IF;
  INSERT INTO agent_owner (agent_id, workspace_id, owner_id) VALUES (p_agent, ws, p_owner)
  ON CONFLICT (agent_id) DO UPDATE SET owner_id = EXCLUDED.owner_id, updated_at = now();
  PERFORM tandem_append_event_as(ws, 'principal:' || p_agent, NULL, 'agent.owner_changed', me,
    jsonb_build_object('from', cur, 'to', p_owner));
END $$;

DROP FUNCTION tandem_agents();
CREATE FUNCTION tandem_agents()
  RETURNS TABLE (principal_id uuid, display_name text, joined_at timestamptz, active_tokens int, last_used_at timestamptz,
                 owner_id uuid, owner_name text)
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp
  AS $$
BEGIN
  PERFORM tandem_require_role('viewer');
  RETURN QUERY
  SELECT p.id, p.display_name, m.created_at,
         (SELECT count(*)::int FROM api_token t WHERE t.principal_id = p.id AND t.workspace_id = m.workspace_id
            AND t.revoked_at IS NULL AND (t.expires_at IS NULL OR t.expires_at > now())),
         (SELECT max(t.last_used_at) FROM api_token t WHERE t.principal_id = p.id AND t.workspace_id = m.workspace_id),
         o.owner_id, op.display_name
  FROM membership m JOIN principal p ON p.id = m.principal_id
  LEFT JOIN agent_owner o ON o.agent_id = p.id
  LEFT JOIN principal op ON op.id = o.owner_id
  WHERE m.workspace_id = tandem_current_workspace() AND p.kind = 'agent'
  ORDER BY m.created_at;
END $$;

-- Mentions and plans are routed to the agent's owner.
DROP FUNCTION tandem_mentions_pending(uuid, text[]);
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
    AND tandem_runs_agent(a.id)
    AND NOT EXISTS (SELECT 1 FROM mention_dispatch d WHERE d.message_id = m.id AND d.agent_id = a.id)
  ORDER BY m.id;
END $$;

CREATE OR REPLACE FUNCTION tandem_mention_claim(p_message bigint, p_agent uuid, p_runner text) RETURNS boolean
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
  AS $$
DECLARE ws uuid := tandem_current_workspace();
BEGIN
  PERFORM tandem_require_role('maintainer');
  IF NOT tandem_runs_agent(p_agent)
     OR NOT EXISTS (SELECT 1 FROM channel_message WHERE id = p_message AND workspace_id = ws AND p_agent = ANY (mentions)) THEN
    RETURN false;
  END IF;
  INSERT INTO mention_dispatch (message_id, agent_id, workspace_id, claimed_by, runner)
  VALUES (p_message, p_agent, ws, tandem_current_principal(), left(p_runner, 120))
  ON CONFLICT DO NOTHING;
  RETURN FOUND;
END $$;

-- A plan an owned agent proposed runs on its owner's machine; plans people
-- proposed run anywhere.
CREATE FUNCTION tandem_plan_runnable(p_plan board_plan) RETURNS boolean
  LANGUAGE sql STABLE SET search_path = public, pg_temp
  AS $$ SELECT tandem_runs_agent(p_plan.proposed_by) $$;
REVOKE ALL ON FUNCTION tandem_plan_runnable(board_plan) FROM PUBLIC;

CREATE OR REPLACE FUNCTION tandem_plan_claim(p_plan uuid, p_runner text) RETURNS boolean
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
  AS $$
DECLARE pl board_plan; me uuid := tandem_current_principal();
BEGIN
  PERFORM tandem_require_role('maintainer');
  SELECT * INTO pl FROM board_plan WHERE id = p_plan AND workspace_id = tandem_current_workspace();
  IF NOT FOUND OR NOT tandem_plan_runnable(pl) THEN RETURN false; END IF;
  UPDATE board_plan SET run_status = 'running', run_by = me, run_runner = left(p_runner, 120),
                        run_started_at = now(), run_finished_at = NULL, run_note = NULL
  WHERE id = p_plan AND status = 'accepted' AND run_status IS NULL
  RETURNING * INTO pl;
  IF NOT FOUND THEN RETURN false; END IF;
  PERFORM tandem_append_event_as(pl.workspace_id, 'repo:' || pl.repo_id || '/board', NULL, 'board.plan_started', me,
    jsonb_build_object('repo_id', pl.repo_id, 'plan_id', pl.id, 'title', pl.title, 'runner', pl.run_runner));
  PERFORM tandem_channel_note(pl.workspace_id, pl.repo_id, tandem_plan_voice(pl),
    format('Starting the plan "%s" (%s).', pl.title, pl.run_runner), 'tandem run');
  RETURN true;
END $$;

-- Ready plans for this caller's machine.
CREATE FUNCTION tandem_plans_ready(p_repo uuid)
  RETURNS TABLE (id uuid, title text, summary text, proposed_by text, proposer_kind principal_kind, decided_at timestamptz)
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp
  AS $$
BEGIN
  PERFORM tandem_require_role('maintainer');
  PERFORM tandem_repo_in_ws(p_repo);
  RETURN QUERY
  SELECT b.id, b.title, b.summary, p.display_name, p.kind, b.decided_at
  FROM board_plan b JOIN principal p ON p.id = b.proposed_by
  WHERE b.repo_id = p_repo AND b.status = 'accepted' AND b.run_status IS NULL AND tandem_plan_runnable(b)
  ORDER BY b.decided_at;
END $$;

REVOKE ALL ON FUNCTION tandem_agent_set_owner(uuid, uuid), tandem_agents(), tandem_mentions_pending(uuid, text[]), tandem_plans_ready(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION tandem_agent_set_owner(uuid, uuid), tandem_agents(), tandem_mentions_pending(uuid, text[]), tandem_plans_ready(uuid) TO tandem_app;

-- migrate:down
DROP FUNCTION tandem_plans_ready(uuid);
DROP FUNCTION tandem_agent_set_owner(uuid, uuid);
DROP FUNCTION tandem_agents();
CREATE FUNCTION tandem_agents()
  RETURNS TABLE (principal_id uuid, display_name text, joined_at timestamptz, active_tokens int, last_used_at timestamptz)
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp
  AS $$
BEGIN
  PERFORM tandem_require_role('viewer');
  RETURN QUERY
  SELECT p.id, p.display_name, m.created_at,
         (SELECT count(*)::int FROM api_token t WHERE t.principal_id = p.id AND t.workspace_id = m.workspace_id
            AND t.revoked_at IS NULL AND (t.expires_at IS NULL OR t.expires_at > now())),
         (SELECT max(t.last_used_at) FROM api_token t WHERE t.principal_id = p.id AND t.workspace_id = m.workspace_id)
  FROM membership m JOIN principal p ON p.id = m.principal_id
  WHERE m.workspace_id = tandem_current_workspace() AND p.kind = 'agent'
  ORDER BY m.created_at;
END $$;
REVOKE ALL ON FUNCTION tandem_agents() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION tandem_agents() TO tandem_app;
-- The previous mention and plan-claim bodies (without owner checks).
DROP FUNCTION tandem_mentions_pending(uuid, text[]);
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
REVOKE ALL ON FUNCTION tandem_mentions_pending(uuid, text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION tandem_mentions_pending(uuid, text[]) TO tandem_app;
CREATE OR REPLACE FUNCTION tandem_mention_claim(p_message bigint, p_agent uuid, p_runner text) RETURNS boolean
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
DROP FUNCTION tandem_plan_runnable(board_plan);
CREATE OR REPLACE FUNCTION tandem_agent_create(p_name text) RETURNS uuid
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
  AS $$
DECLARE aid uuid; ws uuid := tandem_current_workspace(); name text := trim(p_name);
BEGIN
  PERFORM tandem_require_role('maintainer');
  IF name !~ '^[A-Za-z0-9][A-Za-z0-9 ._-]{0,39}$' THEN
    RAISE EXCEPTION 'agent names are 1-40 letters, digits, spaces, dots, dashes or underscores' USING ERRCODE = '22023';
  END IF;
  IF EXISTS (SELECT 1 FROM membership m JOIN principal p ON p.id = m.principal_id
             WHERE m.workspace_id = ws AND p.kind = 'agent' AND lower(p.display_name) = lower(name)) THEN
    RAISE EXCEPTION 'an agent with that name already exists' USING ERRCODE = '23505';
  END IF;
  INSERT INTO principal (kind, display_name, external_ref) VALUES ('agent', name, 'agent:' || ws)
  RETURNING id INTO aid;
  INSERT INTO membership (workspace_id, principal_id, role) VALUES (ws, aid, 'agent');
  PERFORM tandem_append_event_as(ws, 'principal:' || aid, NULL, 'auth.principal_joined', tandem_current_principal(),
    jsonb_build_object('role', 'agent', 'via', 'created', 'name', name));
  RETURN aid;
END $$;
DROP FUNCTION tandem_runs_agent(uuid);
DROP TABLE agent_owner;
