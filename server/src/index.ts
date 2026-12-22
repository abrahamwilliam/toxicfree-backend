import { Database } from "bun:sqlite";
import { jwtVerify, SignJWT } from "jose";
import { categorizeProduct, PRODUCT_CATEGORIES, ensureIngredientTables, importIngredientCsv } from "./category";
import { classifyIngredient, ensureClassifierTables, importGoodIngredientsCsv } from "./aiClassifier";
import { calculateToxicFreeScore } from "./toxicfreeScore";
import { parseIngredients } from "./barcodeScanner";
import { getRecommendations } from "./recommendations";
import { duckDbExists, getDuckProductWithLiveFallback, getDuckProductsByBarcodes, searchDuckProducts, openOpenFoodFactsDb, upsertDuckProduct } from "./openfoodfactsDuckDb";

const PORT = Number(process.env.PORT ?? 3000);
const JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET || JWT_SECRET.length < 32) throw new Error("JWT_SECRET must be at least 32 characters");
const secret = new TextEncoder().encode(JWT_SECRET);

const ACCESS_TTL_SECONDS = 15 * 60;
const REFRESH_TTL_SECONDS = 365 * 24 * 60 * 60;
const FREE_DAILY_SCANS = Number(process.env.FREE_DAILY_SCANS ?? 5);
const PREMIUM_ENTITLEMENT_ID = process.env.PREMIUM_ENTITLEMENT_ID ?? "toxicfree_premium";
const REVENUECAT_API_KEY = process.env.REVENUECAT_API_KEY ?? "";
const REVENUECAT_WEBHOOK_AUTH = process.env.REVENUECAT_WEBHOOK_AUTH ?? "";
const ISSUER = "toxicfree-api";
const AUDIENCE = "toxicfree-mobile";

const db = new Database(process.env.DB_PATH ?? "toxicfree.sqlite");
db.run(`PRAGMA journal_mode = WAL`);
db.run(`CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  first_name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  email_verified INTEGER NOT NULL DEFAULT 0,
  email_verified_at TEXT,
  created_at TEXT NOT NULL
)`);
// Safe SQLite migration for databases created before email verification was introduced.
const userColumns = db.query(`PRAGMA table_info(users)`).all() as Array<{ name: string }>;
if (!userColumns.some(column => column.name === "email_verified")) {
  db.run(`ALTER TABLE users ADD COLUMN email_verified INTEGER NOT NULL DEFAULT 0`);
}
if (!userColumns.some(column => column.name === "email_verified_at")) {
  db.run(`ALTER TABLE users ADD COLUMN email_verified_at TEXT`);
}
db.run(`CREATE TABLE IF NOT EXISTS email_verification_tokens (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at INTEGER NOT NULL,
  consumed_at INTEGER,
  created_at INTEGER NOT NULL,
  FOREIGN KEY(user_id) REFERENCES users(id)
)`);
db.run(`CREATE INDEX IF NOT EXISTS idx_email_verification_user
  ON email_verification_tokens(user_id, created_at DESC)`);

db.run(`CREATE TABLE IF NOT EXISTS refresh_sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER,
  created_at INTEGER NOT NULL,
  FOREIGN KEY(user_id) REFERENCES users(id)
)`);
db.run(`CREATE INDEX IF NOT EXISTS idx_refresh_user ON refresh_sessions(user_id)`);

db.run(`CREATE TABLE IF NOT EXISTS user_scans (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  barcode TEXT NOT NULL,
  scanned_at TEXT NOT NULL,
  FOREIGN KEY(user_id) REFERENCES users(id)
)`);

db.run(`CREATE INDEX IF NOT EXISTS idx_user_scans_user
  ON user_scans(user_id, scanned_at DESC)`);

db.run(`CREATE INDEX IF NOT EXISTS idx_user_scans_barcode
  ON user_scans(barcode)`);

db.run(`CREATE TABLE IF NOT EXISTS subscriptions (
  user_id TEXT PRIMARY KEY,
  app_user_id TEXT UNIQUE,
  entitlement_id TEXT NOT NULL DEFAULT 'toxicfree_premium',
  is_active INTEGER NOT NULL DEFAULT 0,
  product_id TEXT,
  store TEXT,
  purchased_at_ms INTEGER,
  expiration_at_ms INTEGER,
  will_renew INTEGER,
  updated_at TEXT NOT NULL,
  FOREIGN KEY(user_id) REFERENCES users(id)
)`);

db.run(`CREATE TABLE IF NOT EXISTS processed_subscription_events (
  event_id TEXT PRIMARY KEY,
  processed_at TEXT NOT NULL
)`);
 
// Password-reset codes are stored only as keyed hashes, never as plaintext.
db.run(`CREATE TABLE IF NOT EXISTS password_reset_codes (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  email TEXT NOT NULL,
  code_hash TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  consumed_at INTEGER,
  created_at INTEGER NOT NULL,
  FOREIGN KEY(user_id) REFERENCES users(id)
)`);
db.run(`CREATE INDEX IF NOT EXISTS idx_password_reset_email
  ON password_reset_codes(email, created_at DESC)`);
db.run(`CREATE TABLE IF NOT EXISTS password_reset_requests (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  requested_at INTEGER NOT NULL
)`);
db.run(`CREATE INDEX IF NOT EXISTS idx_password_reset_requests_email
  ON password_reset_requests(email, requested_at DESC)`);

ensureIngredientTables(db);
ensureClassifierTables(db);

const final2Path = new URL("../data/final2_with_openfoodfacts.csv", import.meta.url).pathname;
const finalPath = new URL("../data/final.csv", import.meta.url).pathname;
const ingredientDbPath =
  process.env.INGREDIENT_DB_PATH ??
  (await Bun.file(final2Path).exists() ? final2Path : finalPath);

const goodIngredientsPath =
  process.env.GOOD_INGREDIENTS_PATH ??
  new URL("../data/good_ingredients.csv", import.meta.url).pathname;

const openFoodFactsDuckDbPath =
  process.env.OPENFOODFACTS_DUCKDB_PATH ??
  new URL("../data/openfoodfacts.duckdb", import.meta.url).pathname;

const openBeautyFactsDuckDbPath =
  process.env.OPENBEAUTYFACTS_DUCKDB_PATH ??
  new URL("../data/openbeautyfacts.duckdb", import.meta.url).pathname;

const ingredientImport = await importIngredientCsv(db, ingredientDbPath);
const goodIngredientImport = await importGoodIngredientsCsv(db, goodIngredientsPath);

if (!(await duckDbExists(openFoodFactsDuckDbPath))) {
  throw new Error(
    `Open Food Facts DuckDB not found at ${openFoodFactsDuckDbPath}. ` +
    `Download the full JSONL export and run: bun run import:openfoodfacts`,
  );
}
await openOpenFoodFactsDb(openFoodFactsDuckDbPath);

try {
  const offCheck = await (await openOpenFoodFactsDb(openFoodFactsDuckDbPath)).runAndReadAll(`SELECT COUNT(*) AS product_count FROM openfoodfacts_products`);
  console.log(`[STARTUP] OpenFoodFacts product count:`, offCheck.getRowObjects());
  const beautyCheck = await (await openOpenFoodFactsDb(openFoodFactsDuckDbPath)).runAndReadAll(`SELECT COUNT(*) AS product_count FROM openbeautyfacts_products`);
  console.log(`[STARTUP] OpenBeautyFacts product count:`, beautyCheck.getRowObjects());
  const beautySample = await (await openOpenFoodFactsDb(openFoodFactsDuckDbPath)).runAndReadAll(`SELECT barcode, name FROM openbeautyfacts_products LIMIT 2`);
  console.log(`[STARTUP] OpenBeautyFacts sample rows:`, beautySample.getRowObjects());
} catch (e) {
  console.error(`[STARTUP] Failed to inspect OpenFoodFacts DuckDB:`, e);
}

