-- The test runner opens a repeatable-read transaction before loading the fixtures.
\set ON_ERROR_STOP 1
\set public_id '02000000-0000-4000-8000-000000000041'
\set sealed_id '02000000-0000-4000-8000-000000000042'
SELECT publication_id AS delayed_id FROM parallax.feed
WHERE workspace_id = '02000000-0000-4000-8000-000000000001' AND seq = 1 \gset

SET SESSION AUTHORIZATION tandem_web;
SELECT parallax.read_projections(sha256('s02-projection-alice'), :'public_id') AS alice_before \gset
SELECT pg_temp.ok(
  (:'alice_before'::jsonb #>> '{projections,0,revision_id}') = '02000000-0000-4000-8000-000000000051'
  AND (:'alice_before'::jsonb #> '{projections,0,fields}') ?& ARRAY['title', 'derived.title', 'evidence.public', 'derived.public']
  AND NOT (:'alice_before'::jsonb #> '{projections,0,fields}') ?|
    ARRAY['evidence.private','reference.private','derived.private','reference.related_title','unstructured','derived.undeclared'],
  'public conclusion omits private evidence, labels, transitive derivatives and nested values');
SELECT pg_temp.ok(
  (parallax.read_projections(sha256('s02-projection-bob'), :'public_id') #> '{projections,0,fields}') ?&
    ARRAY['evidence.private','reference.private','derived.private','reference.related_title'],
  'recipient with every dependency can see the fields');
SELECT pg_temp.ok(
  parallax.read_projections(sha256('s02-projection-alice'), :'sealed_id')->>'total' = '0'
  AND parallax.read_projections(sha256('s02-projection-other'), :'public_id')->>'total' = '0'
  AND parallax.read_projections(sha256('s02-projection-publisher-only')) IS NULL,
  'undiscoverable and cross-tenant publications are absent and read scope is required');
SELECT pg_temp.ok(
  parallax.read_projections(sha256('s02-projection-alice'), p_query => 'Nimbus')->>'total' = '0'
  AND parallax.read_projections(sha256('s02-projection-bob'), p_query => 'Nimbus')->>'total' = '1'
  AND parallax.read_projections(sha256('s02-projection-alice'), p_query => 'Pilot')->>'total' = '2'
  AND (parallax.read_projections(sha256('s02-projection-alice'), p_query => 'Pilot', p_limit => 1)
       #>> '{projections,0,publication_id}') = :'public_id',
  'search matches, counts and ranks over authorized fields');
SELECT pg_temp.ok(
  (parallax.read_projections(sha256('s02-projection-alice'), p_query => 'Orchid', p_title_only => true)
   #>> '{projections,0,snippet}') = 'Orchid Launch Title',
  'title-only search returns a snippet from the visible title');
SELECT pg_temp.expect_error(
  'SELECT * FROM parallax.viewer_fields(gen_random_uuid(), gen_random_uuid())', '42501');
RESET SESSION AUTHORIZATION;

UPDATE parallax.audience_grant SET revoked_at = now()
WHERE workspace_id = '02000000-0000-4000-8000-000000000001'
  AND publication_id = :'public_id' AND field_name = 'title'
  AND grantee_id = '02000000-0000-4000-8000-000000000012';

SET SESSION AUTHORIZATION tandem_web;
SELECT parallax.read_projections(sha256('s02-projection-alice'), :'delayed_id') AS alice_after \gset
SELECT pg_temp.ok(
  (:'alice_before'::jsonb->>'access_generation') <> (:'alice_after'::jsonb->>'access_generation')
  AND (:'alice_after'::jsonb #> '{projections,0,fields}') ? 'conclusion'
  AND NOT (:'alice_after'::jsonb #> '{projections,0,fields}') ?| ARRAY['title', 'derived.title'],
  'delayed delivery sees current grants and access generation without advancing the feed');
SELECT pg_temp.ok(
  parallax.read_projections(sha256('s02-projection-alice'), p_query => 'Orchid')->>'total' = '0'
  AND parallax.read_projections(sha256('s02-projection-alice'), p_query => 'Orchid', p_title_only => true)->'projections' = '[]'::jsonb
  AND (parallax.read_projections(sha256('s02-projection-alice'))->'projections')::text NOT LIKE '%Orchid%'
  AND (parallax.read_projections(sha256('s02-projection-bob'), :'public_id') #> '{projections,0,fields}') ? 'title',
  'list and both searches remove the revoked title and its derivative for only the affected viewer');
RESET SESSION AUTHORIZATION;

SET SESSION AUTHORIZATION tandem_mcp;
SELECT pg_temp.expect_error(
  'SELECT parallax.read_projections(sha256(''s02-projection-alice''))', '42501');
RESET SESSION AUTHORIZATION;

SAVEPOINT before_unreviewed_change;
UPDATE parallax.publication_revision SET projection = projection || '{"conclusion":"Unreviewed replacement"}'::jsonb
WHERE publication_id = :'public_id' AND revision_id = '02000000-0000-4000-8000-000000000051';
SET SESSION AUTHORIZATION tandem_web;
SELECT pg_temp.ok(
  parallax.read_projections(sha256('s02-projection-bob'), :'public_id')->>'total' = '0',
  'changing an approved projection makes it unavailable until a fresh approval');
RESET SESSION AUTHORIZATION;
ROLLBACK TO SAVEPOINT before_unreviewed_change;

INSERT INTO parallax.moderation (workspace_id, publication_id, revision_id, submitted_by, reviewer_id, decision)
SELECT workspace_id, publication_id, current_revision_id, publisher_id, '02000000-0000-4000-8000-000000000013', 'quarantine'
FROM parallax.publication WHERE publication_id = :'public_id';
SET SESSION AUTHORIZATION tandem_web;
SELECT pg_temp.ok(
  parallax.read_projections(sha256('s02-projection-bob'), :'public_id')->>'total' = '0',
  'quarantine suppresses the previously approved revision');
RESET SESSION AUTHORIZATION;
ROLLBACK;
\echo parallax_projections.sql: all assertions passed
