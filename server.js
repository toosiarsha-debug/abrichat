const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const session = require("express-session");
const SQLiteStore = require("connect-sqlite3")(session);
const bcrypt = require("bcrypt");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const multer = require("multer");

const db = require("./db");

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(express.static("public"));

const MAX_UPLOAD_BYTES = 2 * 1024 * 1024; // 2MB raw upload
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_UPLOAD_BYTES } });
const uploadDir = path.join(__dirname, "public", "uploads");
fs.mkdirSync(uploadDir, { recursive: true });

function newId() {
  return crypto.randomUUID
    ? crypto.randomUUID()
    : crypto.randomBytes(16).toString("hex");
}

function isValidUsername(u) {
  return /^[a-zA-Z0-9_]{3,20}$/.test(u);
}

function isValidGroupName(name) {
  return typeof name === "string" && name.trim().length >= 3 && name.trim().length <= 40;
}

function normalizePair(a, b) {
  return a < b ? [a, b] : [b, a];
}

// ------------------ SESSION ------------------
const sessionMiddleware = session({
  store: new SQLiteStore({ db: "sessions.db", dir: "./" }),
  secret: "abrichat_secret_key_change_this",
  resave: false,
  saveUninitialized: false,
  cookie: {
    httpOnly: true,
    secure: false,
    maxAge: 1000 * 60 * 60 * 24 * 7, // 7 days
  },
});

app.use(sessionMiddleware);

// ------------------ AUTH ROUTES ------------------

app.post("/api/register", (req, res) => {
  const username = String(req.body.username || "").trim();
  const password = String(req.body.password || "");

  if (!isValidUsername(username)) {
    return res.json({ ok: false, error: "Invalid username (3-20 letters/numbers/_)." });
  }
  if (password.length < 4) {
    return res.json({ ok: false, error: "Password must be at least 4 characters." });
  }

  db.get("SELECT username FROM users WHERE username = ?", [username], async (err, row) => {
    if (row) return res.json({ ok: false, error: "Username already exists." });

    const hash = await bcrypt.hash(password, 10);

    db.run(
      "INSERT INTO users (username, password_hash, created_at) VALUES (?, ?, ?)",
      [username, hash, new Date().toISOString()],
      (err2) => {
        if (err2) return res.json({ ok: false, error: "Database error." });
        return res.json({ ok: true });
      }
    );
  });
});

app.post("/api/login", (req, res) => {
  const username = String(req.body.username || "").trim();
  const password = String(req.body.password || "");

  db.get("SELECT * FROM users WHERE username = ?", [username], async (err, user) => {
    if (!user) return res.json({ ok: false, error: "User not found." });

    const ok = await bcrypt.compare(password, user.password_hash);
    if (!ok) return res.json({ ok: false, error: "Wrong password." });

    req.session.user = { username };
    return res.json({ ok: true, username });
  });
});

app.get("/api/me", (req, res) => {
  if (!req.session.user) return res.json({ ok: false });
  res.json({ ok: true, username: req.session.user.username });
});

app.post("/api/logout", (req, res) => {
  req.session.destroy(() => {
    res.json({ ok: true });
  });
});

// ------------------ UPLOADS ------------------
app.post("/api/upload", upload.single("file"), (req, res) => {
  if (!req.session.user) return res.status(401).json({ ok: false, error: "Unauthorized." });
  if (!req.file) return res.json({ ok: false, error: "No file uploaded." });
  if (!req.file.mimetype.startsWith("image/")) {
    return res.json({ ok: false, error: "Only images are allowed." });
  }

  const ext = req.file.mimetype === "image/png" ? "png" : "jpg";
  const filename = `${Date.now()}-${crypto.randomBytes(6).toString("hex")}.${ext}`;
  const filepath = path.join(uploadDir, filename);

  fs.writeFile(filepath, req.file.buffer, (err) => {
    if (err) return res.json({ ok: false, error: "Upload failed." });
    return res.json({ ok: true, url: `/uploads/${filename}` });
  });
});

// ------------------ ONLINE USERS ------------------
const onlineUsers = new Map(); // username -> socket.id

