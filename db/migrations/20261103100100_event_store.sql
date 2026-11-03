-- migrate:up
-- Append-only event store (PLAN.md §5).
--
-- * `event` is range-partitioned by month on occurred_at. PG16 has no identity
--   columns on partitioned tables, so seq comes from a sequence.
-- * Per-stream optimistic concurrency and the hash chain live in event_stream:
--   a UNIQUE (stream, stream_version) can't span monthly partitions.
-- * Writes go only through tandem_append_event*, which hold the stream head
--   row lock, so versions within a stream are gap-free and ordered.
--
-- Reading the outbox without gaps: seq is assigned before commit, so a lower
-- seq can commit after a higher one. A `seq > last_seq` cursor would skip it
-- forever. Cursor on (tx, seq) and read only below the snapshot xmin. Every
-- transaction older than xmin has finished, so that prefix never changes.
-- tandem_events_since() does exactly this. Within one stream, order by
-- stream_version.

CREATE SEQUENCE event_seq AS bigint;

CREATE TABLE event (
  workspace_id uuid NOT NULL,
  seq bigint NOT NULL DEFAULT nextval('event_seq'),
  tx xid8 NOT NULL DEFAULT pg_current_xact_id(),
  stream text NOT NULL,
  stream_version int NOT NULL CHECK (stream_version > 0),
  type text NOT NULL CHECK (type ~ '^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$'),
  actor_id uuid NOT NULL,
  payload jsonb NOT NULL,
  causation_id uuid,
  correlation_id uuid,
  occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  prev_hash bytea,
  hash bytea NOT NULL,
  PRIMARY KEY (seq, occurred_at)
) PARTITION BY RANGE (occurred_at);
ALTER SEQUENCE event_seq OWNED BY event.seq;

CREATE INDEX event_outbox ON event (tx, seq);
CREATE INDEX event_stream_order ON event (workspace_id, stream, stream_version);

CREATE TABLE event_stream (
  workspace_id uuid NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  stream text NOT NULL,
  version int NOT NULL,
  last_hash bytea,
  PRIMARY KEY (workspace_id, stream)
);

