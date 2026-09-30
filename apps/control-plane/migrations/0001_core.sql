-- CASES migration 0001: core schema (spec §SQLite design).
-- Applied by the migration runner under WAL mode, foreign keys on,
-- busy timeout 5000 ms. Checksums are verified on every startup.

CREATE TABLE schema_migrations (
    version             INTEGER PRIMARY KEY,
    name                TEXT NOT NULL,
    checksum            TEXT NOT NULL,
    applied_at          TEXT NOT NULL
);

CREATE TABLE runs (
    id                  TEXT PRIMARY KEY,
    status              TEXT NOT NULL,
    prompt_preview      TEXT NOT NULL,
    model_id            TEXT NOT NULL,
    policy_version      TEXT NOT NULL,
    created_at          TEXT NOT NULL,
    started_at          TEXT,
    ended_at            TEXT,
    terminal_reason     TEXT,
    last_sequence       INTEGER NOT NULL DEFAULT 0,
    input_tokens        INTEGER,
    output_tokens       INTEGER,
    time_to_first_token_ms REAL,
    generation_tokens_per_second REAL
);

CREATE TABLE events (
    run_id              TEXT NOT NULL,
    sequence            INTEGER NOT NULL,
    event_id            TEXT NOT NULL UNIQUE,
    event_type          TEXT NOT NULL,
    source              TEXT NOT NULL,
    subject             TEXT NOT NULL,
    event_time          TEXT NOT NULL,
    correlation_id      TEXT NOT NULL,
    causation_id        TEXT,
    traceparent         TEXT,
    policy_version      TEXT NOT NULL,
    data_json           TEXT NOT NULL,
    previous_hash       TEXT,
    event_hash          TEXT NOT NULL,
    created_at          TEXT NOT NULL,
    PRIMARY KEY (run_id, sequence),
    FOREIGN KEY (run_id) REFERENCES runs(id)
);

CREATE TABLE message_projections (
    id                  TEXT PRIMARY KEY,
    run_id              TEXT NOT NULL,
    role                TEXT NOT NULL,
    content             TEXT NOT NULL,
    started_at          TEXT NOT NULL,
    completed_at        TEXT,
    finish_reason       TEXT,
    FOREIGN KEY (run_id) REFERENCES runs(id)
);

CREATE TABLE audit_findings (
    id                  TEXT PRIMARY KEY,
    run_id              TEXT NOT NULL,
    severity            TEXT NOT NULL,
    code                TEXT NOT NULL,
    summary             TEXT NOT NULL,
    evidence_json       TEXT NOT NULL,
    created_at          TEXT NOT NULL,
    FOREIGN KEY (run_id) REFERENCES runs(id)
);

CREATE INDEX events_by_type_time
    ON events(event_type, event_time);

CREATE INDEX runs_by_created_at
    ON runs(created_at DESC);

CREATE INDEX findings_by_run
    ON audit_findings(run_id, created_at);
