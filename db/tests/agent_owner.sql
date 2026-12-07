-- Agents answer on their owner's machine only. After mentions.sql.
\set ON_ERROR_STOP 1
\set QUIET 1
SET client_min_messages = notice;
\o /dev/null

SET ROLE app_user;
SELECT principal_id AS me FROM tandem_github_signin(7001, 'ow-atharva', 'Atharva', NULL) \gset
SELECT workspace_id AS w FROM tandem_principal_workspaces(:'me') \gset
SELECT set_config('tandem.workspace_id', :'w', false), set_config('tandem.principal_id', :'me', false) \gset
SELECT tandem_repo_create('app') AS r \gset
SELECT tandem_agent_create('claude') AS claude \gset
SELECT tandem_invite_create(sha256('ow-inv'), 'maintainer', interval '1 day');
SELECT principal_id AS mate FROM tandem_github_signin(7002, 'ow-aashutosh', 'Aashutosh', NULL, sha256('ow-inv')) \gset
SELECT set_config('tandem.principal_id', :'mate', false) \gset
SELECT tandem_agent_create('Codex') AS codex \gset
SELECT pg_temp.ok((SELECT string_agg(display_name || '=' || owner_name, ',' ORDER BY lower(display_name)) FROM tandem_agents()) = 'claude=Atharva,Codex=Aashutosh',
  'each agent belongs to whoever created it');

-- Mentions go to the owner's machine
SELECT set_config('tandem.principal_id', :'me', false) \gset
SELECT tandem_channel_post(:'r', '@Codex are you up? and @claude', 'web') AS m \gset
SELECT pg_temp.ok((SELECT string_agg(agent_name, ',') FROM tandem_mentions_pending(:'r', ARRAY['claude','codex'])) = 'claude',
  'my machine only sees mentions of my own agents');
SELECT pg_temp.ok(NOT tandem_mention_claim(:m, :'codex', 'Codex on Endurance'), 'and can''t claim my teammate''s agent');
SELECT set_config('tandem.principal_id', :'mate', false) \gset
SELECT pg_temp.ok((SELECT string_agg(agent_name, ',') FROM tandem_mentions_pending(:'r', ARRAY['claude','codex'])) = 'Codex',
  'my teammate''s machine sees the Codex mention');
SELECT pg_temp.ok(tandem_mention_claim(:m, :'codex', 'Codex on Windows'), 'and answers it');

-- Plans an agent proposed run on its owner's machine
SELECT set_config('tandem.principal_id', :'codex', false) \gset
SELECT tandem_plan_propose(:'r', 'Codex plan', NULL, '[{"title":"P","tasks":[{"title":"T"}]}]') AS pc \gset
SELECT set_config('tandem.principal_id', :'me', false) \gset
SELECT tandem_plan_decide(:'pc', true);
SELECT pg_temp.ok((SELECT count(*) FROM tandem_plans_ready(:'r')) = 0, 'Codex''s accepted plan isn''t offered to my machine');
SELECT pg_temp.ok(NOT tandem_plan_claim(:'pc', 'Claude Code on Endurance'), 'nor can I start it');
SELECT set_config('tandem.principal_id', :'mate', false) \gset
SELECT pg_temp.ok((SELECT title FROM tandem_plans_ready(:'r')) = 'Codex plan', 'it waits for my teammate''s machine');

-- Handing an agent over
SELECT pg_temp.expect_error(format($$SELECT tandem_agent_set_owner(%L, %L)$$, :'claude', :'mate'), '42501');
SELECT pg_temp.ok(true, 'a maintainer can''t take someone else''s agent');
SELECT set_config('tandem.principal_id', :'me', false) \gset
SELECT tandem_agent_set_owner(:'codex', :'me');
SELECT pg_temp.ok((SELECT owner_name FROM tandem_agents() WHERE principal_id = :'codex') = 'Atharva', 'the workspace owner can reassign an agent');
SELECT pg_temp.expect_error(format($$SELECT tandem_agent_set_owner(%L, %L)$$, :'codex', :'claude'), '22023');
SELECT pg_temp.ok(true, 'an agent can''t own an agent');
-- Run tokens for the agent's own identity
SELECT set_config('tandem.principal_id', :'mate', false) \gset
SELECT pg_temp.expect_error(format($$SELECT * FROM tandem_agent_run_token(%L, sha256('rt-x'), 'run')$$, :'claude'), '42501');
SELECT pg_temp.ok(true, 'no run token for someone else''s agent');
SELECT set_config('tandem.principal_id', :'me', false) \gset
SELECT * FROM tandem_agent_run_token(:'claude', sha256('rt-1'), 'tandem run on Endurance') \gset rt_
SELECT pg_temp.ok((SELECT principal_id = :'claude' AND kind = 'agent' AND scopes @> '{git:write}' FROM tandem_authenticate(sha256('rt-1'))),
  'the owner gets a token that acts as the agent itself');
SELECT pg_temp.ok(:'rt_expires_at'::timestamptz < now() + interval '5 hours', 'and it expires within hours');
SELECT pg_temp.ok(tandem_agent_token_revoke(:'rt_token_id'), 'and is revoked when the run ends');
RESET ROLE;
\o
\echo 'agent_owner.sql: all assertions passed'
