-- Accepted plans are claimed once by `tandem run`. Runs after collab.sql.
\set ON_ERROR_STOP 1
\set QUIET 1
SET client_min_messages = notice;
\o /dev/null

SET ROLE app_user;
SELECT principal_id AS o FROM tandem_github_signin(5001, 'run-owner', 'Run Owner', NULL) \gset
SELECT workspace_id AS w FROM tandem_principal_workspaces(:'o') \gset
SELECT set_config('tandem.workspace_id', :'w', false), set_config('tandem.principal_id', :'o', false) \gset
SELECT tandem_repo_create('app') AS r \gset
SELECT tandem_agent_create('Claude') AS a \gset
SELECT tandem_plan_propose(:'r', 'v1', NULL, '[{"title":"P","tasks":[{"title":"T"}]}]') AS p \gset
SELECT pg_temp.ok(NOT tandem_plan_claim(:'p', 'Claude Code on test'), 'a plan can''t be started before it is accepted');
SELECT tandem_plan_decide(:'p', true);
SELECT pg_temp.ok(tandem_plan_claim(:'p', 'Claude Code on test'), 'the first machine claims the accepted plan');
SELECT pg_temp.ok(NOT tandem_plan_claim(:'p', 'Codex on other'), 'a second machine does not');
SELECT pg_temp.ok((SELECT run_status = 'running' AND run_runner = 'Claude Code on test' FROM board_plan WHERE id = :'p'), 'the board knows who is running it');
SELECT tandem_plan_run_update(:'p', 'finished', 'all tasks done');
SELECT pg_temp.ok((SELECT run_status = 'finished' AND run_finished_at IS NOT NULL FROM board_plan WHERE id = :'p'), 'and when it finished');
SELECT pg_temp.ok((SELECT count(*) FROM event WHERE type IN ('board.plan_started', 'board.plan_finished') AND payload->>'plan_id' = :'p') = 2, 'start and finish are events');
SELECT tandem_plan_run_update(:'p', NULL);
SELECT pg_temp.ok(tandem_plan_claim(:'p', 'again'), 'a finished plan can be reset and run again');
SELECT set_config('tandem.principal_id', :'a', false) \gset
SELECT pg_temp.expect_error(format($$SELECT tandem_plan_claim(%L, 'x')$$, :'p'), '42501');
SELECT pg_temp.ok(true, 'agent tokens can''t claim plans; a person''s CLI does');
RESET ROLE;
\o
\echo 'plan_runs.sql: all assertions passed'