// ------------------ SOCKET.IO SESSION SHARE ------------------
io.use((socket, next) => {
  sessionMiddleware(socket.request, {}, next);
});

// ------------------ SOCKET.IO ------------------
io.on("connection", (socket) => {
  const username = socket.request.session?.user?.username;

  if (!username) {
    socket.disconnect(true);
    return;
  }

  socket.data.username = username;
  onlineUsers.set(username, socket.id);

  // Join all groups this user belongs to
  db.all(
    "SELECT group_id FROM group_members WHERE username = ?",
    [username],
    (err, rows) => {
      if (!err && rows) {
        for (const r of rows) socket.join("g:" + r.group_id);
      }
    }
  );

  // Check user online
  socket.on("user:check", (rawUsername, ack) => {
    const u = String(rawUsername || "").trim();
    if (!isValidUsername(u)) return ack?.({ ok: false, error: "Invalid username." });
    if (u === username) return ack?.({ ok: true, online: true, self: true });
    return ack?.({ ok: true, online: onlineUsers.has(u) });
  });

  // ------------------ FRIEND REQUEST ------------------
  socket.on("friend:request", ({ to }, ack) => {
    const target = String(to || "").trim();
    if (!isValidUsername(target)) return ack?.({ ok: false, error: "Invalid username." });
    if (target === username) return ack?.({ ok: false, error: "Cannot add yourself." });

    db.get("SELECT username FROM users WHERE username = ?", [target], (err, row) => {
      if (err || !row) return ack?.({ ok: false, error: "User not found." });

      const [a, b] = normalizePair(username, target);

      db.get(
        "SELECT * FROM contacts WHERE (requester = ? AND addressee = ?) OR (requester = ? AND addressee = ?)",
        [username, target, target, username],
        (err2, existing) => {
          if (err2) return ack?.({ ok: false, error: "DB error." });
          if (existing && existing.status === "accepted") {
            return ack?.({ ok: true, status: "accepted" });
          }
          if (existing && existing.status === "pending") {
            return ack?.({ ok: true, status: "pending" });
          }

          const now = new Date().toISOString();
          const id = newId();
          db.run(
            "INSERT INTO contacts (id, requester, addressee, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
            [id, username, target, "pending", now, now],
            (err3) => {
              if (err3) return ack?.({ ok: false, error: "DB error." });

              const toSocketId = onlineUsers.get(target);
              if (toSocketId) {
                io.to(toSocketId).emit("friend:request", { from: username });
              }
              ack?.({ ok: true, status: "pending" });
            }
          );
        }
      );
    });
  });

  // ------------------ FRIEND REQUESTS LIST ------------------
  socket.on("friend:requests", (payload, ack) => {
    if (typeof payload === "function") {
      ack = payload;
    }
    db.all(
      "SELECT requester, created_at FROM contacts WHERE addressee = ? AND status = 'pending' ORDER BY created_at DESC",
      [username],
      (err, rows) => {
        if (err) return ack?.({ ok: false, error: "DB error." });
        ack?.({ ok: true, requests: rows.map((r) => ({ from: r.requester, createdAt: r.created_at })) });
      }
    );
  });

  // ------------------ FRIEND ACCEPT ------------------
  socket.on("friend:accept", ({ from }, ack) => {
    const requester = String(from || "").trim();
    if (!isValidUsername(requester)) return ack?.({ ok: false, error: "Invalid username." });

    const now = new Date().toISOString();
    db.run(
      "UPDATE contacts SET status = 'accepted', updated_at = ? WHERE requester = ? AND addressee = ? AND status = 'pending'",
      [now, requester, username],
      function (err) {
        if (err) return ack?.({ ok: false, error: "DB error." });
        if (this.changes === 0) return ack?.({ ok: false, error: "No pending request." });

        const toSocketId = onlineUsers.get(requester);
        if (toSocketId) io.to(toSocketId).emit("friend:accepted", { by: username });
        ack?.({ ok: true });
      }
    );
  });

  // ------------------ FRIEND LIST ------------------
  socket.on("friend:list", (payload, ack) => {
    if (typeof payload === "function") {
      ack = payload;
    }
    db.all(
      `
      SELECT
        CASE
          WHEN requester = ? THEN addressee
          ELSE requester
        END AS friend
      FROM contacts
      WHERE (requester = ? OR addressee = ?) AND status = 'accepted'
      ORDER BY updated_at DESC
      `,
      [username, username, username],
      (err, rows) => {
        if (err) return ack?.({ ok: false, error: "DB error." });
        ack?.({ ok: true, friends: rows.map((r) => r.friend) });
      }
    );
  });

  // ------------------ DM SEND ------------------
  socket.on("dm:send", ({ to, text, replyTo, kind, mediaUrl }, ack) => {
    const me = username;
    const target = String(to || "").trim();
    const messageText = String(text || "").trim();

    if (!isValidUsername(target)) return ack?.({ ok: false, error: "Invalid recipient." });
    const msgKind = kind === "image" ? "image" : "text";
    const media = msgKind === "image" ? String(mediaUrl || "").trim() : null;
    if (msgKind === "text" && !messageText) return ack?.({ ok: false, error: "Message empty." });
    if (msgKind === "image" && !media) return ack?.({ ok: false, error: "Image missing." });
    const isSystem = target === "abri";

    const proceedSend = () => {
      const id = newId();
      const time = new Date().toISOString();

      db.run(
        "INSERT INTO messages (id, sender, receiver, text, time, reply_to, kind, media_url) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        [id, me, target, messageText, time, replyTo || null, msgKind, media],
        (err2) => {
          if (err2) return ack?.({ ok: false, error: "DB error." });

          const payload = {
            id,
            from: me,
            to: target,
            text: messageText,
            time,
            replyTo: replyTo || null,
            kind: msgKind,
            mediaUrl: media,
          };

          ack?.({ ok: true, id, time });

          const toSocketId = onlineUsers.get(target);
          if (toSocketId) io.to(toSocketId).emit("dm:receive", payload);

          socket.emit("dm:receive", payload);
        }
      );
    };

    if (isSystem) return proceedSend();

    db.get(
      "SELECT 1 FROM contacts WHERE ((requester = ? AND addressee = ?) OR (requester = ? AND addressee = ?)) AND status = 'accepted'",
      [me, target, target, me],
      (err, row) => {
        if (err) return ack?.({ ok: false, error: "DB error." });
        if (!row) return ack?.({ ok: false, error: "You are not friends yet." });
        proceedSend();
      }
    );
  });

  // ------------------ DM HISTORY ------------------
  socket.on("dm:history", ({ withUser }, ack) => {
    const other = String(withUser || "").trim();
    if (!isValidUsername(other)) return ack?.({ ok: false, error: "Invalid user." });

    db.all(
      `
      SELECT id, sender, receiver, text, time, reply_to, kind, media_url
      FROM messages
      WHERE (sender = ? AND receiver = ?) OR (sender = ? AND receiver = ?)
      ORDER BY time ASC
      LIMIT 200
      `,
      [username, other, other, username],
      (err, rows) => {
        if (err) return ack?.({ ok: false, error: "DB error." });

        const msgs = rows.map((r) => ({
          id: r.id,
          from: r.sender,
          to: r.receiver,
          text: r.text,
          time: r.time,
          replyTo: r.reply_to,
          kind: r.kind,
          mediaUrl: r.media_url,
        }));

        ack?.({ ok: true, messages: msgs });
      }
    );
  });

  // ------------------ DM LIST ------------------
  socket.on("dm:list", (payload, ack) => {
    if (typeof payload === "function") {
      ack = payload;
    }
    db.all(
      `
      SELECT
        CASE
          WHEN sender = ? THEN receiver
          ELSE sender
        END AS peer,
        MAX(time) AS last_time
      FROM messages
      WHERE sender = ? OR receiver = ?
      GROUP BY peer
      ORDER BY last_time DESC
      LIMIT 200
      `,
      [username, username, username],
      (err, rows) => {
        if (err) return ack?.({ ok: false, error: "DB error." });
        ack?.({
          ok: true,
          users: rows.map((r) => ({ username: r.peer, lastTime: r.last_time })),
        });
      }
    );
  });

  // ------------------ GROUP CREATE ------------------
  socket.on("group:create", ({ name, members }, ack) => {
    const me = username;
    const groupName = String(name || "").trim();

    if (!isValidGroupName(groupName)) return ack?.({ ok: false, error: "Invalid group name." });

    const groupId = newId();
    const createdAt = new Date().toISOString();

    const memberList = Array.isArray(members)
      ? [...new Set(members.map((m) => String(m || "").trim()))]
      : [];

    db.run("BEGIN", (txErr) => {
      if (txErr) return ack?.({ ok: false, error: "DB error." });

      db.run(
        "INSERT INTO groups (id, name, owner, created_at) VALUES (?, ?, ?, ?)",
        [groupId, groupName, me, createdAt],
        (err) => {
          if (err) {
            db.run("ROLLBACK");
            return ack?.({ ok: false, error: err.message || "DB error." });
          }

          // add owner
          db.run(
            "INSERT INTO group_members (group_id, username, role, joined_at) VALUES (?, ?, ?, ?)",
            [groupId, me, "owner", createdAt],
            (err2) => {
              if (err2) {
                db.run("ROLLBACK");
                return ack?.({ ok: false, error: err2.message || "DB error." });
              }

              // add members
              for (const u of memberList) {
                if (isValidUsername(u) && u !== me) {
                  db.run(
                    "INSERT OR IGNORE INTO group_members (group_id, username, role, joined_at) VALUES (?, ?, ?, ?)",
                    [groupId, u, "member", createdAt]
                  );
                }
              }

              db.run("COMMIT");

              socket.join("g:" + groupId);

              for (const u of memberList) {
                if (!isValidUsername(u) || u === me) continue;
                const sid = onlineUsers.get(u);
                if (sid) {
                  io.sockets.sockets.get(sid)?.join("g:" + groupId);
                  io.to(sid).emit("group:created", { groupId, name: groupName });
                }
              }

              ack?.({ ok: true, groupId, name: groupName });
            }
          );
        }
      );
    });
  });

  // ------------------ GROUP ADD MEMBER ------------------
  socket.on("group:addMember", (payload, ack) => {
    if (typeof payload === "function") {
      ack = payload;
      payload = {};
    }

    const gid = String(payload?.groupId || "").trim();
    const target = String(payload?.username || "").trim();
    const members = Array.isArray(payload?.members) ? payload.members : (target ? [target] : []);

    if (!gid) return ack?.({ ok: false, error: "groupId required." });
    if (!members.length) return ack?.({ ok: false, error: "No members provided." });

    const isFriend = (a, b, cb) => {
      db.get(
        `
        SELECT 1 FROM contacts
        WHERE status = 'accepted'
          AND ((requester = ? AND addressee = ?) OR (requester = ? AND addressee = ?))
        `,
        [a, b, b, a],
        (err, row) => cb(!err && !!row)
      );
    };

    db.get("SELECT * FROM groups WHERE id = ?", [gid], (err, group) => {
      if (err || !group) return ack?.({ ok: false, error: "Group not found." });
      if (group.owner !== username) return ack?.({ ok: false, error: "Only the owner can add members." });

      let added = 0;
      let pending = members.length;

      const done = () => {
        pending -= 1;
        if (pending <= 0) ack?.({ ok: true, added });
      };

      members.forEach((raw) => {
        const u = String(raw || "").trim();
        if (!isValidUsername(u) || u === username) return done();

        isFriend(username, u, (ok) => {
          if (!ok) return done();

          db.run(
            "INSERT OR IGNORE INTO group_members (group_id, username, role, joined_at) VALUES (?, ?, ?, ?)",
            [gid, u, "member", new Date().toISOString()],
            (err2) => {
              if (!err2) {
                added += 1;
                const sid = onlineUsers.get(u);
                if (sid) {
                  io.sockets.sockets.get(sid)?.join("g:" + gid);
                  io.to(sid).emit("group:created", { groupId: gid, name: group.name });
                }
              }
              done();
            }
          );
        });
      });
    });
  });

  // ------------------ GROUP LIST ------------------
  socket.on("group:list", (payload, ack) => {
    if (typeof payload === "function") {
      ack = payload;
    }
    db.all(
      `
      SELECT g.id, g.name
      FROM groups g
      JOIN group_members gm ON gm.group_id = g.id
      WHERE gm.username = ?
      `,
      [username],
      (err, rows) => {
        if (err) return ack?.({ ok: false, error: "DB error." });
        ack?.({ ok: true, groups: rows });
      }
    );
  });

  // ------------------ GROUP MEMBERS ------------------
  socket.on("group:members", (payload, ack) => {
    if (typeof payload === "function") {
      ack = payload;
      payload = {};
    }

    const gid = String(payload?.groupId || "").trim();
    if (!gid) return ack?.({ ok: false, error: "groupId required." });

    db.get(
      "SELECT * FROM group_members WHERE group_id = ? AND username = ?",
      [gid, username],
      (err, row) => {
        if (err || !row) return ack?.({ ok: false, error: "Not a member." });

        db.all(
          `
          SELECT username, role
          FROM group_members
          WHERE group_id = ?
          ORDER BY CASE role WHEN 'owner' THEN 0 ELSE 1 END, username
          `,
          [gid],
          (err2, rows) => {
            if (err2) return ack?.({ ok: false, error: "DB error." });
            ack?.({ ok: true, members: rows });
          }
        );
      }
    );
  });

  // ------------------ GROUP HISTORY ------------------
  socket.on("group:history", ({ groupId }, ack) => {
    const gid = String(groupId || "").trim();
    if (!gid) return ack?.({ ok: false, error: "groupId required." });

    db.get(
      "SELECT * FROM group_members WHERE group_id = ? AND username = ?",
      [gid, username],
      (err, row) => {
        if (!row) return ack?.({ ok: false, error: "Not a member." });

        db.all(
          `
          SELECT id, group_id, sender, text, time, reply_to, kind, media_url
          FROM group_messages
          WHERE group_id = ?
          ORDER BY time ASC
          LIMIT 200
          `,
          [gid],
          (err2, rows2) => {
            if (err2) return ack?.({ ok: false, error: "DB error." });

            const msgs = rows2.map((r) => ({
              id: r.id,
              groupId: r.group_id,
              from: r.sender,
              text: r.text,
              time: r.time,
              replyTo: r.reply_to,
              kind: r.kind,
              mediaUrl: r.media_url,
            }));

            ack?.({ ok: true, messages: msgs });
          }
        );
      }
    );
  });

  // ------------------ GROUP SEND ------------------
  socket.on("group:send", ({ groupId, text, replyTo, kind, mediaUrl }, ack) => {
    const gid = String(groupId || "").trim();
    const messageText = String(text || "").trim();
    if (!gid) return ack?.({ ok: false, error: "groupId required." });
    const msgKind = kind === "image" ? "image" : "text";
    const media = msgKind === "image" ? String(mediaUrl || "").trim() : null;
    if (msgKind === "text" && !messageText) return ack?.({ ok: false, error: "Message empty." });
    if (msgKind === "image" && !media) return ack?.({ ok: false, error: "Image missing." });

    db.get(
      "SELECT * FROM group_members WHERE group_id = ? AND username = ?",
      [gid, username],
      (err, row) => {
        if (!row) return ack?.({ ok: false, error: "Not a member." });

        const id = newId();
        const time = new Date().toISOString();

        db.run(
          "INSERT INTO group_messages (id, group_id, sender, text, time, reply_to, kind, media_url) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
          [id, gid, username, messageText, time, replyTo || null, msgKind, media],
          (err2) => {
            if (err2) return ack?.({ ok: false, error: "DB error." });

            const payload = {
              id,
              groupId: gid,
              from: username,
              text: messageText,
              time,
              replyTo: replyTo || null,
              kind: msgKind,
              mediaUrl: media,
            };

            io.to("g:" + gid).emit("group:receive", payload);
            ack?.({ ok: true, id, time });
          }
        );
      }
    );
  });

  // ------------------ DISCONNECT ------------------
  socket.on("disconnect", () => {
    if (onlineUsers.get(username) === socket.id) {
      onlineUsers.delete(username);
    }
  });
});

// ------------------ START SERVER ------------------
server.listen(3000, () => {
  console.log("Server running on http://localhost:3000");
});