console.log(
  `Ingredient knowledge loaded: ${ingredientImport.imported} bad records; ` +
  `${goodIngredientImport.imported} good records. OpenFoodFacts: ${openFoodFactsDuckDbPath}; OpenBeautyFacts: ${openBeautyFactsDuckDbPath}`
);

const json = (data: unknown, status = 200) =>
  Response.json(data, { status, headers: { "Cache-Control": "no-store" } });

const normalizeEmail = (email: string) => email.trim().toLowerCase();
const hashRefresh = async (token: string) => Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token))).toString("hex");

const RESET_CODE_TTL_MS = 15 * 60 * 1000;
const RESET_CODE_MAX_ATTEMPTS = 5;
const RESET_REQUESTS_PER_HOUR = 5;
const resetCodeHash = async (email: string, code: string) => {
  // JWT_SECRET acts as a server-side pepper, protecting low-entropy numeric codes.
  const value = `${JWT_SECRET}:password-reset:${email}:${code}`;
  return Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value))).toString("hex");
};

async function sendPasswordResetEmail(email: string, code: string) {
  const apiKey = process.env.RESEND_API_KEY;
  const from = process.env.AUTH_EMAIL_FROM;
  if (!apiKey || !from) {
    throw new Error("Password reset email is not configured. Set RESEND_API_KEY and AUTH_EMAIL_FROM.");
  }
  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      from,
      to: [email],
      subject: "Your ToxicFree password reset code",
      text: `Your ToxicFree password reset code is ${code}. It expires in 15 minutes. If you did not request this, you can ignore this email.`,
      html: `<div style="font-family:Arial,sans-serif;max-width:520px;margin:auto;padding:24px;color:#17201c"><h2>Reset your ToxicFree password</h2><p>Use this verification code to create a new password:</p><p style="font-size:30px;font-weight:700;letter-spacing:8px">${code}</p><p>This code expires in 15 minutes and can only be used once.</p><p>If you did not request a password reset, you can ignore this email.</p></div>`,
    }),
  });
  if (!response.ok) {
    const details = await response.text().catch(() => "");
    console.error("[AUTH] Resend email failed:", response.status, details.slice(0, 500));
    throw new Error("Password reset email delivery failed.");
  }
}

const EMAIL_VERIFICATION_TTL_MS = 24 * 60 * 60 * 1000;
const verificationTokenHash = async (token: string) =>
  Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${JWT_SECRET}:email-verification:${token}`))).toString("hex");

async function sendVerificationEmail(email: string, firstName: string, token: string) {
  const apiKey = process.env.RESEND_API_KEY;
  const sender = process.env.AUTH_EMAIL_FROM;
  const baseUrl = (process.env.AUTH_PUBLIC_URL ?? `http://localhost:${PORT}`).replace(/\/$/, "");
  if (!apiKey || !sender) throw new Error("Email service is not configured. Set RESEND_API_KEY and AUTH_EMAIL_FROM.");
  const verifyUrl = `${baseUrl}/auth/verify-email?token=${encodeURIComponent(token)}`;
  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      from: sender,
      to: [email],
      subject: "Verify your ToxicFree email address",
      text: `Hi ${firstName},\\n\\nPlease verify your ToxicFree account by opening this link: ${verifyUrl}\\n\\nThis link expires in 24 hours. If you did not create this account, you can ignore this email.`,
      html: `<div style="font-family:Arial,sans-serif;max-width:520px;margin:auto;padding:24px;color:#17201c"><h2>Verify your ToxicFree email</h2><p>Hi ${firstName.replace(/[&<>"]/g, "")},</p><p>Click below to verify your email address and activate your ToxicFree account.</p><p><a href="${verifyUrl}" style="display:inline-block;padding:13px 22px;background:#20a66a;color:white;text-decoration:none;border-radius:8px">Verify email address</a></p><p>This link expires in 24 hours and can only be used once.</p><p>If you did not create this account, you can ignore this email.</p></div>`,
    }),
  });
  if (!response.ok) {
    const details = await response.text().catch(() => "");
    console.error("[AUTH] Verification email failed:", response.status, details.slice(0, 500));
    throw new Error("Verification email delivery failed.");
  }
}

async function createAndSendVerification(user: { id: string; email: string; firstName: string }) {
  const rawToken = `${crypto.randomUUID()}${crypto.randomUUID()}${crypto.randomUUID()}`;
  const now = Date.now();
  const tokenHash = await verificationTokenHash(rawToken);
  db.query(`UPDATE email_verification_tokens SET consumed_at = ? WHERE user_id = ? AND consumed_at IS NULL`).run(now, user.id);
  const id = crypto.randomUUID();
  db.query(`INSERT INTO email_verification_tokens (id,user_id,token_hash,expires_at,consumed_at,created_at) VALUES (?,?,?,?,NULL,?)`)
    .run(id, user.id, tokenHash, now + EMAIL_VERIFICATION_TTL_MS, now);
  try {
    await sendVerificationEmail(user.email, user.firstName, rawToken);
  } catch (error) {
    db.query(`DELETE FROM email_verification_tokens WHERE id = ?`).run(id);
    throw error;
  }
}

async function accessToken(userId: string, email: string) {
  return new SignJWT({ email, type: "access" })
    .setProtectedHeader({ alg: "HS256", typ: "JWT" })
    .setSubject(userId)
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .setIssuedAt()
    .setExpirationTime(`${ACCESS_TTL_SECONDS}s`)
    .sign(secret);
}

function newRefreshToken() {
  return `${crypto.randomUUID()}-${crypto.randomUUID()}-${crypto.randomUUID()}`;
}

async function issueSession(user: { id: string; email: string; firstName: string }) {
  const refreshToken = newRefreshToken();
  const tokenHash = await hashRefresh(refreshToken);
  const now = Date.now();
  const expires = now + REFRESH_TTL_SECONDS * 1000;
  db.query(`INSERT INTO refresh_sessions (id,user_id,token_hash,expires_at,created_at) VALUES (?,?,?,?,?)`)
    .run(crypto.randomUUID(), user.id, tokenHash, expires, now);
  return { accessToken: await accessToken(user.id, user.email), refreshToken, expiresAt: new Date(expires).toISOString() };
}

function validatePassword(password: string) {
  return typeof password === "string" && password.length >= 8 && password.length <= 128;
}

function todayUtcStartMs() {
  const now = new Date();
  return Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
}

function getSubscription(userId: string) {
  const row = db.query(`SELECT * FROM subscriptions WHERE user_id = ?`).get(userId) as any;
  const active = Boolean(row?.is_active) && (!row?.expiration_at_ms || Number(row.expiration_at_ms) > Date.now());
  return {
    isPremium: active,
    entitlementId: row?.entitlement_id ?? PREMIUM_ENTITLEMENT_ID,
    productId: row?.product_id ?? null,
    store: row?.store ?? null,
    expirationAt: row?.expiration_at_ms ? new Date(Number(row.expiration_at_ms)).toISOString() : null,
    willRenew: row?.will_renew == null ? null : Boolean(row.will_renew),
  };
}

function getDailyScanCount(userId: string) {
  const count = db.query(`
    SELECT COUNT(*) AS count FROM user_scans
    WHERE user_id = ? AND scanned_at >= ?
  `).get(userId, new Date(todayUtcStartMs()).toISOString()) as any;
  return Number(count?.count ?? 0);
}

// /scanning can receive concurrent requests for the same user when a camera
// callback fires repeatedly. SQLite writes are synchronous, but the product
// lookup is async, so a plain count-then-insert check is still race-prone.
// Serialize the final quota check + scan insert per user. This is process-local
// and is appropriate for the current single Bun API instance; a multi-instance
// deployment should replace this with a database-level reservation/transaction.
const scanLocks = new Map<string, Promise<void>>();

