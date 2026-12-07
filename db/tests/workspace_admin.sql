-- Workspace management (repos, members, invites, agents, onboarding). Runs
-- after github.sql in one session, reusing its helpers and app_user.
\set ON_ERROR_STOP 1
\set QUIET 1
SET client_min_messages = notice;
\o /dev/null

SET ROLE app_user;
SELECT principal_id AS o FROM tandem_github_signin(3001, 'wa-owner', 'Owner', NULL) \gset
SELECT workspace_id AS w FROM tandem_principal_workspaces(:'o') \gset
SELECT set_config('tandem.workspace_id', :'w', false), set_config('tandem.principal_id', :'o', false) \gset

-- Repositories
SELECT tandem_repo_create('web') AS r1 \gset
SELECT pg_temp.ok((SELECT name FROM repo WHERE id = :'r1') = 'web', 'an owner creates a repository');
SELECT pg_temp.expect_error($$SELECT tandem_repo_create('Bad Name')$$, '22023');
SELECT pg_temp.expect_error($$SELECT tandem_repo_create('web')$$, '23505');
SELECT pg_temp.ok(true, 'repository names are validated and unique per workspace');

-- Invites
SELECT tandem_invite_create(sha256('wa-invite'), 'maintainer', interval '1 day') AS inv \gset
SELECT pg_temp.ok((SELECT count(*) FROM tandem_invites()) = 1, 'pending invites are listed for admins');
SELECT pg_temp.expect_error($$SELECT tandem_invite_create(sha256('x'), 'agent', interval '1 day')$$, '22023');
SELECT pg_temp.expect_error($$SELECT tandem_invite_create(sha256('x'), 'viewer', interval '90 days')$$, '22023');
SELECT pg_temp.ok(true, 'invites can''t be for agents or last longer than 30 days');
SELECT principal_id AS m FROM tandem_github_signin(3002, 'wa-member', 'Member', NULL, sha256('wa-invite')) \gset
SELECT pg_temp.ok((SELECT role FROM tandem_members() WHERE principal_id = :'m') = 'maintainer', 'the invitee joins with the invited role');
SELECT pg_temp.ok((SELECT count(*) FROM tandem_invites()) = 0, 'a used invite is no longer pending');
SELECT tandem_invite_create(sha256('wa-invite-2'), 'viewer', interval '1 day') AS inv2 \gset
SELECT pg_temp.ok(tandem_invite_revoke(:'inv2'), 'an invite can be revoked');
SELECT pg_temp.expect_error($$SELECT * FROM tandem_github_signin(3003, 'wa-late', 'Late', NULL, sha256('wa-invite-2'))$$, 'TD004');
SELECT pg_temp.ok(true, 'a revoked invite can''t be redeemed');

-- As the maintainer
SELECT set_config('tandem.principal_id', :'m', false) \gset
SELECT tandem_repo_create('api') AS r2 \gset
SELECT pg_temp.ok(:'r2' IS NOT NULL, 'maintainers create repositories');
SELECT pg_temp.expect_error($$SELECT tandem_invite_create(sha256('y'), 'viewer', interval '1 day')$$, '42501');
SELECT pg_temp.expect_error(format($$SELECT tandem_member_set_role(%L, 'viewer')$$, :'o'), '42501');
SELECT pg_temp.ok(true, 'maintainers can''t invite or change roles');
SELECT tandem_agent_create('Claude') AS a \gset
SELECT pg_temp.expect_error($$SELECT tandem_agent_create('claude')$$, '23505');
SELECT pg_temp.ok(true, 'agent names are unique per workspace, ignoring case');
SELECT token_id AS at FROM tandem_issue_token(:'w', :'a', 'agent', sha256('wa-agent-token'), '{git:read,git:write,mcp:lease,workspace:admin}', :'m') \gset
SELECT pg_temp.ok((SELECT scopes FROM tandem_authenticate(sha256('wa-agent-token'))) = '{git:read,git:write,mcp:lease}',
  'agent tokens are capped by the agent role');
SELECT pg_temp.ok((SELECT active_tokens FROM tandem_agents() WHERE principal_id = :'a') = 1, 'agents are listed with their live tokens');
SELECT pg_temp.ok((SELECT count(*) FROM tandem_agent_tokens(:'a')) = 1, 'and each token is listed');
SELECT pg_temp.ok(tandem_agent_token_revoke(:'at'), 'an agent token can be revoked');
SELECT pg_temp.ok((SELECT count(*) FROM tandem_authenticate(sha256('wa-agent-token'))) = 0, 'and stops working at once');
SELECT pg_temp.expect_error($$SELECT tandem_workspace_rename('Mine now')$$, '42501');
SELECT pg_temp.ok(true, 'only admins rename the workspace');

-- Back as the owner
SELECT set_config('tandem.principal_id', :'o', false) \gset
SELECT tandem_member_set_role(:'m', 'viewer');
SELECT pg_temp.ok((SELECT role FROM tandem_members() WHERE principal_id = :'m') = 'viewer', 'owners change roles');
SELECT pg_temp.expect_error(format($$SELECT tandem_member_set_role(%L, 'admin')$$, :'o'), 'TD008');
SELECT pg_temp.expect_error(format($$SELECT tandem_member_remove(%L)$$, :'o'), 'TD008');
SELECT pg_temp.ok(true, 'the last owner can''t step down or leave');
SELECT pg_temp.expect_error(format($$SELECT tandem_member_set_role(%L, 'viewer')$$, :'a'), '22023');
SELECT pg_temp.ok(true, 'agents keep the agent role');
SELECT tandem_issue_token(:'w', :'m', 'pat', sha256('wa-member-pat'), '{git:read}', :'m');
SELECT tandem_member_remove(:'m');
SELECT pg_temp.ok((SELECT count(*) FROM tandem_members() WHERE principal_id = :'m') = 0, 'a member can be removed');
SELECT pg_temp.ok((SELECT count(*) FROM tandem_authenticate(sha256('wa-member-pat'))) = 0, 'removing a member revokes their tokens');
SELECT tandem_workspace_rename('Renamed');
SELECT pg_temp.ok((SELECT name FROM workspace) = 'Renamed', 'admins rename the workspace');

-- Onboarding is derived from what exists
SELECT * FROM tandem_onboarding() \gset ob_
SELECT pg_temp.ok(:'ob_has_repo'::boolean AND :'ob_has_agent'::boolean AND :'ob_has_team'::boolean
  AND NOT :'ob_has_push'::boolean AND NOT :'ob_has_cli'::boolean AND NOT :'ob_dismissed'::boolean,
  'onboarding reflects repos, agents and invites; not yet a push or the CLI');
SELECT tandem_onboarding_dismiss();
SELECT pg_temp.ok((SELECT dismissed FROM tandem_onboarding()), 'the tour can be dismissed');

-- Someone outside the workspace sees nothing and can do nothing
SELECT set_config('tandem.principal_id', :'m', false) \gset
SELECT pg_temp.ok((SELECT count(*) FROM tandem_members()) = 0, 'a removed member no longer sees the member list');
SELECT pg_temp.expect_error($$SELECT tandem_repo_create('sneaky')$$, '42501');
SELECT pg_temp.ok((SELECT count(*) FROM tandem_onboarding()) = 0, 'or the onboarding state');
SELECT pg_temp.expect_error($$SELECT tandem_require_role('viewer')$$, '42501');
SELECT pg_temp.ok(true, 'internal helpers are not callable by the app');
RESET ROLE;
\o
\echo 'workspace_admin.sql: all assertions passed'
