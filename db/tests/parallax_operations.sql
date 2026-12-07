-- Run after parallax_projection_fixtures.sql in a read-committed transaction.
\set ON_ERROR_STOP 1
\set scope_id '02000000-0000-4000-8000-000000000021'
\set workspace_id '02000000-0000-4000-8000-000000000001'
\set source_id '03000000-0000-4000-8000-000000000031'

SELECT pg_temp.ok(
  parallax.canonical_operation_json('{"b":[2.00],"a":1.0}') =
    '{"a":1,"b":[2]}'::jsonb
  AND parallax.canonical_operation_json('{"b":[2.00],"a":1.0}')::text =
    parallax.canonical_operation_json('{"a":1,"b":[2]}')::text,
  'canonical digest input normalizes object keys and numeric scale');

SET SESSION AUTHORIZATION tandem_web;
SELECT parallax.issue_operation(sha256('s02-projection-publisher-only'), :'scope_id')->>'operation_id' AS operation_id \gset
RESET SESSION AUTHORIZATION;
SELECT jsonb_build_object('operation_id', :'operation_id', 'scope', :'scope_id', 'object_id', :'source_id',
  'object_type', 'source', 'action', 'register_source', 'expected_version', NULL,
  'protocol_version', 1, 'depends_on', '[]'::jsonb, 'payload', '{}'::jsonb) AS operation_body \gset

CREATE FUNCTION pg_temp.parallax_fail_feed() RETURNS trigger LANGUAGE plpgsql AS $body$
BEGIN
  RAISE EXCEPTION 'forced feed error' USING ERRCODE = 'XX001';
END
$body$;
CREATE TRIGGER parallax_test_feed_failure BEFORE INSERT ON parallax.feed
FOR EACH ROW EXECUTE FUNCTION pg_temp.parallax_fail_feed();

SET SESSION AUTHORIZATION tandem_web;
SELECT pg_temp.expect_error(format('SELECT parallax.apply_operation(sha256(%L), %L)',
  's02-projection-publisher-only', :'operation_body'), 'XX001');
RESET SESSION AUTHORIZATION;

SELECT pg_temp.ok(
  NOT EXISTS (SELECT 1 FROM parallax.source_lineage WHERE source_id = :'source_id')
  AND NOT EXISTS (SELECT 1 FROM parallax.operation_receipt WHERE operation_id = :'operation_id')
  AND (SELECT feed_head = 1 FROM parallax.workspace_state WHERE workspace_id = :'workspace_id'),
  'feed failure rolls back the mutation, receipt, and sequence allocation');
DROP TRIGGER parallax_test_feed_failure ON parallax.feed;

SET SESSION AUTHORIZATION tandem_web;
SELECT parallax.apply_operation(sha256('s02-projection-publisher-only'), :'operation_body') AS first_receipt \gset
SELECT pg_temp.ok(
  :'first_receipt'::jsonb->>'result' = 'applied'
  AND parallax.apply_operation(sha256('s02-projection-publisher-only'), :'operation_body') = :'first_receipt'::jsonb,
  'a lost response can be retried without another mutation');
RESET SESSION AUTHORIZATION;
SELECT pg_temp.ok(
  (SELECT count(*) = 1 FROM parallax.feed WHERE operation_id = :'operation_id')
  AND (SELECT count(*) = 1 FROM parallax.operation_receipt WHERE operation_id = :'operation_id'),
  'one feed entry and one receipt survive a successful replay');

UPDATE parallax.workspace_state SET recovery_epoch = gen_random_uuid() WHERE workspace_id = :'workspace_id';
SET SESSION AUTHORIZATION tandem_web;
SELECT pg_temp.ok(
  parallax.apply_operation(sha256('s02-projection-publisher-only'), :'operation_body')->>'error' = 'operation_expired',
  'a new recovery epoch invalidates an old operation ticket');
SELECT parallax.issue_operation(sha256('s02-projection-publisher-only'), :'scope_id')->>'operation_id' AS new_operation_id \gset
SELECT pg_temp.ok(
  parallax.apply_operation(sha256('s02-projection-publisher-only'),
    :'operation_body'::jsonb || jsonb_build_object('operation_id', :'new_operation_id',
      'object_id', gen_random_uuid(), 'depends_on', jsonb_build_array(:'operation_id')))->>'error' = 'dependency_pending',
  'a restored receipt from an old epoch cannot satisfy a fresh dependency');
RESET SESSION AUTHORIZATION;

SET SESSION AUTHORIZATION tandem_orch;
SELECT pg_temp.expect_error('SELECT parallax.issue_operation(sha256(''s02-projection-publisher-only''), gen_random_uuid())', '42501');
RESET SESSION AUTHORIZATION;
ROLLBACK;
\echo parallax_operations.sql: all assertions passed
