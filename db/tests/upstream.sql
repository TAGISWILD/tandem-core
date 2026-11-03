-- Upstream sync assertions (Phase 8). Runs after merge_queue.sql in one session.
\set ON_ERROR_STOP 1
\set QUIET 1
SET client_min_messages = notice;
\o /dev/null

INSERT INTO upstream_link (workspace_id, repo_id, provider, api_base_url, git_url, remote_path, credential_ref)
VALUES (:'ws', :'repo', 'github', 'https://api.github.com', 'https://github.com/acme/app.git', 'acme/app', 'env:GH_ACME')
RETURNING id AS link \gset
SELECT pg_temp.expect_error($$INSERT INTO upstream_link (workspace_id, repo_id, provider, api_base_url, git_url, remote_path, credential_ref)
  VALUES ((SELECT id FROM workspace LIMIT 1), (SELECT id FROM repo LIMIT 1), 'github', 'x', 'y', 'z', 'ghp_literal_secret')$$, '23514');
SELECT pg_temp.ok(true, 'credential_ref must name a secret, never hold one');

SET ROLE app_user;
SELECT set_config('tandem.workspace_id', :'ws', false), set_config('tandem.principal_id', :'owner', false) \gset
SELECT tandem_merge_enqueue(:'repo', 'refs/tandem/milestones/v1.0', :zero, :sha1);
SELECT pg_temp.ok((SELECT count(*) FROM upstream_job WHERE kind = 'promote' AND milestone = 'v1.0' AND sha = :sha1) = 1,
  'a milestone push queues a promote job per upstream link');
SELECT pg_temp.ok((SELECT count(*) FROM merge_request WHERE sha = :sha1 AND ref LIKE 'refs/tandem/milestones/%') = 0,
  'milestones are not merge-queued');
RESET ROLE;

SET ROLE worker_user;
SELECT tandem_upstream_webhook(:'link', 'delivery-1', :sha2) AS j1 \gset
SELECT pg_temp.ok(tandem_upstream_webhook(:'link', 'delivery-1', :sha2) IS NULL, 'webhook retries are deduplicated');
SELECT id AS p1, kind AS k1 FROM tandem_upstream_claim() \gset
SELECT pg_temp.ok(:'k1' = 'promote', 'jobs run in order');
SELECT pg_temp.ok((SELECT count(*) FROM tandem_upstream_claim()) = 0, 'one job at a time per link');
SELECT tandem_upstream_finish(:p1, 'done', '{"change_request":{"number":7}}');
SELECT id AS i1 FROM tandem_upstream_claim() \gset
SELECT pg_temp.ok(:i1 = :j1, 'then the inbound job');
SELECT tandem_upstream_enqueue_merge(:'link', 'refs/tandem/upstream/' || :'link' || '/main', :sha2) AS mq \gset
SELECT pg_temp.expect_error(format($$SELECT tandem_upstream_enqueue_merge(%L, 'refs/tandem/agents/x/y', %L)$$, :'link', :sha2), '22023');
SELECT pg_temp.ok(true, 'inbound merges only from the link''s own upstream refs');
SELECT tandem_upstream_finish(:i1, 'done', '{}');
RESET ROLE;

SELECT pg_temp.ok((SELECT p.display_name FROM merge_request m JOIN principal p ON p.id = m.principal_id WHERE m.id = :mq) = 'upstream-sync',
  'inbound changes enter the merge queue as the upstream-sync service');
SELECT pg_temp.ok((SELECT queued_seq IS NOT NULL FROM merge_request WHERE id = :mq), 'queued_seq recorded for the Tandem-Origin trailer');
SELECT pg_temp.ok((SELECT array_agg(type ORDER BY seq) FROM event WHERE stream = 'upstream:' || :'link') = '{upstream.promoted,upstream.updated}',
  'promotion and inbound outcomes are events');

-- WebSocket tickets: a short-lived kind that events-gw may verify.
SELECT tandem_issue_token(:'ws', :'owner', 'ws_ticket', sha256('ticket-1'), '{events:read}', :'owner', interval '60 seconds');
SET ROLE relay_user;
SELECT pg_temp.ok((SELECT kind = 'ws_ticket' AND workspace_id = :'ws' FROM tandem_authenticate(sha256('ticket-1'))),
  'events-gw (relay role) can verify a ticket and learn its workspace');
RESET ROLE;
\o
\echo 'upstream.sql: all assertions passed'
