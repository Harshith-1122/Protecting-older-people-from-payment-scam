"""MySQL connection and schema initialization helper for SurakshaPay."""

import os
from pathlib import Path
import pymysql
from pymysql.cursors import DictCursor

BASE_DIR = Path(__file__).resolve().parent


def load_env_file():
    """Load key=value pairs from .env into os.environ without overwriting existing vars."""
    env_path = BASE_DIR / ".env"
    if not env_path.exists():
        return
    for raw_line in env_path.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, val = line.split("=", 1)
        os.environ.setdefault(key.strip(), val.strip())


load_env_file()


def get_db_config():
    return {
        "host": os.environ.get("MYSQL_HOST", "127.0.0.1"),
        "port": int(os.environ.get("MYSQL_PORT", "3306")),
        "user": os.environ.get("MYSQL_USER", "root"),
        "password": os.environ.get("MYSQL_PASSWORD", ""),
        "database": os.environ.get("MYSQL_DATABASE", "surakshpay"),
        "charset": "utf8mb4",
        "cursorclass": DictCursor,
        "autocommit": False,
    }


def get_connection(with_database=True):
    cfg = get_db_config()
    if not with_database:
        cfg.pop("database", None)
    return pymysql.connect(**cfg)


def init_db():
    """Ensure database and all tables from schema.sql exist."""
    schema_path = BASE_DIR / "schema.sql"
    statements = [
        stmt.strip()
        for stmt in schema_path.read_text(encoding="utf-8").split(";")
        if stmt.strip()
    ]
    conn = get_connection(with_database=False)
    try:
        with conn.cursor() as cur:
            for stmt in statements:
                cur.execute(stmt)
        conn.commit()
    finally:
        conn.close()
