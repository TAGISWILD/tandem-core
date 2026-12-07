-- Real service roles are provisioned by db/dev-init. Fixtures roll back.
\set ON_ERROR_STOP 1
BEGIN;

CREATE FUNCTION pg_temp.check_parallax(passed boolean, label text) RETURNS void LANGUAGE plpgsql AS $body$
BEGIN
  IF passed IS NOT TRUE THEN
    RAISE EXCEPTION 'FAILED: %', label;
  END IF;
  RAISE NOTICE 'ok  %', label;
END
$body$;

CREATE FUNCTION pg_temp.parallax_expect_error(query text, want_state text)
  RETURNS void LANGUAGE plpgsql AS $body$
BEGIN
  EXECUTE query;
  RAISE EXCEPTION 'expected SQLSTATE %', want_state;
EXCEPTION WHEN OTHERS THEN
  IF SQLSTATE <> want_state THEN RAISE; END IF;
END
$body$;

SELECT pg_temp.check_parallax(
  (SELECT count(*) = 4 AND bool_and(rolcanlogin AND NOT rolsuper AND NOT rolbypassrls)
   FROM pg_roles WHERE rolname IN ('tandem_web', 'tandem_mcp', 'tandem_orch', 'tandem_events')),
  'service logins cannot bypass RLS');
SELECT pg_temp.check_parallax(
  (SELECT count(*) >= 13 AND bool_and(c.relrowsecurity
    AND NOT pg_has_role('tandem_web', c.relowner, 'MEMBER')
    AND NOT pg_has_role('tandem_mcp', c.relowner, 'MEMBER')
    AND NOT pg_has_role('tandem_orch', c.relowner, 'MEMBER')
    AND NOT pg_has_role('tandem_events', c.relowner, 'MEMBER'))
   FROM pg_class c WHERE c.relnamespace = 'parallax'::regnamespace AND c.relkind = 'r'),
  'protected tables have RLS and separate ownership');
SELECT pg_temp.check_parallax(
  NOT EXISTS (
    SELECT 1 FROM pg_roles elevated CROSS JOIN pg_roles runtime
    WHERE (elevated.rolsuper OR elevated.rolbypassrls OR elevated.rolname = 'parallax_maintenance')
      AND runtime.rolname IN ('tandem_web', 'tandem_mcp', 'tandem_orch', 'tandem_events')
      AND pg_has_role(runtime.oid, elevated.oid, 'MEMBER')
  ), 'runtime logins cannot assume privileged roles');
