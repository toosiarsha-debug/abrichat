const sqlite3 = require("sqlite3").verbose();
const path = require("path");

const dbPath = path.join(__dirname, "abrichat.sqlite");
const db = new sqlite3.Database(dbPath);

db.serialize(() => {
  db.run(`
    CREATE TABLE IF NOT EXISTS users (
      username TEXT PRIMARY KEY,
      password_hash TEXT NOT NULL,
      created_at TEXT NOT NULL
    )
  `);

  db.run(`
    CREATE TABLE IF NOT EXISTS messages (
      id TEXT PRIMARY KEY,
      sender TEXT NOT NULL,
      receiver TEXT NOT NULL,
      text TEXT NOT NULL,
      time TEXT NOT NULL,
      reply_to TEXT,
      kind TEXT NOT NULL DEFAULT 'text',
      media_url TEXT
    )
  `);

  db.run(`
    CREATE TABLE IF NOT EXISTS groups (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      owner TEXT NOT NULL,
      created_at TEXT NOT NULL
    )
  `);

  db.run(`
    CREATE TABLE IF NOT EXISTS group_members (
      group_id TEXT NOT NULL,
      username TEXT NOT NULL,
      role TEXT NOT NULL,
      joined_at TEXT NOT NULL,
      PRIMARY KEY (group_id, username)
    )
  `);

  db.run(`
    CREATE TABLE IF NOT EXISTS group_messages (
      id TEXT PRIMARY KEY,
      group_id TEXT NOT NULL,
      sender TEXT NOT NULL,
      text TEXT NOT NULL,
      time TEXT NOT NULL,
      reply_to TEXT,
      kind TEXT NOT NULL DEFAULT 'text',
      media_url TEXT
    )
  `);

  db.run(`
    CREATE TABLE IF NOT EXISTS contacts (
      id TEXT PRIMARY KEY,
      requester TEXT NOT NULL,
      addressee TEXT NOT NULL,
      status TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE (requester, addressee)
    )
  `);

  const ensureColumns = (table, columns) => {
    db.all(`PRAGMA table_info(${table})`, (err, rows) => {
      if (err || !rows) return;
      const existing = new Set(rows.map((r) => r.name));
      Object.entries(columns).forEach(([name, def]) => {
        if (existing.has(name)) return;
        db.run(`ALTER TABLE ${table} ADD COLUMN ${name} ${def}`);
      });
    });
  };

  ensureColumns("groups", {
    owner: "TEXT NOT NULL DEFAULT ''",
  });

  ensureColumns("group_members", {
    role: "TEXT NOT NULL DEFAULT 'member'",
    joined_at: "TEXT NOT NULL DEFAULT ''",
  });

  ensureColumns("group_messages", {
    reply_to: "TEXT",
    kind: "TEXT NOT NULL DEFAULT 'text'",
    media_url: "TEXT",
  });

  ensureColumns("messages", {
    reply_to: "TEXT",
    kind: "TEXT NOT NULL DEFAULT 'text'",
    media_url: "TEXT",
  });
});

module.exports = db;
