"""Schema changes for databases created before a column existed.

``create_all`` builds new databases from the models but never alters existing
tables. Each entry here adds one column, once, and is recorded in
``schema_migrations`` so it is applied exactly one time per database.
"""

from __future__ import annotations

from sqlalchemy import inspect, text
from sqlalchemy.engine import Connection

# (version, table, column, SQL type). Append only; never edit an applied entry.
MIGRATIONS: list[tuple[int, str, str, str]] = [
    (1, "cameras", "crowd_thresholds", "JSON"),
    (2, "alerts", "cleared_at", "TIMESTAMP WITH TIME ZONE"),
    (3, "frame_analytics", "source_kind", "VARCHAR(16)"),
    (4, "frame_analytics", "observation_key", "VARCHAR(96)"),
    (5, "frame_analytics", "generation", "VARCHAR(32)"),
    (6, "alerts", "opened_observation", "VARCHAR(96)"),
    (7, "alerts", "closed_observation", "VARCHAR(96)"),
]
# Rows saved before version 4 have no key; NULLs never collide in a unique index.
INDEXES = [
    "CREATE UNIQUE INDEX IF NOT EXISTS uq_frame_analytics_observation"
    " ON frame_analytics (observation_key)",
]


def migrate(conn: Connection) -> list[int]:
    """Apply pending migrations on a synchronous connection. Returns the versions applied."""
    conn.execute(text("CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY)"))
    done = {row[0] for row in conn.execute(text("SELECT version FROM schema_migrations"))}
    applied = []
    for version, table, column, sql_type in MIGRATIONS:
        if version in done:
            continue
        columns = {c["name"] for c in inspect(conn).get_columns(table)}
        if column not in columns:
            conn.execute(text(f"ALTER TABLE {table} ADD COLUMN {column} {sql_type}"))
        conn.execute(text("INSERT INTO schema_migrations (version) VALUES (:v)"), {"v": version})
        applied.append(version)
    for sql in INDEXES:
        conn.execute(text(sql))
    return applied
