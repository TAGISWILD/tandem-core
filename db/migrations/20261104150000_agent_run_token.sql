-- migrate:up
-- `tandem run` gives the agent it starts a short-lived token of the agent's
-- own, so its git pushes (to refs/tandem/agents/<id>/*, the merge queue) and
-- MCP calls are made as the agent, not as the person whose machine runs it.
-- Only the agent's owner (or anyone, for unowned agents) can mint one.
CREATE FUNCTION tandem_agent_run_token(p_agent uuid, p_hash bytea, p_label text) RETURNS TABLE (token_id uuid, expires_at timestamptz)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
  AS $$
BEGIN
  PERFORM tandem_require_role('maintainer');
  IF NOT EXISTS (SELECT 1 FROM membership m JOIN principal p ON p.id = m.principal_id
                 WHERE m.workspace_id = tandem_current_workspace() AND p.id = p_agent AND p.kind = 'agent') THEN
    RAISE EXCEPTION 'agent not found' USING ERRCODE = 'P0002';
  END IF;
  IF NOT tandem_runs_agent(p_agent) THEN
    RAISE EXCEPTION 'this agent runs on its owner''s machine' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY SELECT t.token_id, t.expires_at FROM tandem_issue_token(tandem_current_workspace(), p_agent, 'agent', p_hash,
    ARRAY['git:read', 'git:write', 'mcp:lease', 'events:read'], tandem_current_principal(), interval '4 hours', NULL, NULL, left(p_label, 80)) t;
END $$;
REVOKE ALL ON FUNCTION tandem_agent_run_token(uuid, bytea, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION tandem_agent_run_token(uuid, bytea, text) TO tandem_app;

-- migrate:down
DROP FUNCTION tandem_agent_run_token(uuid, bytea, text);