SELECT pg_temp.check_parallax(
  NOT EXISTS (
    SELECT 1 FROM pg_class c CROSS JOIN pg_roles r
    WHERE c.relnamespace = 'parallax'::regnamespace AND c.relkind = 'r'
      AND r.rolname IN ('tandem_web', 'tandem_mcp', 'tandem_orch', 'tandem_events')
      AND has_table_privilege(r.oid, c.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
  ), 'runtime roles have no base-table grants');

INSERT INTO workspace (slug, name) VALUES ('parallax-a', 'Parallax A') RETURNING id AS ws_a \gset
INSERT INTO workspace (slug, name) VALUES ('parallax-b', 'Parallax B') RETURNING id AS ws_b \gset
INSERT INTO repo (workspace_id, name) VALUES (:'ws_a', 'core') RETURNING id AS repo_a \gset
INSERT INTO repo (workspace_id, name) VALUES (:'ws_b', 'core') RETURNING id AS repo_b \gset
INSERT INTO principal (kind, display_name) VALUES ('human', 'Author') RETURNING id AS author \gset
INSERT INTO principal (kind, display_name) VALUES ('human', 'Other') RETURNING id AS other \gset
INSERT INTO principal (kind, display_name) VALUES ('agent', 'Agent') RETURNING id AS agent \gset
INSERT INTO membership (workspace_id, principal_id, role) VALUES
  (:'ws_a', :'author', 'owner'), (:'ws_b', :'other', 'viewer'), (:'ws_a', :'agent', 'agent');
INSERT INTO api_token (workspace_id, principal_id, kind, hash, scopes, expires_at) VALUES
  (:'ws_a', :'author', 'cli_session', sha256('p6-s01-author-token'), '{parallax:read,parallax:publish,parallax:review}', now() + interval '1 hour'),
  (:'ws_b', :'other', 'cli_session', sha256('p6-s01-viewer-token'), '{parallax:read,parallax:review}', now() + interval '1 hour'),
  (:'ws_a', :'author', 'web_session', sha256('p6-s01-browser-token'), '{parallax:read}', now() + interval '1 hour'),
  (:'ws_a', :'agent', 'agent', sha256('p6-s01-agent-token'), '{parallax:read}', now() + interval '1 hour'),
  (:'ws_a', :'author', 'cli_session', sha256('p6-s01-expired-token'), '{parallax:read}', now() - interval '1 hour');
INSERT INTO parallax.workspace_state (workspace_id) VALUES (:'ws_a'), (:'ws_b');
INSERT INTO parallax.source_lineage (workspace_id, repo_id, source_id, owner_id)
VALUES (:'ws_a', :'repo_a', gen_random_uuid(), :'author') RETURNING source_id AS source_a \gset
INSERT INTO parallax.source_lineage (workspace_id, repo_id, source_id, owner_id)
VALUES (:'ws_b', :'repo_b', gen_random_uuid(), :'other') RETURNING source_id AS source_b \gset
INSERT INTO parallax.publication (workspace_id, repo_id, source_id, publisher_id)
VALUES (:'ws_a', :'repo_a', :'source_a', :'author') RETURNING publication_id AS pub_a \gset
INSERT INTO parallax.publication_revision (workspace_id, publication_id, submitted_by, audience, projection)
VALUES (:'ws_a', :'pub_a', :'author', 'team', '{"conclusion":"fixture"}') RETURNING revision_id AS rev_a \gset
INSERT INTO parallax.conflict_set (workspace_id, repo_id)
VALUES (:'ws_b', :'repo_b') RETURNING conflict_id AS conflict_b \gset

SELECT pg_temp.parallax_expect_error(format(
  'INSERT INTO parallax.source_lineage (workspace_id, repo_id, source_id, owner_id) VALUES (%L, %L, gen_random_uuid(), %L)',
  :'ws_a', :'repo_b', :'author'), '23503');
SELECT pg_temp.parallax_expect_error(format(
  'INSERT INTO parallax.publication (workspace_id, repo_id, source_id, publisher_id) VALUES (%L, %L, %L, %L)',
  :'ws_a', :'repo_a', :'source_b', :'author'), '23503');
SELECT pg_temp.parallax_expect_error(format(
  'INSERT INTO parallax.audience_grant (workspace_id, publication_id, revision_id, audience, field_name) VALUES (%L, %L, %L, %L, %L)',
  :'ws_b', :'pub_a', :'rev_a', 'team', 'conclusion'), '23503');
SELECT pg_temp.parallax_expect_error(format(
  'INSERT INTO parallax.conflict_member VALUES (%L, %L, %L, %L, %L)',
  :'ws_b', :'repo_b', :'conflict_b', :'pub_a', :'rev_a'), '23503');
SELECT pg_temp.parallax_expect_error(format(
  'INSERT INTO parallax.moderation (workspace_id, publication_id, revision_id, submitted_by, reviewer_id, decision) VALUES (%L, %L, %L, %L, %L, %L)',
  :'ws_a', :'pub_a', :'rev_a', :'author', :'author', 'approve'), '23514');

SET SESSION AUTHORIZATION tandem_web;
SELECT set_config('tandem.workspace_id', :'ws_b', true), set_config('tandem.principal_id', :'other', true) \gset
SELECT pg_temp.check_parallax(
  (SELECT workspace_id = :'ws_a' AND principal_id = :'author' AND 'parallax:publish' = ANY(scopes)
   FROM parallax.authenticate_request(sha256('p6-s01-author-token'))),
  'web identity comes from the token even with a different transaction context');
SELECT pg_temp.check_parallax(
  (SELECT workspace_id = :'ws_b' AND principal_id = :'other' AND scopes = '{parallax:read}'
   FROM parallax.authenticate_request(sha256('p6-s01-viewer-token'))),
  'live role caps viewer scopes');
SELECT pg_temp.check_parallax(
  NOT EXISTS (SELECT FROM parallax.authenticate_request(sha256('p6-s01-browser-token')))
  AND NOT EXISTS (SELECT FROM parallax.authenticate_request(sha256('p6-s01-agent-token')))
  AND NOT EXISTS (SELECT FROM parallax.authenticate_request(sha256('p6-s01-expired-token')))
  AND NOT EXISTS (SELECT FROM parallax.authenticate_request(sha256('p6-s01-invalid-token'))),
  'non-CLI, expired and unknown tokens fail closed');
SELECT pg_temp.parallax_expect_error('SELECT projection FROM parallax.publication_revision', '42501');
SELECT pg_temp.parallax_expect_error('SELECT parallax.suspend_workspace(gen_random_uuid(), ''restore'')', '42501');
RESET SESSION AUTHORIZATION;

SET SESSION AUTHORIZATION tandem_mcp;
SELECT pg_temp.parallax_expect_error('SELECT * FROM parallax.authenticate_request(sha256(''author-token''))', '42501');
SELECT pg_temp.parallax_expect_error('SELECT projection FROM parallax.publication_revision', '42501');
RESET SESSION AUTHORIZATION;

SET SESSION AUTHORIZATION tandem_orch;
SELECT pg_temp.check_parallax(parallax.lock_current_source(:'ws_a', :'source_a', 0), 'worker can lock live lineage');
SELECT pg_temp.check_parallax(
  NOT parallax.lock_current_source(:'ws_a', :'source_a', 1)
  AND NOT parallax.lock_current_source(:'ws_a', :'source_b', 0),
  'worker rejects stale generation and mismatched tenant');
SELECT pg_temp.parallax_expect_error('SELECT projection FROM parallax.publication_revision', '42501');
SELECT pg_temp.parallax_expect_error('SELECT parallax.suspend_workspace(gen_random_uuid(), ''restore'')', '42501');
RESET SESSION AUTHORIZATION;

UPDATE parallax.source_lineage SET generation = 1, deleted_at = now() WHERE workspace_id = :'ws_a';
SET SESSION AUTHORIZATION tandem_orch;
SELECT pg_temp.check_parallax(
  NOT parallax.lock_current_source(:'ws_a', :'source_a', 0)
  AND NOT parallax.lock_current_source(:'ws_a', :'source_a', 1),
  'deleted lineage is fenced at both generations');
RESET SESSION AUTHORIZATION;

DELETE FROM membership WHERE workspace_id = :'ws_a' AND principal_id = :'author';
SET SESSION AUTHORIZATION tandem_web;
SELECT pg_temp.check_parallax(NOT EXISTS (
  SELECT FROM parallax.authenticate_request(sha256('p6-s01-author-token'))), 'membership revocation rejects the token');
RESET SESSION AUTHORIZATION;
SELECT pg_temp.check_parallax(
  (SELECT publisher_id = :'author' FROM parallax.publication WHERE publication_id = :'pub_a'),
  'historical actor survives membership revocation');

SELECT access_generation AS access_before FROM parallax.workspace_state WHERE workspace_id = :'ws_b' \gset
CREATE ROLE parallax_test_operator LOGIN IN ROLE parallax_maintenance;
SET SESSION AUTHORIZATION parallax_test_operator;
SELECT parallax.suspend_workspace(:'ws_b', 'restore');
SELECT pg_temp.parallax_expect_error('SELECT * FROM parallax.maintenance_audit', '42501');
RESET SESSION AUTHORIZATION;
SELECT pg_temp.check_parallax(
  (SELECT serving_suspended AND access_generation = :access_before + 1 FROM parallax.workspace_state WHERE workspace_id = :'ws_b')
  AND (SELECT count(*) = 1 FROM parallax.maintenance_audit
       WHERE workspace_id = :'ws_b' AND operator_login = 'parallax_test_operator' AND reason = 'restore'),
  'maintenance hold rotates access generation and records the operator');

SET SESSION AUTHORIZATION tandem_web;
SELECT pg_temp.check_parallax(NOT EXISTS (
  SELECT FROM parallax.authenticate_request(sha256('p6-s01-viewer-token'))), 'suspended workspace rejects publication requests');
RESET SESSION AUTHORIZATION;
SET SESSION AUTHORIZATION tandem_orch;
SELECT pg_temp.check_parallax(
  NOT parallax.lock_current_source(:'ws_b', :'source_b', 0), 'suspended workspace also fences workers');
RESET SESSION AUTHORIZATION;
ROLLBACK;
\echo parallax_publication.sql: all assertions passed
