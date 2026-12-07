-- migrate:up

ALTER TABLE parallax.workspace_state ADD COLUMN feed_reservation_xid xid8;

CREATE FUNCTION parallax.reserve_feed_position() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
  AS $$
  BEGIN
    IF TG_OP = 'INSERT' THEN
      IF NEW.feed_head <> 0 OR NEW.feed_reservation_xid IS NOT NULL THEN
        RAISE EXCEPTION 'a new workspace feed must start at zero' USING ERRCODE = '23514';
      END IF;
    ELSIF NEW.feed_head IS DISTINCT FROM OLD.feed_head THEN
      IF NEW.feed_head <> OLD.feed_head + 1 THEN
        RAISE EXCEPTION 'feed head must advance by one' USING ERRCODE = '23514';
      END IF;
      NEW.feed_reservation_xid := pg_current_xact_id();
    END IF;
    RETURN NEW;
  END
  $$;

CREATE TRIGGER workspace_reserve_feed_position
  BEFORE INSERT OR UPDATE OF feed_head ON parallax.workspace_state
  FOR EACH ROW EXECUTE FUNCTION parallax.reserve_feed_position();

CREATE FUNCTION parallax.check_feed_insert() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
  AS $$
  DECLARE
    reserved_head bigint;
    reservation_xid xid8;
  BEGIN
    SELECT state.feed_head, state.feed_reservation_xid INTO reserved_head, reservation_xid
    FROM parallax.workspace_state AS state
    WHERE state.workspace_id = NEW.workspace_id
    FOR UPDATE;

    IF reserved_head IS DISTINCT FROM NEW.seq OR reservation_xid IS DISTINCT FROM pg_current_xact_id() THEN
      RAISE EXCEPTION 'feed position must be reserved by the inserting transaction' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END
  $$;

CREATE TRIGGER feed_require_reservation
  BEFORE INSERT ON parallax.feed
  FOR EACH ROW EXECUTE FUNCTION parallax.check_feed_insert();

CREATE FUNCTION parallax.check_committed_feed_position() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
  BEGIN
    IF NOT EXISTS (
      SELECT 1 FROM parallax.feed AS entry WHERE entry.workspace_id = NEW.workspace_id AND entry.seq = NEW.feed_head
    ) THEN
      RAISE EXCEPTION 'feed position cannot commit without its entry' USING ERRCODE = '23514';
    END IF;
    RETURN NULL;
  END
  $$;

CREATE CONSTRAINT TRIGGER workspace_feed_position_has_entry
  AFTER UPDATE ON parallax.workspace_state
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW WHEN (OLD.feed_head IS DISTINCT FROM NEW.feed_head)
  EXECUTE FUNCTION parallax.check_committed_feed_position();

-- Internal only. The caller must authenticate the workspace, check cursor
-- epoch and retention, and authorize projections before returning any entries.
-- Use the same repeatable-read transaction when resolving related projections.
CREATE FUNCTION parallax.feed_window(p_workspace uuid, p_after bigint, p_limit int)
  RETURNS TABLE (head bigint, scanned_through bigint, entries jsonb)
  LANGUAGE sql STABLE STRICT SET search_path = pg_catalog, pg_temp
  AS $$
    SELECT state.feed_head, coalesce(page.last_seq, p_after), coalesce(page.entries, '[]'::jsonb)
    FROM parallax.workspace_state AS state
    CROSS JOIN LATERAL (
      SELECT max(entry.seq) AS last_seq,
             jsonb_agg(jsonb_build_object(
               'seq', entry.seq::text, 'kind', entry.kind,
               'publication_id', entry.publication_id, 'revision_id', entry.revision_id
             ) ORDER BY entry.seq) AS entries
      FROM (
        SELECT feed.seq, feed.kind, feed.publication_id, feed.revision_id
        FROM parallax.feed
        WHERE feed.workspace_id = state.workspace_id AND feed.seq > p_after AND feed.seq <= state.feed_head
        ORDER BY feed.seq
        LIMIT greatest(0, least(p_limit, 1000))
      ) AS entry
    ) AS page
    WHERE state.workspace_id = p_workspace AND p_after BETWEEN 0 AND state.feed_head AND p_limit BETWEEN 1 AND 1000
  $$;

REVOKE ALL ON FUNCTION parallax.reserve_feed_position() FROM PUBLIC;
REVOKE ALL ON FUNCTION parallax.check_feed_insert() FROM PUBLIC;
REVOKE ALL ON FUNCTION parallax.check_committed_feed_position() FROM PUBLIC;
REVOKE ALL ON FUNCTION parallax.feed_window(uuid, bigint, int) FROM PUBLIC;

-- migrate:down
DROP FUNCTION parallax.feed_window(uuid, bigint, int);
DROP TRIGGER workspace_feed_position_has_entry ON parallax.workspace_state;
DROP TRIGGER feed_require_reservation ON parallax.feed;
DROP TRIGGER workspace_reserve_feed_position ON parallax.workspace_state;
DROP FUNCTION parallax.check_committed_feed_position();
DROP FUNCTION parallax.check_feed_insert();
DROP FUNCTION parallax.reserve_feed_position();
ALTER TABLE parallax.workspace_state DROP COLUMN feed_reservation_xid;
