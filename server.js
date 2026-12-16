
const express = require("express");
const path = require("path");
const bcrypt = require("bcryptjs");
const session = require("express-session");
const pgSession = require("connect-pg-simple")(session);
const { Pool } = require("pg");
const helmet = require("helmet");

const app = express();
const PORT = process.env.PORT || 3000;

if (!process.env.DATABASE_URL || !process.env.SESSION_SECRET) {
  throw new Error("DATABASE_URL and SESSION_SECRET must be configured.");
}

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_SSL === "true"
    ? { rejectUnauthorized: false }
    : undefined
});

app.set("trust proxy", 1);
app.use(helmet({
  contentSecurityPolicy: false
}));
app.use(express.json());
app.use(express.urlencoded({ extended: false }));

app.use(session({
  store: new pgSession({
    pool,
    tableName: "user_sessions",
    createTableIfMissing: true
  }),
  secret: process.env.SESSION_SECRET,
  resave: false,
  saveUninitialized: false,
  cookie: {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    maxAge: 7 * 24 * 60 * 60 * 1000
  }
}));

async function setupDatabase() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id SERIAL PRIMARY KEY,
      name TEXT NOT NULL,
      email TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'student',
      status TEXT NOT NULL DEFAULT 'pending',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  await pool.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS users_email_lower_unique
    ON users (LOWER(email))
  `);

  const adminEmail = process.env.ADMIN_EMAIL;
  const adminPassword = process.env.ADMIN_PASSWORD;

  if (adminEmail && adminPassword) {
    if (adminPassword.length < 12) {
      throw new Error("ADMIN_PASSWORD must be at least 12 characters.");
    }

    const existing = await pool.query(
      "SELECT id FROM users WHERE LOWER(email) = LOWER($1)",
      [adminEmail]
    );

    if (existing.rowCount === 0) {
      const hash = await bcrypt.hash(adminPassword, 12);
      await pool.query(
        `INSERT INTO users (name, email, password_hash, role, status)
         VALUES ($1, $2, $3, 'admin', 'approved')`,
        ["CMA Administrator", adminEmail.trim(), hash]
      );
      console.log("Administrator account created.");
    }
  } else {
    console.log("Admin account not seeded: configure ADMIN_EMAIL and ADMIN_PASSWORD.");
  }
}

function requireLogin(req, res, next) {
  if (!req.session.user) {
    return res.status(401).json({ message: "Please log in." });
  }
  next();
}

function requireAdmin(req, res, next) {
  if (!req.session.user || req.session.user.role !== "admin") {
    return res.status(403).json({ message: "Administrator access required." });
  }
  next();
}

app.post("/api/register", async (req, res) => {
  try {
    const name = String(req.body.name || "").trim();
    const email = String(req.body.email || "").trim().toLowerCase();
    const password = String(req.body.password || "");

    if (!name || !email || !password) {
      return res.status(400).json({ message: "Please complete all fields." });
    }

    if (password.length < 8) {
      return res.status(400).json({ message: "Password must be at least 8 characters." });
    }

    const hash = await bcrypt.hash(password, 12);

    await pool.query(
      `INSERT INTO users (name, email, password_hash, role, status)
       VALUES ($1, $2, $3, 'student', 'pending')`,
      [name, email, hash]
    );

    res.status(201).json({
      message: "Application submitted. Please wait for administrator approval."
    });
  } catch (error) {
    if (error.code === "23505") {
      return res.status(409).json({ message: "This email is already registered." });
    }
    console.error("Registration error:", error);
    res.status(500).json({ message: "Registration failed. Please try again." });
  }
});

app.post("/api/login", async (req, res) => {
  try {
    const email = String(req.body.email || "").trim().toLowerCase();
    const password = String(req.body.password || "");

    const result = await pool.query(
      "SELECT * FROM users WHERE LOWER(email) = LOWER($1)",
      [email]
    );

    const user = result.rows[0];

    if (!user || !(await bcrypt.compare(password, user.password_hash))) {
      return res.status(401).json({ message: "Invalid email or password." });
    }

    if (user.status === "pending") {
      return res.status(403).json({ message: "Your application is awaiting administrator approval." });
    }

    if (user.status !== "approved") {
      return res.status(403).json({ message: "Your account is not approved for login. Contact the academy." });
    }

    req.session.regenerate((err) => {
      if (err) {
        return res.status(500).json({ message: "Could not start your session." });
      }

      req.session.user = {
        id: user.id,
        name: user.name,
        email: user.email,
        role: user.role
      };

      req.session.save((saveError) => {
        if (saveError) {
          return res.status(500).json({ message: "Could not save your session." });
        }
        res.json({
          message: "Login successful.",
          user: req.session.user
        });
      });
    });
  } catch (error) {
    console.error("Login error:", error);
    res.status(500).json({ message: "Login failed. Please try again." });
  }
});

app.get("/api/me", (req, res) => {
  res.json({ user: req.session.user || null });
});

app.post("/api/logout", (req, res) => {
  req.session.destroy(() => {
    res.clearCookie("connect.sid");
    res.json({ message: "Logged out." });
  });
});

app.get("/api/admin/applications", requireLogin, requireAdmin, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT id, name, email, status, created_at
       FROM users WHERE role = 'student'
       ORDER BY created_at DESC`
    );
    res.json({ applications: result.rows });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: "Could not load applications." });
  }
});

app.post("/api/admin/applications/:id/approve", requireLogin, requireAdmin, async (req, res) => {
  try {
    const result = await pool.query(
      `UPDATE users SET status = 'approved'
       WHERE id = $1 AND role = 'student'
       RETURNING id, name, email, status`,
      [req.params.id]
    );
    if (!result.rowCount) {
      return res.status(404).json({ message: "Application not found." });
    }
    res.json({ message: "Student approved.", user: result.rows[0] });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: "Approval failed." });
  }
});

app.post("/api/admin/applications/:id/reject", requireLogin, requireAdmin, async (req, res) => {
  try {
    const result = await pool.query(
      `UPDATE users SET status = 'rejected'
       WHERE id = $1 AND role = 'student'
       RETURNING id, name, email, status`,
      [req.params.id]
    );
    if (!result.rowCount) {
      return res.status(404).json({ message: "Application not found." });
    }
    res.json({ message: "Application rejected.", user: result.rows[0] });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: "Rejection failed." });
  }
});

app.use(express.static(path.join(__dirname, "public")));

app.get("/health", (req, res) => {
  res.status(200).send("CMA Academy is running");
});

async function start() {
  await setupDatabase();
  app.listen(PORT, () => {
    console.log(`CMA Academy running on port ${PORT}`);
  });
}

start().catch((error) => {
  console.error("Startup failed:", error);
  process.exit(1);
});
