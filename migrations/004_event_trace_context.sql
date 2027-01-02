-- W3C traceparent of the ingest span, so delivery spans (which run later, in
-- another process) can join the same trace.
ALTER TABLE events ADD COLUMN trace_context text;
