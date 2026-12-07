-- Agent-voiced run notes, waking agents on @mention, inbox. After plan_runs.sql.
\set ON_ERROR_STOP 1
\set QUIET 1
SET client_min_messages = notice;
\o /dev/null

SET ROLE app_user;
SELECT principal_id AS o FROM tandem_github_signin(6001, 'mn-owner', 'Mn Owner', NULL) \gset
SELECT workspace_id AS w FROM tandem_principal_workspaces(:'o') \gset
SELECT set_config('tandem.workspace_id', :'w', false), set_config('tandem.principal_id', :'o', false) \gset
SELECT tandem_repo_create('app') AS r \gset
SELECT tandem_agent_create('Claude') AS claude \gset
SELECT tandem_agent_create('Codex') AS codex \gset

-- Run notes speak as the agent that proposed the plan
SELECT set_config('tandem.principal_id', :'claude', false) \gset
SELECT tandem_plan_propose(:'r', 'v1', NULL, '[{"title":"P","tasks":[{"title":"T"}]}]') AS p \gset
SELECT set_config('tandem.principal_id', :'o', false) \gset
SELECT tandem_plan_decide(:'p', true);
SELECT tandem_plan_claim(:'p', 'Claude Code on laptop');
SELECT tandem_plan_run_update(:'p', 'finished', 'agent finished: 1 of 1 tasks done');
SELECT pg_temp.ok((SELECT string_agg(author_id::text, ',' ORDER BY id) FROM channel_message WHERE repo_id = :'r') = :'claude' || ',' || :'claude',
  'start and finish notes are posted as the agent, not the person whose machine ran it');

-- Waking agents
SELECT tandem_channel_post(:'r', '@Codex can you review? @Claude too', 'web') AS m1 \gset
SELECT pg_temp.ok((SELECT count(*) FROM tandem_mentions_pending(:'r', ARRAY['codex','claude'])) = 2, 'pending mentions list each mentioned agent');
SELECT pg_temp.ok((SELECT count(*) FROM tandem_mentions_pending(:'r', ARRAY['codex'])) = 1, 'filtered to the agents this machine can run');
SELECT pg_temp.ok(tandem_mention_claim(:m1, :'codex', 'Codex on laptop'), 'one machine claims the mention');
SELECT pg_temp.ok(NOT tandem_mention_claim(:m1, :'codex', 'Codex on desktop'), 'no other machine answers it again');
SELECT pg_temp.ok((SELECT count(*) FROM tandem_mentions_pending(:'r', ARRAY['codex'])) = 0, 'and it is no longer pending');
SELECT pg_temp.ok(NOT tandem_mention_claim(:m1, :'o', 'x'), 'only actually-mentioned principals can be claimed');
SELECT set_config('tandem.principal_id', :'claude', false) \gset
SELECT tandem_channel_post(:'r', 'reviewed, looks good @MnOwner', 'Claude Code') AS m2 \gset
SELECT pg_temp.ok((SELECT author_id = :'claude' AND :'o'::uuid = ANY (mentions) FROM channel_message WHERE id = :m2), 'agents post as themselves and can call a person by name');
SELECT pg_temp.expect_error($$SELECT * FROM tandem_mentions_pending((SELECT id FROM repo LIMIT 1), ARRAY['claude'])$$, '42501');
SELECT pg_temp.ok(true, 'agents can''t dispatch other agents; a person''s CLI does');

-- Inbox
SELECT set_config('tandem.principal_id', :'o', false) \gset
SELECT pg_temp.ok((SELECT count(*) FROM channel_message WHERE :'o'::uuid = ANY (mentions)
  AND id > coalesce((SELECT last_read_id FROM channel_read_state), 0)) = 1, 'the owner has one unread mention');
SELECT tandem_inbox_mark_read(:m2);
SELECT pg_temp.ok((SELECT last_read_id FROM channel_read_state) = :m2, 'marking read moves the watermark');
SELECT tandem_inbox_mark_read(:m1);
SELECT pg_temp.ok((SELECT last_read_id FROM channel_read_state) = :m2, 'and never moves it back');
-- Fleet heartbeats
SELECT tandem_machine_heartbeat('mac-1234', 'Endurance', 'darwin', 'arm64', 31.5, 140, ARRAY['Claude Code'], 'run', 'app', NULL);
SELECT tandem_machine_heartbeat('mac-1234', 'Endurance', 'darwin', 'arm64', 12, 40, ARRAY['Claude Code','Codex'], 'run', 'app', 'plan "v1"');
SELECT pg_temp.ok((SELECT count(*) = 1 AND max(memory) = 40 AND max(busy) = 'plan "v1"' FROM machine_presence), 'a machine reports in and updates in place');
SELECT pg_temp.expect_error($$SELECT tandem_machine_heartbeat('bad id!', 'h', 'darwin', 'arm64', 0, 0, '{}', 'run', NULL, NULL)$$, '23514');
SELECT pg_temp.ok(true, 'machine ids are validated');
RESET ROLE;
\o
\echo 'mentions.sql: all assertions passed'