async function withUserScanLock<T>(userId: string, fn: () => T | Promise<T>): Promise<T> {
  const previous = scanLocks.get(userId) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => { release = resolve; });
  scanLocks.set(userId, current);

  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (scanLocks.get(userId) === current) scanLocks.delete(userId);
  }
}

function upsertSubscription(userId: string, appUserId: string, data: any) {
  db.query(`
    INSERT INTO subscriptions (user_id, app_user_id, entitlement_id, is_active, product_id, store, purchased_at_ms, expiration_at_ms, will_renew, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(user_id) DO UPDATE SET
      app_user_id=excluded.app_user_id, entitlement_id=excluded.entitlement_id, is_active=excluded.is_active,
      product_id=excluded.product_id, store=excluded.store, purchased_at_ms=excluded.purchased_at_ms,
      expiration_at_ms=excluded.expiration_at_ms, will_renew=excluded.will_renew, updated_at=excluded.updated_at
  `).run(
    userId, appUserId, data.entitlementId ?? PREMIUM_ENTITLEMENT_ID, data.isActive ? 1 : 0,
    data.productId ?? null, data.store ?? null, data.purchasedAtMs ?? null, data.expirationAtMs ?? null,
    data.willRenew == null ? null : (data.willRenew ? 1 : 0), new Date().toISOString()
  );
}

