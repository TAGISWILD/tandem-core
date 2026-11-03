-- Merge queue assertions (Phase 7). Runs after genesis.sql in one session.
\set ON_ERROR_STOP 1
\set QUIET 1
SET client_min_messages = notice;
\o /dev/null

CREATE ROLE worker_user LOGIN IN ROLE tandem_worker;
\set sha1 '''1111111111111111111111111111111111111111'''
\set sha2 '''2222222222222222222222222222222222222222'''
\set sha3 '''3333333333333333333333333333333333333333'''
\set zero '''0000000000000000000000000000000000000000'''
INSERT INTO repo (workspace_id, name) VALUES (:'ws', 'second') RETURNING id AS repo2 \gset

SET ROLE app_user;
SELECT set_config('tandem.workspace_id', :'ws', false), set_config('tandem.principal_id', :'claude', false) \gset
SELECT tandem_merge_enqueue(:'repo', 'refs/tandem/agents/' || :'claude' || '/t1', :zero, :sha1) AS m1 \gset
SELECT tandem_merge_enqueue(:'repo', 'refs/tandem/agents/' || :'claude' || '/t1', :sha1, :sha2) AS m2 \gset
SELECT pg_temp.ok((SELECT status FROM merge_request WHERE id = :m1) = 'superseded', 'a newer push supersedes a queued one');
SELECT pg_temp.ok(tandem_merge_enqueue(:'repo', 'refs/heads/main', :zero, :sha1) IS NULL, 'non-agent refs are not queued');
SELECT pg_temp.ok((SELECT count(*) FROM event WHERE type = 'git.ref.updated') = 3, 'every push emits git.ref.updated');
SELECT set_config('tandem.principal_id', :'ag', false) \gset
SELECT tandem_merge_enqueue(:'repo', 'refs/tandem/agents/' || :'ag' || '/t1', :zero, :sha3) AS m3 \gset
SELECT tandem_merge_enqueue(:'repo2', 'refs/tandem/agents/' || :'ag' || '/t1', :zero, :sha3) AS m4 \gset
SELECT pg_temp.expect_error('SELECT * FROM tandem_merge_claim()', '42501');
SELECT pg_temp.ok(true, 'apps cannot claim queue jobs');
RESET ROLE;

SET ROLE worker_user;
SELECT id AS c1 FROM tandem_merge_claim() \gset
SELECT pg_temp.ok(:c1 = :m2, 'claim takes the oldest live job (FIFO)');
SELECT id AS c2 FROM tandem_merge_claim() \gset
SELECT pg_temp.ok(:c2 = :m4, 'a second claim skips the busy repo (sequential per repo)');
SELECT pg_temp.ok((SELECT count(*) FROM tandem_merge_claim()) = 0, 'nothing left while both repos are busy');
SELECT tandem_merge_finish(:c1, 'merged', '{"merge_commit":"abc"}');
SELECT id AS c3 FROM tandem_merge_claim() \gset
SELECT pg_temp.ok(:c3 = :m3, 'finishing frees the repo for its next job');
SELECT pg_temp.expect_error(format('SELECT tandem_merge_finish(%s, ''queued'', ''{}'')', :c3), '22023');
SELECT pg_temp.ok(true, 'finish requires a terminal status');
SELECT tandem_merge_finish(:c3, 'rejected_compliance', '{"blocking":2}');
SELECT pg_temp.ok(tandem_merge_requeue(:c2, 'target moved'), 'requeue while attempts remain');
SELECT tandem_worker_event(:'ws', 'repo:' || :'repo' || '/compliance', 'compliance.violation', '{"rule":"raw-color"}');
RESET ROLE;

SELECT pg_temp.ok((SELECT array_agg(type ORDER BY seq) FROM event WHERE stream = 'repo:' || :'repo' || '/merge')
  = '{merge.queued,merge.queued,merge.queued,merge.completed,merge.rejected}', 'queue lifecycle is on the repo merge stream');
SELECT pg_temp.ok((SELECT p.kind = 'service' AND p.display_name = 'orchestrator' FROM event e JOIN principal p ON p.id = e.actor_id
  WHERE e.type = 'merge.completed'), 'worker events are authored by the orchestrator service principal');
SELECT pg_temp.ok((SELECT payload->>'principal_id' FROM event WHERE type = 'merge.rejected') = :'ag',
  'rejections name the pushing agent so it can self-correct');

SET ROLE app_user;
SELECT set_config('tandem.workspace_id', :'ws_b', false) \gset
SELECT pg_temp.ok((SELECT count(*) FROM merge_request) = 0, 'other tenants cannot see the queue');
RESET ROLE;
\o
\echo 'merge_queue.sql: all assertions passed'
