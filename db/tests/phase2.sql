-- Phase 2 data-plane assertions. Run against a freshly migrated, disposable
-- database as a superuser (scripts/test-db.sh does this). Each check raises
-- on failure; ON_ERROR_STOP aborts the run.
\set ON_ERROR_STOP 1
\set QUIET 1
SET client_min_messages = warning;

CREATE FUNCTION pg_temp.expect_error(sql text, want_state text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  EXECUTE sql;
  RAISE EXCEPTION 'expected SQLSTATE % from: %', want_state, sql;
EXCEPTION WHEN OTHERS THEN
  IF SQLSTATE = 'P0001' AND SQLERRM LIKE 'expected SQLSTATE%' THEN RAISE; END IF;
  IF SQLSTATE <> want_state THEN
    RAISE EXCEPTION 'expected SQLSTATE %, got % (%) from: %', want_state, SQLSTATE, SQLERRM, sql;
  END IF;
END $$;

CREATE FUNCTION pg_temp.ok(cond boolean, what text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF cond IS NOT TRUE THEN RAISE EXCEPTION 'FAILED: %', what; END IF;
  RAISE NOTICE 'ok  %', what;
END $$;
SET client_min_messages = notice;
\o /dev/null

-- ── Fixtures (as owner) ────────────────────────────────────────────────
CREATE ROLE app_user LOGIN IN ROLE tandem_app;
CREATE ROLE relay_user LOGIN IN ROLE tandem_relay;

SELECT workspace_id AS ws_a, invite_code AS inv_a FROM tandem_bootstrap_workspace('alpha', 'Alpha') \gset
SELECT workspace_id AS ws_b, invite_code AS inv_b FROM tandem_bootstrap_workspace('beta', 'Beta') \gset
SELECT principal_id AS alice FROM tandem_invite_redeem(sha256(convert_to(:'inv_a', 'UTF8')), 'Alice') \gset
SELECT principal_id AS bob FROM tandem_invite_redeem(sha256(convert_to(:'inv_b', 'UTF8')), 'Bob') \gset
SELECT pg_temp.expect_error(format('SELECT tandem_invite_redeem(sha256(convert_to(%L, ''UTF8'')), ''Mallory'')', :'inv_a'), 'TD004');
SELECT pg_temp.ok(true, 'invite is single-use');

INSERT INTO principal (kind, display_name) VALUES ('agent', 'claude') RETURNING id AS agent1 \gset
INSERT INTO principal (kind, display_name) VALUES ('agent', 'antigravity') RETURNING id AS agent2 \gset
INSERT INTO membership VALUES (:'ws_a', :'agent1', 'agent'), (:'ws_a', :'agent2', 'agent');
INSERT INTO repo (workspace_id, name) VALUES (:'ws_a', 'core') RETURNING id AS repo_a \gset
INSERT INTO repo (workspace_id, name) VALUES (:'ws_b', 'secret') RETURNING id AS repo_b \gset

-- ── RLS ────────────────────────────────────────────────────────────────
SET ROLE app_user;
SELECT pg_temp.ok((SELECT count(*) FROM repo) = 0, 'no context => no rows');
SELECT set_config('tandem.workspace_id', :'ws_a', false), set_config('tandem.principal_id', :'alice', false) \gset
SELECT pg_temp.ok((SELECT array_agg(name) FROM repo) = '{core}', 'tenant A sees only its repo');
SELECT pg_temp.ok((SELECT count(*) FROM workspace) = 1, 'tenant A sees only its workspace');
SELECT pg_temp.ok((SELECT count(*) FROM principal WHERE id = :'bob') = 0, 'tenant A cannot see tenant B principal');
SELECT pg_temp.expect_error(format('INSERT INTO repo (workspace_id, name) VALUES (%L, ''evil'')', :'ws_b'), '42501');
SELECT pg_temp.ok(true, 'cross-tenant insert blocked by WITH CHECK');
SELECT pg_temp.expect_error('SELECT * FROM webauthn_challenge', '42501');
SELECT pg_temp.expect_error('SELECT hash FROM api_token', '42501');
SELECT pg_temp.ok(true, 'pre-auth tables and token hashes unreadable');

-- ── Event store ────────────────────────────────────────────────────────
SELECT seq AS e1, hash AS h1 FROM tandem_append_event('repo:test', 0, 'repo.created', '{"n":1}') \gset
SELECT seq AS e2 FROM tandem_append_event('repo:test', 1, 'repo.updated', '{"n":2}') \gset
SELECT pg_temp.ok((SELECT prev_hash FROM event WHERE seq = :e2) = :'h1'::bytea, 'hash chain links events in a stream');
SELECT pg_temp.expect_error($$SELECT tandem_append_event('repo:test', 1, 'repo.updated', '{}')$$, 'TD001');
SELECT pg_temp.ok(true, 'stale expected_version rejected');
SELECT pg_temp.expect_error($$INSERT INTO event (workspace_id, stream, stream_version, type, actor_id, payload, hash) VALUES (tandem_current_workspace(), 's', 1, 'x.y', tandem_current_principal(), '{}', '\x00')$$, '42501');
SELECT pg_temp.ok(true, 'direct event INSERT denied to app');
RESET ROLE;
SELECT pg_temp.expect_error(format('UPDATE event SET payload = ''{}'' WHERE seq = %s', :e1), '42501');
SELECT pg_temp.expect_error(format('DELETE FROM event WHERE seq = %s', :e1), '42501');
SELECT pg_temp.expect_error('TRUNCATE event', '42501');
SELECT pg_temp.ok(true, 'event store append-only even for the owner');

-- ── Tokens & RBAC ──────────────────────────────────────────────────────
SET ROLE app_user;
SELECT token_id AS t_alice, scopes AS s_alice FROM tandem_issue_token(:'ws_a', :'alice', 'cli_session',
  sha256('alice-token'), '{git:read,git:write,mcp:lease,workspace:admin,bogus}', :'alice',
  interval '90 days', interval '30 days') \gset
SELECT pg_temp.ok(:'s_alice' = '{git:read,git:write,mcp:lease,workspace:admin}', 'unknown scopes dropped at issue');
SELECT pg_temp.ok((SELECT role FROM tandem_authenticate(sha256('alice-token'))) = 'owner', 'authenticate resolves role');
SELECT token_id AS t_agent, scopes AS s_agent FROM tandem_issue_token(:'ws_a', :'agent1', 'agent',
  sha256('agent-token'), '{git:write,workspace:admin}', :'alice', interval '7 days') \gset
SELECT pg_temp.ok(:'s_agent' = '{git:write}', 'delegated agent token capped by agent role');
RESET ROLE;
UPDATE membership SET role = 'viewer' WHERE workspace_id = :'ws_a' AND principal_id = :'alice';
SET ROLE app_user;
SELECT pg_temp.ok((SELECT scopes FROM tandem_authenticate(sha256('alice-token'))) = '{git:read}',
  'role downgrade narrows scopes on the next request');
SELECT pg_temp.expect_error(format($$SELECT tandem_issue_token(%L, %L, 'agent', sha256('x'), '{git:read}', %L)$$,
  :'ws_a', :'agent2', :'alice'), '42501');
SELECT pg_temp.ok(true, 'viewer cannot delegate');
RESET ROLE;
UPDATE membership SET role = 'owner' WHERE workspace_id = :'ws_a' AND principal_id = :'alice';
SET ROLE app_user;
SELECT pg_temp.ok(tandem_revoke_token(:'t_alice'), 'revoke own token');
SELECT pg_temp.ok((SELECT count(*) FROM tandem_authenticate(sha256('alice-token'))) = 0, 'revoked token rejected');
SELECT pg_temp.ok((SELECT count(*) FROM event WHERE type = 'auth.token_issued') = 2, 'token issuance is audited');

-- ── WebAuthn ───────────────────────────────────────────────────────────
SELECT tandem_webauthn_add(:'alice', '\x0102', '\xa5', 5, '{internal}', NULL, false, false) AS cred \gset
SELECT pg_temp.expect_error(format($$SELECT tandem_webauthn_add(%L, '\x0304', '\xa5', 0, '{}', NULL, true, true)$$, :'agent1'), '42501');
SELECT pg_temp.ok(true, 'agents cannot hold passkeys');
SELECT tandem_webauthn_record_use(:'cred', 6, false);
SELECT pg_temp.expect_error(format('SELECT tandem_webauthn_record_use(%L, 6, false)', :'cred'), 'TD002');
SELECT pg_temp.ok(true, 'non-increasing signature counter rejected');
SELECT tandem_webauthn_add(:'alice', '\x0506', '\xa5', 0, '{hybrid}', NULL, true, true) AS synced \gset
SELECT tandem_webauthn_record_use(:'synced', 0, true);
SELECT pg_temp.ok(true, 'synced passkey 0 -> 0 accepted');

SELECT tandem_challenge_create('\xc0ffee', 'login', NULL);
SELECT pg_temp.ok((SELECT found FROM tandem_challenge_consume('\xc0ffee', 'login')), 'challenge consumed once');
SELECT pg_temp.ok(NOT (SELECT found FROM tandem_challenge_consume('\xc0ffee', 'login')), 'challenge replay rejected');

-- ── CLI PKCE code ──────────────────────────────────────────────────────
SELECT tandem_cli_code_issue(sha256('code-1'), repeat('A', 43), :'alice', :'ws_a', :'cred', '{git:read}', 'mbp');
SELECT pg_temp.ok(NOT (SELECT challenge_ok FROM tandem_cli_code_redeem(sha256('code-1'), repeat('B', 43))),
  'wrong PKCE verifier reported');
SELECT pg_temp.ok((SELECT count(*) FROM tandem_cli_code_redeem(sha256('code-1'), repeat('A', 43))) = 0,
  'code burned after a wrong verifier');
SELECT tandem_cli_code_issue(sha256('code-2'), repeat('A', 43), :'alice', :'ws_a', :'cred', '{git:read}', 'mbp');
SELECT pg_temp.ok((SELECT challenge_ok FROM tandem_cli_code_redeem(sha256('code-2'), repeat('A', 43))), 'correct verifier accepted');
SELECT pg_temp.expect_error(format($$SELECT tandem_cli_code_issue(sha256('code-3'), repeat('A', 43), %L, %L, %L, '{}', 'x')$$,
  :'bob', :'ws_a', :'cred'), '42501');
SELECT pg_temp.ok(true, 'CLI code only for workspace members');

-- ── Leases ─────────────────────────────────────────────────────────────
\set base '''0123456789abcdef0123456789abcdef01234567'''
SELECT set_config('tandem.principal_id', :'agent1', false) \gset
SELECT granted AS g1, fencing_token AS f1, lease_id AS l1
  FROM tandem_claim_entity(:'repo_a', '{ts:src/a.ts#function:foo}', 'exclusive', 60, :base) \gset
SELECT pg_temp.ok(:'g1'::boolean AND :f1 = 1, 'first exclusive claim granted, fence 1');

SELECT set_config('tandem.principal_id', :'agent2', false) \gset
SELECT granted AS g2, holder_id AS h2
  FROM tandem_claim_entity(:'repo_a', '{ts:src/a.ts#function:foo}', 'shared', 60, :base) \gset
SELECT pg_temp.ok(NOT :'g2'::boolean AND :'h2' = :'agent1', 'shared denied while exclusive held; holder reported');
SELECT pg_temp.ok((SELECT count(*) FROM tandem_claim_entity(:'repo_a',
    '{ts:src/a.ts#function:foo,ts:src/b.ts#function:bar}', 'exclusive', 60, :base, NULL, true) WHERE granted) = 0,
  'all-or-nothing grants nothing when any key conflicts');
SELECT pg_temp.ok((SELECT count(*) FROM entity_lease WHERE entity_key = 'ts:src/b.ts#function:bar') = 0,
  'all-or-nothing left no partial lease');
SELECT pg_temp.expect_error(format($$SELECT tandem_claim_entity(%L, '{ts:a.ts#x}', 'exclusive', 901, %L)$$, :'repo_a', :base), '22023');
SELECT pg_temp.ok(true, 'TTL above 900s rejected');
SELECT pg_temp.expect_error(format($$SELECT tandem_claim_entity(%L, '{ts:a.ts#x}', 'exclusive', 60, %L)$$, :'repo_b', :base), '42704');
SELECT pg_temp.ok(true, 'cannot lease in another tenant''s repo');
SELECT pg_temp.ok((SELECT count(*) FROM tandem_release_entity(ARRAY[:'l1'::uuid])) = 0, 'cannot release another holder''s lease');

SELECT set_config('tandem.principal_id', :'agent1', false) \gset
SELECT pg_temp.ok((SELECT count(*) FROM tandem_renew_lease(ARRAY[:'l1'::uuid], 1)) = 1, 'holder renews');
SELECT pg_sleep(1.2);
SELECT set_config('tandem.principal_id', :'agent2', false) \gset
SELECT granted AS g3, fencing_token AS f3
  FROM tandem_claim_entity(:'repo_a', '{ts:src/a.ts#function:foo}', 'exclusive', 60, :base) \gset
SELECT pg_temp.ok(:'g3'::boolean AND :f3 = 2, 'expired lease taken over, fence advanced to 2');
SELECT pg_temp.ok((SELECT count(*) FROM event WHERE type = 'entity.lease_expired') = 1, 'expiry audited without a reaper');
SELECT set_config('tandem.principal_id', :'agent1', false) \gset
SELECT pg_temp.ok((SELECT count(*) FROM tandem_renew_lease(ARRAY[:'l1'::uuid], 60)) = 0, 'expired lease cannot be revived');

-- ── Relay ──────────────────────────────────────────────────────────────
RESET ROLE;
SELECT set_config('tandem.workspace_id', :'ws_b', false), set_config('tandem.principal_id', :'bob', false) \gset
SET ROLE app_user;
SELECT tandem_append_event('repo:secret', NULL, 'repo.created', '{}');
RESET ROLE;
SET ROLE relay_user;
SELECT pg_temp.ok((SELECT count(DISTINCT workspace_id) FROM event) = 2, 'relay reads every workspace');
SELECT pg_temp.ok((SELECT count(*) FROM tandem_events_since('0', 0, 1000)) = (SELECT count(*) FROM event),
  'tandem_events_since returns all committed events');
RESET ROLE;
\o
\echo 'phase2.sql: all assertions passed'
