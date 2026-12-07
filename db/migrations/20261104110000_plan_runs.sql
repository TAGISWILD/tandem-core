-- migrate:up
-- Accepted plans get picked up by `tandem run` on a developer machine, which
-- starts the local agent (Claude Code, Codex, ...) on it. A plan is claimed
-- once, atomically, so two machines never start the same plan.

ALTER TABLE board_plan
  ADD COLUMN run_status text CHECK (run_status IN ('running', 'finished', 'failed')),
  ADD COLUMN run_by uuid REFERENCES principal(id),
  ADD COLUMN run_runner text CHECK (length(run_runner) <= 120),   -- e.g. "Claude Code on Endurance"
  ADD COLUMN run_note text CHECK (length(run_note) <= 2000),
  ADD COLUMN run_started_at timestamptz,
  ADD COLUMN run_finished_at timestamptz;

-- True for the one caller that gets the plan.
CREATE FUNCTION tandem_plan_claim(p_plan uuid, p_runner text) RETURNS boolean
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
  AS $$
DECLARE pl board_plan; me uuid := tandem_current_principal();
BEGIN
  PERFORM tandem_require_role('maintainer');
  UPDATE board_plan SET run_status = 'running', run_by = me, run_runner = left(p_runner, 120),
                        run_started_at = now(), run_finished_at = NULL, run_note = NULL
  WHERE id = p_plan AND workspace_id = tandem_current_workspace() AND status = 'accepted' AND run_status IS NULL
  RETURNING * INTO pl;
  IF NOT FOUND THEN RETURN false; END IF;
  PERFORM tandem_append_event_as(pl.workspace_id, 'repo:' || pl.repo_id || '/board', NULL, 'board.plan_started', me,
    jsonb_build_object('repo_id', pl.repo_id, 'plan_id', pl.id, 'title', pl.title, 'runner', pl.run_runner));
  RETURN true;
END $$;

-- Only whoever claimed it reports on it; failed or finished plans can be re-run with p_status = NULL (reset).
CREATE FUNCTION tandem_plan_run_update(p_plan uuid, p_status text, p_note text DEFAULT NULL) RETURNS void
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
  AS $$
DECLARE pl board_plan; me uuid := tandem_current_principal(); r ws_role;
BEGIN
  r := tandem_require_role('maintainer');
  SELECT * INTO pl FROM board_plan WHERE id = p_plan AND workspace_id = tandem_current_workspace() FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'plan not found' USING ERRCODE = 'P0002'; END IF;
  IF p_status IS NULL THEN
    IF pl.run_status = 'running' AND pl.run_started_at > now() - interval '6 hours' AND pl.run_by <> me AND tandem_role_rank(r) < tandem_role_rank('admin') THEN
      RAISE EXCEPTION 'someone else is running this plan' USING ERRCODE = '42501';
    END IF;
    UPDATE board_plan SET run_status = NULL, run_by = NULL, run_runner = NULL, run_note = NULL, run_started_at = NULL, run_finished_at = NULL WHERE id = p_plan;
    RETURN;
  END IF;
  IF p_status NOT IN ('finished', 'failed') THEN RAISE EXCEPTION 'status must be finished or failed' USING ERRCODE = '22023'; END IF;
  IF pl.run_by IS DISTINCT FROM me THEN RAISE EXCEPTION 'only the machine that started this plan can report on it' USING ERRCODE = '42501'; END IF;
  UPDATE board_plan SET run_status = p_status, run_note = left(p_note, 2000), run_finished_at = now() WHERE id = p_plan;
  PERFORM tandem_append_event_as(pl.workspace_id, 'repo:' || pl.repo_id || '/board', NULL, 'board.plan_' || p_status, me,
    jsonb_build_object('repo_id', pl.repo_id, 'plan_id', pl.id, 'title', pl.title, 'runner', pl.run_runner, 'note', left(p_note, 200)));
END $$;

REVOKE ALL ON FUNCTION tandem_plan_claim(uuid, text), tandem_plan_run_update(uuid, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION tandem_plan_claim(uuid, text), tandem_plan_run_update(uuid, text, text) TO tandem_app;

-- migrate:down
DROP FUNCTION tandem_plan_run_update(uuid, text, text);
DROP FUNCTION tandem_plan_claim(uuid, text);
ALTER TABLE board_plan DROP COLUMN run_finished_at, DROP COLUMN run_started_at, DROP COLUMN run_note,
  DROP COLUMN run_runner, DROP COLUMN run_by, DROP COLUMN run_status;
