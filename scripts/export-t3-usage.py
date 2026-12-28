#!/usr/bin/env python3
"""Export the per-request token usage of Faultline's T3 threads.

Reads a station's T3 database read-only and prints one JSON line per
context-window.updated activity for the Hub's backfill-t3-usage command.
Usage: export-t3-usage.py [path to state.sqlite] > usage.ndjson
"""
import json
import os
import sqlite3
import sys

path = sys.argv[1] if len(sys.argv) > 1 else os.path.expanduser("~/.t3/userdata/state.sqlite")
database = sqlite3.connect(f"file:{path}?mode=ro", uri=True)
rows = database.execute("""
  SELECT stream_id, sequence, payload_json FROM orchestration_events
  WHERE aggregate_kind = 'thread' AND stream_id LIKE 'faultline\\_%' ESCAPE '\\'
    AND event_type = 'thread.activity-appended'
    AND json_extract(payload_json, '$.activity.kind') = 'context-window.updated'
  ORDER BY sequence
""")
for thread_id, sequence, payload_json in rows:
    activity = json.loads(payload_json)["activity"]
    record = {"threadId": thread_id, "sequence": sequence, "payload": activity.get("payload") or {}}
    if activity.get("turnId"):
        record["turnId"] = activity["turnId"]
    if activity.get("createdAt"):
        record["createdAt"] = activity["createdAt"]
    print(json.dumps(record, separators=(",", ":")))