CREATE TABLE event_cursor (
  consumer text PRIMARY KEY,
  last_seq bigint NOT NULL DEFAULT 0,
  last_tx xid8 NOT NULL DEFAULT '0'::xid8,
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- ── Partitions ─────────────────────────────────────────────────────────
CREATE FUNCTION tandem_ensure_event_partitions(p_months_ahead int DEFAULT 3)
  RETURNS void
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
  AS $$
DECLARE
  m date := date_trunc('month', now() AT TIME ZONE 'UTC')::date;
  part text;
BEGIN
  FOR i IN 0..p_months_ahead LOOP
    part := format('event_%s', to_char(m, 'YYYY_MM'));
    IF to_regclass(part) IS NULL THEN
      EXECUTE format(
        'CREATE TABLE %I PARTITION OF event FOR VALUES FROM (%L) TO (%L)',
        part, (m::timestamp AT TIME ZONE 'UTC'), ((m + interval '1 month')::timestamp AT TIME ZONE 'UTC'));
    END IF;
    m := (m + interval '1 month')::date;
  END LOOP;
END $$;
SELECT tandem_ensure_event_partitions(3);

-- ── Append-only enforcement ────────────────────────────────────────────
CREATE FUNCTION tandem_forbid_mutation() RETURNS trigger
  LANGUAGE plpgsql
  AS $$ BEGIN RAISE EXCEPTION 'event store is append-only' USING ERRCODE = '42501'; END $$;

CREATE TRIGGER event_no_update_delete BEFORE UPDATE OR DELETE ON event
  FOR EACH ROW EXECUTE FUNCTION tandem_forbid_mutation();
CREATE TRIGGER event_no_truncate BEFORE TRUNCATE ON event
  FOR EACH STATEMENT EXECUTE FUNCTION tandem_forbid_mutation();

-- ── Append ─────────────────────────────────────────────────────────────
-- Internal: explicit workspace. Called by other SECURITY DEFINER functions.
CREATE FUNCTION tandem_append_event_as(
  p_workspace uuid, p_stream text, p_expected_version int, p_type text,
  p_actor uuid, p_payload jsonb, p_causation uuid DEFAULT NULL, p_correlation uuid DEFAULT NULL)
  RETURNS TABLE (seq bigint, stream_version int, hash bytea)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
  AS $$
#variable_conflict use_column
DECLARE
  head event_stream;
  v int;
  h bytea;
  s bigint;
  ts timestamptz := clock_timestamp();
BEGIN
  INSERT INTO event_stream (workspace_id, stream, version)
  VALUES (p_workspace, p_stream, 0)
  ON CONFLICT DO NOTHING;

  SELECT * INTO head FROM event_stream
  WHERE workspace_id = p_workspace AND stream = p_stream
  FOR UPDATE;

  IF p_expected_version IS NOT NULL AND head.version <> p_expected_version THEN
    RAISE EXCEPTION 'stream % is at version %, expected %', p_stream, head.version, p_expected_version
      USING ERRCODE = 'TD001';
  END IF;

  v := head.version + 1;
  s := nextval('event_seq');
  -- Hash covers the previous hash and every immutable field. Epoch micros
  -- rather than timestamptz text, which depends on the session TimeZone.
  h := sha256(coalesce(head.last_hash, '\x'::bytea) || convert_to(concat_ws(E'\x1f',
         p_workspace, p_stream, v, p_type, p_actor, p_payload::text,
         p_causation, p_correlation, (extract(epoch FROM ts) * 1000000)::bigint), 'UTF8'));

  BEGIN
    INSERT INTO event (workspace_id, seq, stream, stream_version, type, actor_id, payload,
                       causation_id, correlation_id, occurred_at, prev_hash, hash)
    VALUES (p_workspace, s, p_stream, v, p_type, p_actor, p_payload,
            p_causation, p_correlation, ts, head.last_hash, h);
  EXCEPTION WHEN check_violation THEN
    -- No partition for this month yet (the scheduled job missed a run).
    PERFORM tandem_ensure_event_partitions(1);
    INSERT INTO event (workspace_id, seq, stream, stream_version, type, actor_id, payload,
                       causation_id, correlation_id, occurred_at, prev_hash, hash)
    VALUES (p_workspace, s, p_stream, v, p_type, p_actor, p_payload,
            p_causation, p_correlation, ts, head.last_hash, h);
  END;

  UPDATE event_stream SET version = v, last_hash = h
  WHERE workspace_id = p_workspace AND stream = p_stream;

  RETURN QUERY SELECT s, v, h;
END $$;
REVOKE ALL ON FUNCTION tandem_append_event_as(uuid, text, int, text, uuid, jsonb, uuid, uuid) FROM PUBLIC;

-- Public: workspace and actor come from the request context, never arguments.
CREATE FUNCTION tandem_append_event(
  p_stream text, p_expected_version int, p_type text, p_payload jsonb,
  p_causation uuid DEFAULT NULL, p_correlation uuid DEFAULT NULL)
  RETURNS TABLE (seq bigint, stream_version int, hash bytea)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
  AS $$
BEGIN
  IF tandem_current_workspace() IS NULL OR tandem_current_principal() IS NULL THEN
    RAISE EXCEPTION 'tandem.workspace_id and tandem.principal_id must be set' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY SELECT * FROM tandem_append_event_as(
    tandem_current_workspace(), p_stream, p_expected_version, p_type,
    tandem_current_principal(), p_payload, p_causation, p_correlation);
END $$;
REVOKE ALL ON FUNCTION tandem_append_event(text, int, text, jsonb, uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION tandem_append_event(text, int, text, jsonb, uuid, uuid) TO tandem_app;

-- Gap-free outbox read (see header).
CREATE FUNCTION tandem_events_since(p_after_tx xid8, p_after_seq bigint, p_limit int DEFAULT 500)
  RETURNS SETOF event
  LANGUAGE sql STABLE
  AS $$
  SELECT * FROM event
  WHERE (tx, seq) > (p_after_tx, p_after_seq)
    AND tx < pg_snapshot_xmin(pg_current_snapshot())
  ORDER BY tx, seq
  LIMIT p_limit
$$;

-- ── Access ─────────────────────────────────────────────────────────────
ALTER TABLE event        ENABLE ROW LEVEL SECURITY;
ALTER TABLE event_stream ENABLE ROW LEVEL SECURITY;
ALTER TABLE event_cursor ENABLE ROW LEVEL SECURITY;

CREATE POLICY event_tenant_read ON event FOR SELECT TO tandem_app
  USING (workspace_id = tandem_current_workspace());
CREATE POLICY event_relay_read ON event FOR SELECT TO tandem_relay
  USING (true);
CREATE POLICY event_stream_tenant_read ON event_stream FOR SELECT TO tandem_app
  USING (workspace_id = tandem_current_workspace());
CREATE POLICY event_cursor_relay ON event_cursor TO tandem_relay
  USING (true) WITH CHECK (true);

GRANT SELECT ON event, event_stream TO tandem_app;
GRANT SELECT ON event TO tandem_relay;
GRANT SELECT, INSERT, UPDATE ON event_cursor TO tandem_relay;
GRANT EXECUTE ON FUNCTION tandem_events_since(xid8, bigint, int) TO tandem_relay;
REVOKE ALL ON FUNCTION tandem_ensure_event_partitions(int) FROM PUBLIC;

-- migrate:down
DROP FUNCTION tandem_events_since(xid8, bigint, int);
DROP FUNCTION tandem_append_event(text, int, text, jsonb, uuid, uuid);
DROP FUNCTION tandem_append_event_as(uuid, text, int, text, uuid, jsonb, uuid, uuid);
DROP TABLE event_cursor, event_stream;
-- Dropping the partitioned parent drops its partitions. The append-only
-- trigger blocks TRUNCATE but not DROP TABLE.
DROP TABLE event;
DROP FUNCTION tandem_forbid_mutation();
DROP FUNCTION tandem_ensure_event_partitions(int);