async function syncRevenueCatSubscription(userId: string, appUserId: string, platform?: string) {
  if (!REVENUECAT_API_KEY) throw new Error("REVENUECAT_API_KEY is not configured");
  const response = await fetch(`https://api.revenuecat.com/v1/subscribers/${encodeURIComponent(appUserId)}`, {
    headers: { Authorization: `Bearer ${REVENUECAT_API_KEY}`, Accept: "application/json", ...(platform ? { "X-Platform": platform } : {}) },
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data?.message ?? `RevenueCat request failed: ${response.status}`);
  const ent = data?.subscriber?.entitlements?.[PREMIUM_ENTITLEMENT_ID];
  const active = !!ent?.expires_date && new Date(ent.expires_date).getTime() > Date.now();
  upsertSubscription(userId, appUserId, {
    entitlementId: PREMIUM_ENTITLEMENT_ID,
    isActive: active,
    productId: ent?.product_identifier ?? null,
    store: ent?.store ?? null,
    purchasedAtMs: ent?.purchase_date ? new Date(ent.purchase_date).getTime() : null,
    expirationAtMs: ent?.expires_date ? new Date(ent.expires_date).getTime() : null,
    willRenew: ent?.unsubscribe_detected_at == null,
  });
  return getSubscription(userId);
}

async function requireAccess(req: Request) {
  const header = req.headers.get("authorization") ?? "";
  const [scheme, token] = header.split(" ");
  if (scheme?.toLowerCase() !== "bearer" || !token) throw new Error("UNAUTHORIZED");
  const { payload } = await jwtVerify(token, secret, { issuer: ISSUER, audience: AUDIENCE, algorithms: ["HS256"] });
  if (payload.type !== "access" || typeof payload.sub !== "string") throw new Error("UNAUTHORIZED");
  const verifiedUser = db.query(`SELECT email_verified FROM users WHERE id = ?`).get(payload.sub) as any;
  if (!verifiedUser || !verifiedUser.email_verified) throw new Error("UNAUTHORIZED");
  return { userId: payload.sub, email: String(payload.email ?? "") };
}


function comparedToCategoryFromOpenFoodFacts(categories: string[]): string | null {
  const values = categories.map((value) =>
    String(value ?? "")
      .toLowerCase()
      .replace(/^en:/, "")
      .replace(/-/g, " ")
      .trim()
  );

  if (values.some((v) =>
    v.includes("beverage") ||
    v.includes("drink") ||
    v.includes("soda") ||
    v.includes("juice")
  )) return "Beverages";

  if (values.some((v) =>
    v.includes("snack") ||
    v.includes("chips") ||
    v.includes("biscuits") ||
    v.includes("cookies")
  )) return "Snacks";

  if (values.some((v) =>
    v.includes("beauty") ||
    v.includes("cosmetic") ||
    v.includes("skincare") ||
    v.includes("haircare")
  )) return "Beauty";

  if (values.some((v) =>
    v.includes("cleaning") ||
    v.includes("household") ||
    v.includes("detergent")
  )) return "Home";

  if (values.length) return "Grocery";
  return null;
}

const server = Bun.serve({
  hostname: '0.0.0.0',  // comment it in real time
  port: PORT,
  async fetch(req) {
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "Content-Type, Authorization", "Access-Control-Allow-Methods": "GET,POST,OPTIONS" } });
    const url = new URL(req.url);
    const requestId = crypto.randomUUID().slice(0, 8);
    const startedAt = Date.now();
    console.log(`\n[HTTP ${requestId}] ${req.method} ${url.pathname}${url.search}`);
    try {
      if (req.method === "GET" && url.pathname === "/subscription/status") {
        const auth = await requireAccess(req);
        const subscription = getSubscription(auth.userId);
        const dailyScanCount = getDailyScanCount(auth.userId);
        return json({ ...subscription, dailyScanCount, dailyScanLimit: FREE_DAILY_SCANS, scansRemaining: subscription.isPremium ? null : Math.max(FREE_DAILY_SCANS - dailyScanCount, 0) });
      }

      if (req.method === "POST" && url.pathname === "/subscription/sync") {
        const auth = await requireAccess(req);
        const body = await req.json().catch(() => ({}));
        const appUserId = String(body?.appUserId ?? auth.userId).trim();
        if (!appUserId) return json({ error: "INVALID_APP_USER_ID" }, 400);
        if (appUserId !== auth.userId) return json({ error: "APP_USER_ID_MISMATCH" }, 403);
        const subscription = await syncRevenueCatSubscription(auth.userId, appUserId, body?.platform);
        return json({ ...subscription, dailyScanCount: getDailyScanCount(auth.userId), dailyScanLimit: FREE_DAILY_SCANS });
      }

      if (req.method === "POST" && url.pathname === "/webhooks/revenuecat") {
        const authorization = req.headers.get("authorization") ?? "";
        if (!REVENUECAT_WEBHOOK_AUTH || authorization !== REVENUECAT_WEBHOOK_AUTH) return json({ error: "UNAUTHORIZED" }, 401);
        const body = await req.json();
        const event = body?.event ?? {};
        const eventId = String(event.id ?? "");
        if (!eventId) return json({ error: "INVALID_EVENT" }, 400);
        const alreadyProcessed = db.query(`SELECT event_id FROM processed_subscription_events WHERE event_id = ?`).get(eventId);
        if (alreadyProcessed) return json({ ok: true, duplicate: true });
        const appUserIds = [event.app_user_id, ...(Array.isArray(event.aliases) ? event.aliases : [])].filter(Boolean).map(String);
        const entitlementIds = Array.isArray(event.entitlement_ids) ? event.entitlement_ids : [];
        const relevant = entitlementIds.includes(PREMIUM_ENTITLEMENT_ID) || event.entitlement_id === PREMIUM_ENTITLEMENT_ID;
        if (relevant && appUserIds.length) {
          const placeholders = appUserIds.map(() => "?").join(",");
          const user = db.query(`SELECT id FROM users WHERE id IN (${placeholders})`).get(...appUserIds) as any;
          if (user) {
            const type = String(event.type ?? "");
            const active = ["INITIAL_PURCHASE", "RENEWAL", "UNCANCELLATION", "NON_RENEWING_PURCHASE", "SUBSCRIPTION_EXTENDED", "TRANSFER"].includes(type);
            const expired = type === "EXPIRATION";
            if (active || expired || type === "CANCELLATION") {
              upsertSubscription(user.id, String(event.app_user_id ?? user.id), {
                entitlementId: PREMIUM_ENTITLEMENT_ID, isActive: active || (type === "CANCELLATION" && Number(event.expiration_at_ms ?? 0) > Date.now()),
                productId: event.product_id ?? null, store: event.store ?? null, purchasedAtMs: event.purchased_at_ms ?? null,
                expirationAtMs: event.expiration_at_ms ?? null, willRenew: type !== "CANCELLATION",
              });
            }
          }
        }
        db.query(`INSERT INTO processed_subscription_events (event_id, processed_at) VALUES (?, ?)`).run(eventId, new Date().toISOString());
        return json({ ok: true });
      }

      if (req.method === "POST" && url.pathname === "/auth/signup") {
        const body = await req.json();
        const email = normalizeEmail(String(body.email ?? ""));
        const firstName = String(body.firstName ?? "").trim();
        const password = String(body.password ?? "");
        const confirmPassword = String(body.confirmPassword ?? "");

        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !firstName || firstName.length > 100 || !validatePassword(password)) {
          return json({ error: "VALIDATION_ERROR", message: "First name, valid email and password of 8-128 characters are required." }, 400);
        }
        if (password !== confirmPassword) return json({ error: "PASSWORD_MISMATCH", message: "Password and confirm password do not match." }, 400);
        const exists = db.query(`SELECT id,email_verified FROM users WHERE email = ?`).get(email) as any;
        if (exists?.email_verified) return json({ error: "EMAIL_ALREADY_EXISTS", message: "An account with this email already exists. Please log in." }, 409);
        if (exists) {
          const user = { id: exists.id, email, firstName };
          await createAndSendVerification(user);
          return json({ verificationRequired: true, message: "A new verification link has been sent. Please check your inbox." }, 200);
        }

        const passwordHash = await Bun.password.hash(password, { algorithm: "argon2id" });
        const user = { id: crypto.randomUUID(), email, firstName };
        db.query(`INSERT INTO users (id,email,first_name,password_hash,email_verified,email_verified_at,created_at) VALUES (?,?,?,?,0,NULL,?)`)
          .run(user.id, email, firstName, passwordHash, new Date().toISOString());
        try {
          await createAndSendVerification(user);
        } catch (error) {
          // Keep the pending account so the user can retry sending verification.
          console.error("[AUTH] Signup verification email error:", error);
          return json({ error: "VERIFICATION_EMAIL_FAILED", message: "Your account was created, but we could not send the verification email. Please use Resend verification." }, 502);
        }
        return json({ verificationRequired: true, message: "Account created. Please check your email and click the verification link before logging in." }, 201);
      }

      if (req.method === "GET" && url.pathname === "/auth/verify-email") {
        const rawToken = url.searchParams.get("token") ?? "";
        if (!rawToken || rawToken.length > 512) {
          return new Response("<h2>Invalid verification link</h2><p>Please request a new verification email in the ToxicFree app.</p>", { status: 400, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });
        }
        const tokenHash = await verificationTokenHash(rawToken);
        const record = db.query(`SELECT id,user_id,expires_at,consumed_at FROM email_verification_tokens WHERE token_hash = ?`).get(tokenHash) as any;
        if (!record || record.consumed_at || Number(record.expires_at) <= Date.now()) {
          return new Response("<h2>Verification link invalid or expired</h2><p>Return to ToxicFree and request a new verification email.</p>", { status: 400, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });
        }
        const nowIso = new Date().toISOString();
        db.query(`UPDATE users SET email_verified = 1, email_verified_at = ? WHERE id = ?`).run(nowIso, record.user_id);
        db.query(`UPDATE email_verification_tokens SET consumed_at = ? WHERE id = ?`).run(Date.now(), record.id);
        db.query(`UPDATE email_verification_tokens SET consumed_at = ? WHERE user_id = ? AND consumed_at IS NULL`).run(Date.now(), record.user_id);
        return new Response("<!doctype html><html><head><meta name='viewport' content='width=device-width,initial-scale=1'><title>ToxicFree email verified</title></head><body style='font-family:Arial,sans-serif;background:#f7f9f8;color:#17201c;display:grid;place-items:center;min-height:90vh'><main style='background:white;padding:32px;border-radius:16px;max-width:440px;text-align:center'><h1 style='color:#20a66a'>Email verified!</h1><p>Your ToxicFree account is now active.</p><p>You can return to the ToxicFree app and log in.</p></main></body></html>", { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });
      }

      if (req.method === "POST" && url.pathname === "/auth/resend-verification") {
        const body = await req.json().catch(() => ({}));
        const email = normalizeEmail(String(body.email ?? ""));
        if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return json({ error: "VALIDATION_ERROR", message: "A valid email address is required." }, 400);
        const userRow = db.query(`SELECT id,email,first_name,email_verified FROM users WHERE email = ?`).get(email) as any;
        if (!userRow || userRow.email_verified) return json({ message: "If this address needs verification, a new link will be sent." });
        try {
          await createAndSendVerification({ id: userRow.id, email: userRow.email, firstName: userRow.first_name });
        } catch (error) {
          console.error("[AUTH] Resend verification error:", error);
          return json({ error: "EMAIL_DELIVERY_FAILED", message: "We could not send the verification email. Please try again later." }, 502);
        }
        return json({ message: "If this address needs verification, a new link will be sent." });
      }

      if (req.method === "POST" && url.pathname === "/auth/login") {
        const body = await req.json();
        const email = normalizeEmail(String(body.email ?? ""));
        const password = String(body.password ?? "");
        const user = db.query(`SELECT id,email,first_name,password_hash,email_verified FROM users WHERE email = ?`).get(email) as any;
        if (!user || !(await Bun.password.verify(password, user.password_hash))) return json({ error: "INVALID_CREDENTIALS", message: "Invalid email or password." }, 401);
        if (!user.email_verified) return json({ error: "EMAIL_NOT_VERIFIED", message: "Please verify your email address using the link we sent before logging in." }, 403);
        return json({ user: { id: user.id, email: user.email, firstName: user.first_name, emailVerified: true }, ...(await issueSession({ id: user.id, email: user.email, firstName: user.first_name })) });
      }

      if (req.method === "POST" && url.pathname === "/auth/forgot-password") {
        const body = await req.json().catch(() => ({}));
        const email = normalizeEmail(String(body.email ?? ""));
        if (!email || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
          return json({ error: "VALIDATION_ERROR", message: "A valid email address is required." }, 400);
        }

        const now = Date.now();
        // Apply the same response for known and unknown accounts to reduce account enumeration.
        const recentRequests = db.query(
          `SELECT COUNT(*) AS count FROM password_reset_requests WHERE email = ? AND requested_at > ?`
        ).get(email, now - 60 * 60 * 1000) as any;
        if (Number(recentRequests?.count ?? 0) >= RESET_REQUESTS_PER_HOUR) {
          return json({ message: "If an account exists for this email, a reset code will be sent." });
        }
        db.query(`INSERT INTO password_reset_requests (id,email,requested_at) VALUES (?,?,?)`)
          .run(crypto.randomUUID(), email, now);

        const user = db.query(`SELECT id,email FROM users WHERE email = ?`).get(email) as any;
        if (!user) {
          return json({ message: "If an account exists for this email, a reset code will be sent." });
        }

        const resendKey = process.env.RESEND_API_KEY;
        const sender = process.env.AUTH_EMAIL_FROM;
        if (!resendKey || !sender) {
          console.error("[AUTH] Forgot-password requested but RESEND_API_KEY or AUTH_EMAIL_FROM is missing.");
          return json({ error: "EMAIL_SERVICE_NOT_CONFIGURED", message: "Password reset email is not configured on the server." }, 503);
        }

        const code = String(100000 + (crypto.getRandomValues(new Uint32Array(1))[0] % 900000));
        const codeHash = await resetCodeHash(email, code);
        db.query(`UPDATE password_reset_codes SET consumed_at = ? WHERE email = ? AND consumed_at IS NULL`)
          .run(now, email);
        const resetId = crypto.randomUUID();
        db.query(`INSERT INTO password_reset_codes
          (id,user_id,email,code_hash,expires_at,attempts,consumed_at,created_at)
          VALUES (?,?,?,?,?,0,NULL,?)`)
          .run(resetId, user.id, email, codeHash, now + RESET_CODE_TTL_MS, now);

        try {
          await sendPasswordResetEmail(email, code);
        } catch (error) {
          db.query(`DELETE FROM password_reset_codes WHERE id = ?`).run(resetId);
          console.error("[AUTH] Password reset email error:", error);
          return json({ error: "EMAIL_DELIVERY_FAILED", message: "We could not send the reset email. Please try again later." }, 502);
        }
        return json({ message: "If an account exists for this email, a reset code will be sent." });
      }

      if (req.method === "POST" && url.pathname === "/auth/reset-password") {
        const body = await req.json().catch(() => ({}));
        const email = normalizeEmail(String(body.email ?? ""));
        const code = String(body.code ?? "").trim();
        const newPassword = String(body.newPassword ?? body.password ?? "");
        if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !/^\d{6}$/.test(code)) {
          return json({ error: "VALIDATION_ERROR", message: "A valid email and 6-digit reset code are required." }, 400);
        }
        if (!validatePassword(newPassword)) {
          return json({ error: "INVALID_PASSWORD", message: "Password must be 8-128 characters." }, 400);
        }

        const now = Date.now();
        const reset = db.query(`SELECT id,user_id,code_hash,expires_at,attempts,consumed_at
          FROM password_reset_codes WHERE email = ? AND consumed_at IS NULL
          ORDER BY created_at DESC LIMIT 1`).get(email) as any;
        if (!reset || reset.expires_at <= now || reset.attempts >= RESET_CODE_MAX_ATTEMPTS) {
          return json({ error: "INVALID_OR_EXPIRED_CODE", message: "The reset code is invalid or expired. Request a new code." }, 400);
        }
        const suppliedHash = await resetCodeHash(email, code);
        if (suppliedHash !== reset.code_hash) {
          db.query(`UPDATE password_reset_codes SET attempts = attempts + 1 WHERE id = ?`).run(reset.id);
          return json({ error: "INVALID_OR_EXPIRED_CODE", message: "The reset code is invalid or expired." }, 400);
        }

        const passwordHash = await Bun.password.hash(newPassword, { algorithm: "argon2id" });
        db.query(`UPDATE users SET password_hash = ? WHERE id = ?`).run(passwordHash, reset.user_id);
        db.query(`UPDATE password_reset_codes SET consumed_at = ? WHERE id = ?`).run(now, reset.id);
        // Revoke all refresh tokens so existing sessions must authenticate again.
        db.query(`UPDATE refresh_sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL`)
          .run(now, reset.user_id);
        // Remove stale codes and old request counters for this email.
        db.query(`DELETE FROM password_reset_codes WHERE email = ? AND id != ?`).run(email, reset.id);
        return json({ success: true, message: "Password has been reset. Please sign in with your new password." });
      }

      if (req.method === "POST" && url.pathname === "/auth/refresh") {
        const { refreshToken } = await req.json();
        if (!refreshToken) return json({ error: "INVALID_REFRESH_TOKEN" }, 401);
        const tokenHash = await hashRefresh(refreshToken);
        const session = db.query(`SELECT rs.id,rs.user_id,rs.expires_at,rs.revoked_at,u.email,u.first_name,u.email_verified FROM refresh_sessions rs JOIN users u ON u.id=rs.user_id WHERE rs.token_hash = ?`).get(tokenHash) as any;
        if (!session || session.revoked_at || session.expires_at <= Date.now() || !session.email_verified) return json({ error: "INVALID_REFRESH_TOKEN" }, 401);

        // Rotate: the old refresh token becomes unusable immediately.
        db.query(`UPDATE refresh_sessions SET revoked_at = ? WHERE id = ?`).run(Date.now(), session.id);
        const tokens = await issueSession({ id: session.user_id, email: session.email, firstName: session.first_name });
        return json({ user: { id: session.user_id, email: session.email, firstName: session.first_name }, ...tokens });
      }

      if (req.method === "POST" && url.pathname === "/auth/logout") {
        const { refreshToken } = await req.json();
        if (refreshToken) db.query(`UPDATE refresh_sessions SET revoked_at = ? WHERE token_hash = ?`).run(Date.now(), await hashRefresh(refreshToken));
        return json({ success: true });
      }

      // Authenticated, read-only context endpoints for the ToxicFree chat assistant.
      // These deliberately do not consume the daily barcode-scan quota.
      if (req.method === "GET" && url.pathname === "/chat/context/products") {
        await requireAccess(req);
        const q = (url.searchParams.get("q") ?? "").trim();
        if (q.length < 2) return json({ products: [] });
        const requestedLimit = Number(url.searchParams.get("limit") ?? "10");
        const limit = Number.isFinite(requestedLimit) ? Math.min(Math.max(Math.trunc(requestedLimit), 1), 20) : 10;
        const products = await searchDuckProducts(openFoodFactsDuckDbPath, q, limit);
        return json({ products: products.map(product => ({
          barcode: product.barcode, name: product.name, brand: product.brand, image: product.image,
          productType: product.productType, categories: product.categories,
          ingredientsText: product.ingredientsText, source: "ToxicFree DuckDB / OpenFoodFacts / OpenBeautyFacts"
        })) });
      }

      const chatProductMatch = url.pathname.match(/^\/chat\/context\/products\/(\d{8,14})$/);
      if (req.method === "GET" && chatProductMatch) {
        await requireAccess(req);
        const barcode = chatProductMatch[1];
        const lookup = await getDuckProductWithLiveFallback(openFoodFactsDuckDbPath, barcode);
        if (!lookup.product) return json({ error: "PRODUCT_NOT_FOUND", barcode }, 404);
        const product = lookup.product;
        const ingredients = parseIngredients(product.ingredientsText);
        const comparedToCategory = product.comparedToCategory ?? comparedToCategoryFromOpenFoodFacts(product.categories);
        const ingredientResults = ingredients.map(ingredient =>
          classifyIngredient(db, ingredient, comparedToCategory ?? undefined)
        );
        const score = calculateToxicFreeScore(ingredientResults);
        return json({
          product: { barcode: product.barcode, name: product.name, brand: product.brand, image: product.image,
            productType: product.productType, categories: product.categories, ingredientsText: product.ingredientsText },
          analysis: { classification: ingredientResults.some(x => x.classification === "bad") ? "bad" : ingredientResults.some(x => x.classification === "unknown") ? "unknown" : "good",
            toxicFreeScore: score.score, toxicFreeRating: score.label, ingredients: ingredientResults,
            summary: { total: ingredientResults.length, good: ingredientResults.filter(x => x.classification === "good").length,
              bad: ingredientResults.filter(x => x.classification === "bad").length, unknown: ingredientResults.filter(x => x.classification === "unknown").length } },
          source: lookup.source
        });
      }

      if (req.method === "GET" && url.pathname === "/chat/context/ingredient") {
        await requireAccess(req);
        const q = (url.searchParams.get("q") ?? "").trim();
        if (!q) return json({ ingredients: [] });
        const rows = db.query(`SELECT ingredient_name AS name, used_in AS usedIn, common_purpose AS commonPurpose, risk_percent AS riskPercent, risk_category AS riskCategory, allergen_type AS allergenType, typical_reaction AS typicalReaction FROM ingredient_knowledge WHERE normalized_name LIKE ? OR ingredient_name LIKE ? LIMIT 15`).all(`%${q.toLowerCase()}%`, `%${q}%`);
        return json({ ingredients: rows, source: "ToxicFree ingredient knowledge database" });
      }

      if (req.method === "GET" && url.pathname === "/scanning") {
        console.log(`[SCAN ${requestId}] Raw URL: ${req.url}`);
        console.log(`[SCAN ${requestId}] Query params:`, Object.fromEntries(url.searchParams.entries()));

        const rawBarcode = url.searchParams.get("barcode");
        const barcode = (rawBarcode ?? "").trim();

        console.log(`[SCAN ${requestId}] raw barcode =`, rawBarcode);
        console.log(`[SCAN ${requestId}] normalized barcode =`, barcode);

        if (!/^\d{8,14}$/.test(barcode)) {
          console.error(`[SCAN ${requestId}] INVALID BARCODE. raw=${JSON.stringify(rawBarcode)} normalized=${JSON.stringify(barcode)}`);
          return json({
            error: "INVALID_BARCODE",
            message: "barcode must contain 8-14 digits",
          }, 400);
        }

        // Authentication must never fail silently. The scanner is a hot path,
        // so log each stage and enforce a timeout so a bad/expired token cannot
        // leave the request looking like it is hanging forever.
        console.log(`[SCAN ${requestId}] Starting authentication...`);
        const authorization = req.headers.get("authorization") ?? "";
        console.log(`[SCAN ${requestId}] Authorization header present:`, Boolean(authorization));

        if (!authorization) {
          console.error(`[SCAN ${requestId}] Missing Authorization header`);
          return json({
            error: "AUTH_REQUIRED",
            message: "Please sign in to scan products.",
          }, 401);
        }

        let scanAuth;
        try {
          console.log(`[SCAN ${requestId}] Calling requireAccess...`);
          scanAuth = await Promise.race([
            requireAccess(req),
            new Promise<never>((_, reject) =>
              setTimeout(() => reject(new Error("AUTH_TIMEOUT")), 5000)
            ),
          ]);
          console.log(`[SCAN ${requestId}] Authentication successful:`, {
            userId: scanAuth.userId,
            email: scanAuth.email,
          });
        } catch (error) {
          console.error(`[SCAN ${requestId}] Authentication failed:`, error);
          if (error instanceof Error && error.message === "AUTH_TIMEOUT") {
            return json({
              error: "AUTH_TIMEOUT",
              message: "Authentication timed out. Please sign in again.",
            }, 504);
          }
          return json({
            error: "AUTH_REQUIRED",
            message: "Please sign in to scan products.",
          }, 401);
        }

        console.log(`[SCAN ${requestId}] Checking subscription...`);
        const scanSubscription = getSubscription(scanAuth.userId);
        const dailyScanCount = getDailyScanCount(scanAuth.userId);
        console.log(`[SCAN ${requestId}] Subscription state:`, scanSubscription);
        console.log(`[SCAN ${requestId}] Daily scan count=${dailyScanCount}, limit=${FREE_DAILY_SCANS}`);
        if (!scanSubscription.isPremium && dailyScanCount >= FREE_DAILY_SCANS) {
          console.log(`[SCAN ${requestId}] Scan limit reached before product lookup.`);
          return json({
            error: "SCAN_LIMIT_REACHED",
            message: `You have reached the ${FREE_DAILY_SCANS}-scan daily limit.`,
            dailyScanCount, dailyScanLimit: FREE_DAILY_SCANS,
            isPremium: false,
          }, 429);
        }

        console.log(`[SCAN ${requestId}] Looking up barcode in DuckDB: ${barcode}`);
        console.log(`[SCAN ${requestId}] DuckDB path: ${openFoodFactsDuckDbPath}`);
        console.log(`[SCAN ${requestId}] Starting product lookup...`);

        let lookup;
        try {
          lookup = await Promise.race([
            getDuckProductWithLiveFallback(openFoodFactsDuckDbPath, barcode),
            new Promise<never>((_, reject) =>
              setTimeout(() => reject(new Error("PRODUCT_LOOKUP_TIMEOUT")), 30000)
            ),
          ]);
          console.log(`[SCAN ${requestId}] Product lookup completed.`);
        } catch (error) {
          console.error(`[SCAN ${requestId}] Product lookup failed:`, error);
          if (error instanceof Error && error.message === "PRODUCT_LOOKUP_TIMEOUT") {
            return json({
              error: "PRODUCT_LOOKUP_TIMEOUT",
              message: `Product lookup timed out for barcode ${barcode}.`,
              barcode,
            }, 504);
          }
          return json({
            error: "PRODUCT_LOOKUP_FAILED",
            message: `Unable to look up barcode ${barcode}.`,
            barcode,
          }, 500);
        }
        const product = lookup.product;
        console.log(`[SCAN ${requestId}] Product lookup source: ${lookup.source}`);
        if (lookup.source === "openbeautyfacts-duckdb") {
          console.log(`[SCAN ${requestId}] FoodFacts miss -> BeautyDB fallback HIT for barcode=${barcode}`);
        }
        if (lookup.source === "openfoodfacts-api" && product) {
          try {
            await upsertDuckProduct(openFoodFactsDuckDbPath, product);
          } catch (cacheError) {
            console.warn(`[SCAN ${requestId}] Could not cache API product in DuckDB:`, cacheError);
          }
        }

        console.log(`[SCAN ${requestId}] DuckDB lookup result:`, product ? {
          barcode: product.barcode,
          name: product.name,
          brand: product.brand,
          image: product.image,
          ingredientsLength: product.ingredientsText?.length ?? 0,
          categories: product.categories,
        } : null);

        if (!product) {
          console.error(`[SCAN ${requestId}] PRODUCT_NOT_FOUND for barcode ${barcode}`);
          console.error(`[SCAN ${requestId}] Lookup source=${lookup.source}; barcode=${JSON.stringify(barcode)}`);
          return json({
            error: "PRODUCT_NOT_FOUND",
            message: `No product found for barcode ${barcode}`,
            barcode,
          }, 404);
        }

        console.log(`[SCAN ${requestId}] Product found. Parsing ingredients...`);
        console.log(`[SCAN ${requestId}] Raw ingredients text:`, JSON.stringify(product.ingredientsText));

        const ingredients = parseIngredients(product.ingredientsText);
        const offCategories = product.categories ?? [];
        const inferredCategory =
          comparedToCategoryFromOpenFoodFacts(offCategories);

        const comparedToCategory =
          product.comparedToCategory ?? inferredCategory;

        console.log(`[SCAN ${requestId}] Parsed ${ingredients.length} ingredients:`, ingredients);
        console.log(`[SCAN ${requestId}] stored comparedToCategory:`, product.comparedToCategory);
        console.log(`[SCAN ${requestId}] inferred category from OFF:`, inferredCategory);
        console.log(`[SCAN ${requestId}] categories from OFF:`, offCategories);

        const categoryResult = categorizeProduct({
          name: product.name ?? undefined,
          brand: product.brand ?? undefined,
          compared_to_category: comparedToCategory ?? undefined,
          category: comparedToCategory ?? undefined,
          ingredients,
        }, db);

        console.log(`[SCAN ${requestId}] Category result:`, categoryResult);

        const ingredientResults = ingredients.map((ingredient) =>
          classifyIngredient(db, ingredient, comparedToCategory ?? categoryResult.primaryCategory)
        );

        console.log(`[SCAN ${requestId}] Ingredient classification results:`, ingredientResults.map(x => ({
          ingredient: x.ingredient,
          classification: x.classification,
          category: x.category,
          confidence: x.confidence,
        })));

        const details = ingredientResults.map((result, index) => {
          const eNumber = result.ingredient.match(/\bE\s*\d{3,4}[A-Za-z]?\b/i)?.[0]
            ?.replace(/\s+/g, "")
            .toUpperCase() ?? "";

          return {
            id: index + 1,
            name: result.ingredient,
            ins: eNumber ? `INS${eNumber.slice(1).replace(/[A-Z]$/, "")}` : "",
            category: result.category ?? categoryResult.primaryCategory ?? "Unknown",
            categories: result.categories,
            status: result.classification,
            goodOrBad: result.goodOrBad,
            score: result.classification === "bad" ? -1 : 0,
            description: result.description,
            reason: result.reason,
            confidence: result.confidence,
            evidence: result.evidence,
          };
        });

        const badCount = ingredientResults.filter((x) => x.classification === "bad").length;
        const unknownCount = ingredientResults.filter((x) => x.classification === "unknown").length;
        const goodCount = ingredientResults.filter((x) => x.classification === "good").length;
        const classification = badCount > 0 ? "bad" : unknownCount > 0 ? "unknown" : "good";
        const toxicFreeScore = calculateToxicFreeScore(ingredientResults);

        console.log(`[SCAN ${requestId}] Final classification=${classification}, score=${toxicFreeScore.score}, rating=${toxicFreeScore.label}`);
        console.log(`[SCAN ${requestId}] Response product:`, {
          barcode: product.barcode,
          name: product.name,
          brand: product.brand,
          image: product.image,
          ingredientCount: ingredients.length,
          detailCount: details.length,
        });
        const scanCommit = await withUserScanLock(scanAuth.userId, () => {
          const lockedSubscription = getSubscription(scanAuth.userId);
          const lockedDailyScanCount = getDailyScanCount(scanAuth.userId);

          if (!lockedSubscription.isPremium && lockedDailyScanCount >= FREE_DAILY_SCANS) {
            return {
              allowed: false,
              dailyScanCount: lockedDailyScanCount,
            };
          }

          db.query(`
            INSERT INTO user_scans (user_id, barcode, scanned_at)
            VALUES (?, ?, ?)
          `).run(scanAuth.userId, product.barcode, new Date().toISOString());

          return {
            allowed: true,
            dailyScanCount: lockedDailyScanCount + 1,
          };
        });

        if (!scanCommit.allowed) {
          console.log(`[SCAN ${requestId}] Limit reached during final quota commit for user=${scanAuth.userId}`);
          return json({
            error: "SCAN_LIMIT_REACHED",
            message: `You have reached the ${FREE_DAILY_SCANS}-scan daily limit.`,
            dailyScanCount: scanCommit.dailyScanCount,
            dailyScanLimit: FREE_DAILY_SCANS,
            scansRemaining: 0,
            isPremium: false,
          }, 429);
        }

        console.log(`[SCAN ${requestId}] Saved scan for user=${scanAuth.userId}`);

        // Return the authoritative server-side subscription/scan state after
        // the successful scan. The frontend uses this to show the Premium
        // prompt after the 5th successful free scan while still displaying
        // the 5th product result.
        const finalSubscription = getSubscription(scanAuth.userId);
        const finalDailyScanCount = getDailyScanCount(scanAuth.userId);

        console.log(`[SCAN ${requestId}] Scan count=${finalDailyScanCount}, premium=${finalSubscription.isPremium}`);
        console.log(`[SCAN ${requestId}] Completed in ${Date.now() - startedAt}ms`);

        return json({
          barcode: product.barcode,
          name: product.name,
          brand: product.brand,
          image: product.image,
          ingredients,
          details,
          dataSource: lookup.source,
          productType: product.productType ?? (comparedToCategory === "Beauty" ? "beauty" : "food"),
          comparedToCategory,
          category: categoryResult.primaryCategory,
          categories: categoryResult.categories,
          classification,
          goodOrBad: classification,
          toxicFreeScore: toxicFreeScore.score,
          toxicFreeRating: toxicFreeScore.label,
          toxicFreeScoreDetails: toxicFreeScore,
          summary: {
            total: ingredientResults.length,
            good: goodCount,
            bad: badCount,
            unknown: unknownCount,
          },
          subscription: {
            ...finalSubscription,
            dailyScanCount: finalDailyScanCount,
            dailyScanLimit: FREE_DAILY_SCANS,
            scansRemaining: finalSubscription.isPremium
              ? null
              : Math.max(FREE_DAILY_SCANS - finalDailyScanCount, 0),
          },
        });
      }

      if (req.method === "POST" && url.pathname === "/products/categorize") {
        const body = await req.json();
        const result = categorizeProduct(body ?? {}, db);
        return json({
          ...result,
          availableCategories: PRODUCT_CATEGORIES,
        });
      }

      if (req.method === "POST" && url.pathname === "/ingredients/classify") {
        const body = await req.json();
        const ingredient = String(body?.ingredient ?? body?.name ?? "").trim();
        const category = body?.category ?? body?.compared_to_category ?? null;

        if (!ingredient) {
          return json({
            error: "VALIDATION_ERROR",
            message: "ingredient is required",
          }, 400);
        }

        return json(classifyIngredient(db, ingredient, category));
      }

      if (req.method === "GET" && url.pathname === "/ingredients/classify") {
        const ingredient = (url.searchParams.get("ingredient") ?? "").trim();
        const category =
          url.searchParams.get("category") ??
          url.searchParams.get("compared_to_category");

        if (!ingredient) {
          return json({
            error: "VALIDATION_ERROR",
            message: "ingredient query parameter is required",
          }, 400);
        }

        return json(classifyIngredient(db, ingredient, category));
      }

      // Store a barcode scan for the authenticated user.
      // POST /scans
      // Body: { "barcode": "8901234567807" }
      if (req.method === "POST" && url.pathname === "/scans") {
        const auth = await requireAccess(req);
        const body = await req.json();
        const barcode = String(body?.barcode ?? "").trim();

        if (!/^\\d{8,14}$/.test(barcode)) {
          return json({
            error: "INVALID_BARCODE",
            message: "barcode must contain 8-14 digits",
          }, 400);
        }

        // Keep the generic scan endpoint protected by the same server-side
        // 5-scans/day rule as /scanning. The mobile app cannot bypass this by
        // calling /scans directly.
        const subscription = getSubscription(auth.userId);
        const dailyScanCount = getDailyScanCount(auth.userId);
        if (!subscription.isPremium && dailyScanCount >= FREE_DAILY_SCANS) {
          return json({
            error: "SCAN_LIMIT_REACHED",
            message: `You have reached the ${FREE_DAILY_SCANS}-scan daily limit.`,
            dailyScanCount,
            dailyScanLimit: FREE_DAILY_SCANS,
            scansRemaining: 0,
            isPremium: false,
          }, 429);
        }

        const lookup = await getDuckProductWithLiveFallback(openFoodFactsDuckDbPath, barcode);
        const product = lookup.product;
        if (lookup.source === "openfoodfacts-api" && product) {
          try {
            await upsertDuckProduct(openFoodFactsDuckDbPath, product);
          } catch (cacheError) {
            console.warn(`[SCAN ${requestId}] Could not cache API product in DuckDB:`, cacheError);
          }
        }
        if (!product) {
          return json({
            error: "PRODUCT_NOT_FOUND",
            message: `No product found for barcode ${barcode}`,
            barcode,
          }, 404);
        }

        const scannedAt = new Date().toISOString();
        const scanCommit = await withUserScanLock(auth.userId, () => {
          const lockedSubscription = getSubscription(auth.userId);
          const lockedDailyScanCount = getDailyScanCount(auth.userId);

          if (!lockedSubscription.isPremium && lockedDailyScanCount >= FREE_DAILY_SCANS) {
            return { allowed: false, dailyScanCount: lockedDailyScanCount, result: null };
          }

          const result = db.query(`
            INSERT INTO user_scans (user_id, barcode, scanned_at)
            VALUES (?, ?, ?)
          `).run(auth.userId, barcode, scannedAt);

          return { allowed: true, dailyScanCount: lockedDailyScanCount + 1, result };
        });

        if (!scanCommit.allowed) {
          return json({
            error: "SCAN_LIMIT_REACHED",
            message: `You have reached the ${FREE_DAILY_SCANS}-scan daily limit.`,
            dailyScanCount: scanCommit.dailyScanCount,
            dailyScanLimit: FREE_DAILY_SCANS,
            scansRemaining: 0,
            isPremium: false,
          }, 429);
        }

        const result = scanCommit.result!;
        const finalSubscription = getSubscription(auth.userId);
        const finalDailyScanCount = getDailyScanCount(auth.userId);

        return json({
          id: Number(result.lastInsertRowid),
          userId: auth.userId,
          barcode,
          scannedAt,
          product: {
            name: product.name,
            brand: product.brand,
            image: product.image,
            productType: product.productType ?? "food",
          },
          subscription: {
            ...finalSubscription,
            dailyScanCount: finalDailyScanCount,
            dailyScanLimit: FREE_DAILY_SCANS,
            scansRemaining: finalSubscription.isPremium
              ? null
              : Math.max(FREE_DAILY_SCANS - finalDailyScanCount, 0),
          },
        }, 201);
      }

      // Return products previously scanned/viewed by the authenticated user.
      // GET /products?limit=50&offset=0
      if (req.method === "GET" && url.pathname === "/products") {
        const auth = await requireAccess(req);
        const requestedLimit = Number(url.searchParams.get("limit") ?? "50");
        const requestedOffset = Number(url.searchParams.get("offset") ?? "0");
        const limit = Number.isFinite(requestedLimit) ? Math.min(Math.max(Math.trunc(requestedLimit), 1), 100) : 50;
        const offset = Number.isFinite(requestedOffset) ? Math.max(Math.trunc(requestedOffset), 0) : 0;

        const scans = db.query(`
          SELECT id AS scan_id, barcode, scanned_at
          FROM user_scans
          WHERE user_id = ?
            AND id IN (SELECT MAX(id) FROM user_scans WHERE user_id = ? GROUP BY barcode)
          ORDER BY scanned_at DESC
          LIMIT ? OFFSET ?
        `).all(auth.userId, auth.userId, limit, offset) as any[];

        const products = await getDuckProductsByBarcodes(openFoodFactsDuckDbPath, scans.map(x => String(x.barcode)));
        const byBarcode = new Map(products.map(p => [p.barcode, p]));
        return json(scans.map(scan => {
          const product = byBarcode.get(String(scan.barcode));
          return {
            id: Number(scan.scan_id), barcode: String(scan.barcode), name: product?.name ?? null, brand: product?.brand ?? null,
            category: product?.categories ?? [], rating: 0, reviews: 0, image: product?.image ?? null,
            productType: product?.productType ?? "food", scannedAt: scan.scanned_at,
          };
        }));
      }

      // Return cleaner/similar products for a scanned barcode.
      // GET /products/:barcode/recommendations?limit=5
      if (req.method === "GET" && /^\/products\/\d{8,14}\/recommendations$/.test(url.pathname)) {
        const parts = url.pathname.split("/");
        const barcode = parts[2];
        const requestedLimit = Number(url.searchParams.get("limit") ?? "5");
        const limit = Number.isFinite(requestedLimit)
          ? Math.min(Math.max(Math.trunc(requestedLimit), 1), 20)
          : 5;

        const sourceLookup = await getDuckProductWithLiveFallback(openFoodFactsDuckDbPath, barcode);
        const source = sourceLookup.product;
        if (!source) {
          return json({
            error: "PRODUCT_NOT_FOUND",
            message: `No product found for barcode ${barcode}`,
            barcode,
          }, 404);
        }

        const recommendations = (await getRecommendations(db, openFoodFactsDuckDbPath, barcode, limit)) ?? [];

        return json({
          barcode,
          sourceProduct: {
            name: source.name,
            brand: source.brand,
            image: source.image,
            productType: source.productType ?? "food",
            category: source.categories,
          },
          recommendations,
        });
      }

      if (req.method === "POST" && url.pathname === "/products/analyze") {
        const body = await req.json();

        const ingredients = Array.isArray(body?.ingredients)
          ? body.ingredients.map((x: unknown) =>
              typeof x === "string"
                ? x
                : String((x as any)?.text ?? (x as any)?.name ?? "").trim()
            ).filter(Boolean)
          : [];

        const comparedToCategory =
          body?.compared_to_category ??
          body?.comparedToCategory ??
          null;

        const categoryResult = categorizeProduct({
          ...body,
          compared_to_category: comparedToCategory,
          ingredients,
        }, db);

        const ingredientResults = ingredients.map((ingredient: string) =>
          classifyIngredient(db, ingredient, comparedToCategory)
        );

        const badIngredients = ingredientResults.filter(
          x => x.classification === "bad"
        );
        const unknownIngredients = ingredientResults.filter(
          x => x.classification === "unknown"
        );
        const goodIngredients = ingredientResults.filter(
          x => x.classification === "good"
        );

        const productClassification =
          badIngredients.length > 0
            ? "bad"
            : unknownIngredients.length > 0
              ? "unknown"
              : "good";

        const toxicFreeScore = calculateToxicFreeScore(ingredientResults);

        return json({
          product: {
            name: body?.name ?? body?.product_name ?? null,
            brand: body?.brand ?? body?.brands ?? null,
          },
          comparedToCategory,
          category: categoryResult.primaryCategory,
          categories: categoryResult.categories,
          classification: productClassification,
          goodOrBad: productClassification,
          toxicFreeScore: toxicFreeScore.score,
          toxicFreeRating: toxicFreeScore.label,
          toxicFreeScoreDetails: toxicFreeScore,
          description:
            productClassification === "bad"
              ? `${badIngredients.length} ingredient(s) matched the ToxicFree bad-ingredient dataset.`
              : productClassification === "unknown"
                ? "Some ingredients are not covered by the current ToxicFree knowledge base, so a positive safety claim cannot be made."
                : "All supplied ingredients are present in the ToxicFree good-ingredient dataset.",
          ingredients: ingredientResults,
          summary: {
            total: ingredientResults.length,
            good: goodIngredients.length,
            bad: badIngredients.length,
            unknown: unknownIngredients.length,
          },
          categoryAnalysis: categoryResult,
        });
      }

      if (req.method === "GET" && url.pathname === "/ingredients/search") {
        const q = (url.searchParams.get("q") ?? "").trim();
        if (!q) return json({ ingredients: [] });
        const rows = db.query(`SELECT ingredient_name AS name, used_in AS usedIn, common_purpose AS commonPurpose, risk_percent AS riskPercent, risk_category AS riskCategory, allergen_type AS allergenType, typical_reaction AS typicalReaction FROM ingredient_knowledge WHERE normalized_name LIKE ? OR ingredient_name LIKE ? LIMIT 25`).all(`%${q.toLowerCase()}%`, `%${q}%`);
        return json({ ingredients: rows });
      }

      if (req.method === "GET" && url.pathname === "/products/categories") {
        return json({ categories: PRODUCT_CATEGORIES });
      }

      if (req.method === "GET" && url.pathname === "/me") {
        const auth = await requireAccess(req);
        const user = db.query(`SELECT id,email,first_name FROM users WHERE id = ?`).get(auth.userId) as any;
        if (!user) return json({ error: "USER_NOT_FOUND" }, 404);
        return json({ userId: user.id, email: user.email, firstName: user.first_name });
      }

      return json({ error: "NOT_FOUND" }, 404);
    } catch (e) {
      console.error(`[HTTP ${requestId}] Request failed after ${Date.now() - startedAt}ms`);
      console.error(`[HTTP ${requestId}] URL: ${req.url}`);
      console.error(`[HTTP ${requestId}] Error:`, e);
      if (e instanceof Error) console.error(`[HTTP ${requestId}] Stack:`, e.stack);
      if (e instanceof Error && e.message === "UNAUTHORIZED") return json({ error: "UNAUTHORIZED" }, 401);
      return json({ error: "INTERNAL_SERVER_ERROR" }, 500);
    }
  }
});

console.log(`ToxicFree auth API running on http://localhost:${server.port}`);
