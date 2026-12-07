-- "Continue with GitHub" accounts. Runs after upstream.sql in one session.
\set ON_ERROR_STOP 1
\set QUIET 1
SET client_min_messages = notice;
\o /dev/null

SET ROLE app_user;
SELECT * FROM tandem_github_signin(1001, 'Octo_Cat', 'Octo Cat', 'https://avatars.example/1') \gset gh1_
SELECT pg_temp.ok(:'gh1_created'::boolean AND :'gh1_workspace_slug' = 'octo-cat', 'first sign-in creates an account and a personal workspace');
RESET ROLE;
SELECT pg_temp.ok((SELECT role = 'owner' FROM membership WHERE principal_id = :'gh1_principal_id'), 'the new user owns it');
SET ROLE app_user;
SELECT * FROM tandem_github_signin(1001, 'octo-cat-renamed', 'Octo Cat', NULL) \gset gh1b_
SELECT pg_temp.ok(:'gh1b_principal_id' = :'gh1_principal_id' AND NOT :'gh1b_created'::boolean,
  'a returning GitHub user gets the same principal, keyed by GitHub id not login');
RESET ROLE;
SELECT pg_temp.ok((SELECT count(*) FROM membership WHERE principal_id = :'gh1_principal_id') = 1, 'and no second workspace');
SET ROLE app_user;

SELECT * FROM tandem_github_signin(1002, 'octo-cat', 'Clash', NULL) \gset gh2_
SELECT pg_temp.ok(:'gh2_workspace_slug' = 'octo-cat-2', 'slug clashes get a numeric suffix');
SELECT * FROM tandem_github_signin(1003, '--', '', NULL) \gset gh3_
SELECT pg_temp.ok(:'gh3_workspace_slug' ~ '^user', 'logins with no usable characters still get a valid slug');
RESET ROLE;

-- Invites: a new GitHub user joins the inviting workspace, with no personal one.
INSERT INTO principal_invite (code_hash, workspace_id, role, expires_at)
VALUES (sha256('gh-invite-1'), :'ws', 'maintainer', now() + interval '1 hour');
INSERT INTO principal_invite (code_hash, workspace_id, role, expires_at)
VALUES (sha256('gh-invite-2'), :'ws', 'viewer', now() + interval '1 hour');
SET ROLE app_user;
SELECT * FROM tandem_github_signin(2001, 'invitee', 'Invitee', NULL, sha256('gh-invite-1')) \gset inv_
RESET ROLE;
SELECT pg_temp.ok((SELECT array_agg(role) FROM membership WHERE principal_id = :'inv_principal_id') = '{maintainer}',
  'a new user with an invite joins that workspace only');
SET ROLE app_user;
SELECT pg_temp.expect_error($$SELECT * FROM tandem_github_signin(2002, 'reuser', 'R', NULL, sha256('gh-invite-1'))$$, 'TD004');
SELECT pg_temp.ok(true, 'an invite is single use');
SELECT * FROM tandem_github_signin(1001, 'octo-cat', 'Octo Cat', NULL, sha256('gh-invite-2')) \gset join_
RESET ROLE;
SELECT pg_temp.ok((SELECT count(*) FROM membership WHERE principal_id = :'gh1_principal_id') = 2,
  'an existing user with an invite gains the membership');
SET ROLE app_user;

-- Linking: a signed-in (e.g. passkey-only) principal attaches a GitHub account.
SELECT pg_temp.expect_error(format($$SELECT * FROM tandem_github_signin(1001, 'octo-cat', 'x', NULL, NULL, %L)$$, :'inv_principal_id'), 'TD006');
SELECT pg_temp.ok(true, 'a GitHub account linked to someone else cannot be linked again');
SELECT pg_temp.expect_error('SELECT * FROM github_identity', '42501');
SELECT pg_temp.expect_error('SELECT * FROM oauth_request', '42501');
SELECT pg_temp.ok(true, 'identity and OAuth tables are only reachable through the functions');

-- OAuth round trips are single use and expire.
SELECT tandem_oauth_request_create(sha256('state-1'), 'verifier-1', '{"kind":"web","next":"/control"}', NULL);
SELECT pg_temp.ok((SELECT intent->>'next' FROM tandem_oauth_request_consume(sha256('state-1'))) = '/control', 'state redeems once');
SELECT pg_temp.ok((SELECT count(*) FROM tandem_oauth_request_consume(sha256('state-1'))) = 0, 'and never twice');
SELECT pg_temp.expect_error($$SELECT tandem_free_slug('x')$$, '42501');
SELECT pg_temp.ok(true, 'internal helpers are not callable by the app');
RESET ROLE;
\o
\echo 'github.sql: all assertions passed'
