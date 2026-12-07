-- Repo channels, the feature board, plan proposals and live progress.
-- Runs after workspace_admin.sql in one session.
\set ON_ERROR_STOP 1
\set QUIET 1
SET client_min_messages = notice;
\o /dev/null

SET ROLE app_user;
SELECT principal_id AS o FROM tandem_github_signin(4001, 'co-owner', 'Co Owner', NULL) \gset
SELECT workspace_id AS w FROM tandem_principal_workspaces(:'o') \gset
SELECT set_config('tandem.workspace_id', :'w', false), set_config('tandem.principal_id', :'o', false) \gset
SELECT tandem_repo_create('game') AS r \gset
SELECT tandem_agent_create('Codex') AS codex \gset
SELECT tandem_agent_create('Claude') AS claude \gset

-- Channel
SELECT tandem_channel_post(:'r', 'hi @codex, can you take the scoring? cc @all', 'web') AS m1 \gset
SELECT pg_temp.ok((SELECT :'codex'::uuid = ANY (mentions) AND :'claude'::uuid = ANY (mentions) FROM channel_message WHERE id = :m1),
  '@name and @all mentions resolve to members');
SELECT set_config('tandem.principal_id', :'codex', false) \gset
SELECT tandem_channel_post(:'r', 'on it @CoOwner', 'Codex') AS m2 \gset
SELECT pg_temp.ok((SELECT mentions = ARRAY[:'o'::uuid] FROM channel_message WHERE id = :m2), 'agents post and mention people by name');
SELECT pg_temp.ok((SELECT count(*) FROM channel_message WHERE repo_id = :'r') = 2, 'members read the channel');
SELECT pg_temp.ok((SELECT count(*) FROM event WHERE type = 'channel.message' AND payload->>'repo_id' = :'r') = 2, 'every message is an event for live views');

-- An agent proposes a plan; it doesn't touch the board until accepted
SELECT tandem_plan_propose(:'r', 'Ship v1', 'Scoring then polish',
  '[{"title":"Core game","subphases":[{"title":"Scoring","tasks":[{"title":"Count clicks"},{"title":"Show score"}]}],"tasks":[{"title":"Ball physics"}]},
    {"title":"Polish","tasks":[{"title":"Sounds"}]}]', 'Codex') AS plan \gset
SELECT pg_temp.ok((SELECT count(*) FROM board_item WHERE repo_id = :'r') = 0, 'a proposed plan is not on the board yet');
SELECT pg_temp.expect_error(format($$SELECT tandem_plan_decide(%L, true)$$, :'plan'), '42501');
SELECT pg_temp.ok(true, 'agents can''t accept their own plans');
SELECT pg_temp.expect_error(format($$SELECT tandem_board_add(%L, NULL, 'phase', 'Sneaky')$$, :'r'), '42501');
SELECT pg_temp.ok(true, 'agents can''t add top-level phases');

SELECT set_config('tandem.principal_id', :'o', false) \gset
SELECT pg_temp.ok(tandem_plan_decide(:'plan', true) = 7, 'accepting a plan builds phases, sub-phases and tasks (7 items)');
SELECT pg_temp.ok((SELECT string_agg(kind || ':' || title, ',' ORDER BY position) FROM board_item WHERE repo_id = :'r' AND parent_id IS NULL)
  = 'phase:Core game,phase:Polish', 'phases keep the proposed order');
SELECT pg_temp.expect_error(format($$SELECT tandem_plan_decide(%L, false)$$, :'plan'), '22023');
SELECT pg_temp.ok(true, 'a decided plan can''t be decided again');

-- Agents tick tasks and add sub-tasks
SELECT id AS t1 FROM board_item WHERE repo_id = :'r' AND title = 'Count clicks' \gset
SELECT id AS sp FROM board_item WHERE repo_id = :'r' AND title = 'Scoring' \gset
SELECT tandem_board_add(:'r', :'sp', 'task', 'Owner task') AS t0 \gset
SELECT set_config('tandem.principal_id', :'codex', false) \gset
SELECT tandem_board_update(:'t1', 'done', 'counts on mousedown');
SELECT pg_temp.ok((SELECT status = 'done' AND note = 'counts on mousedown' AND updated_by = :'codex' FROM board_item WHERE id = :'t1'), 'an agent ticks a task with a note');
SELECT tandem_board_add(:'r', :'sp', 'task', 'High score table') AS t2 \gset
SELECT pg_temp.ok((SELECT parent_id = :'sp' FROM board_item WHERE id = :'t2'), 'an agent adds a task under a sub-phase');
SELECT pg_temp.expect_error(format($$SELECT tandem_board_update(%L, NULL, NULL, 'Renamed')$$, :'t0'), '42501');
SELECT pg_temp.ok(true, 'agents rename only what they created (or proposed)');
SELECT tandem_board_update(:'t2', NULL, NULL, 'High scores');
SELECT pg_temp.ok((SELECT title FROM board_item WHERE id = :'t2') = 'High scores', 'and can rename their own items');
SELECT pg_temp.expect_error(format($$SELECT tandem_board_add(%L, %L, 'task', 'Nested')$$, :'r', :'t1'), '22023');
SELECT pg_temp.ok(true, 'tasks can''t hold children');

-- Live progress from an agent session
SELECT tandem_progress_report(:'r', 'Codex', 's-1', 'Scoring', '[{"step":"Read code","status":"completed"},{"step":"Add counter","status":"in_progress"}]', 'adding the counter');
SELECT pg_temp.ok(NOT tandem_progress_report(:'r', 'Codex', 's-1', NULL, '[{"step":"Read code","status":"completed"},{"step":"Add counter","status":"in_progress"}]', 'still on it'),
  'an unchanged plan reports no change');
SELECT pg_temp.ok((SELECT count(*) FROM event WHERE type = 'agent.progress' AND payload->>'session' = 's-1') = 1, 'and emits no extra event');
SELECT pg_temp.ok((SELECT note = 'still on it' AND title = 'Scoring' FROM agent_progress WHERE session_key = 's-1'), 'the latest note is kept');

SELECT set_config('tandem.principal_id', :'o', false) \gset
SELECT tandem_board_delete(:'sp');
SELECT pg_temp.ok((SELECT count(*) FROM board_item WHERE id IN (:'t1', :'t2')) = 0, 'removing a sub-phase removes its tasks');

-- Another workspace sees none of it
SELECT principal_id AS x FROM tandem_github_signin(4002, 'co-outsider', 'Outsider', NULL) \gset
SELECT workspace_id AS xw FROM tandem_principal_workspaces(:'x') \gset
SELECT set_config('tandem.workspace_id', :'xw', false), set_config('tandem.principal_id', :'x', false) \gset
SELECT pg_temp.ok((SELECT count(*) FROM channel_message) + (SELECT count(*) FROM board_item) + (SELECT count(*) FROM agent_progress) = 0,
  'another workspace sees no messages, board or progress');
SELECT pg_temp.expect_error(format($$SELECT tandem_channel_post(%L, 'hello')$$, :'r'), 'P0002');
SELECT pg_temp.ok(true, 'and can''t post into another workspace''s repo');
SELECT pg_temp.ok((SELECT count(*) FROM github_identity_public) = 1, 'the public identity view shows only this workspace''s members');
RESET ROLE;
\o
\echo 'collab.sql: all assertions passed'
