"use strict";

const crypto = require("node:crypto");
const {
  Driver,
  MetadataAuthService,
  Column,
  TableDescription,
  Types,
  TypedValues
} = require("ydb-sdk");

const TABLE_NAME = "leads";
const SESSIONS_TABLE = "admin_sessions";
const LOGIN_ATTEMPTS_TABLE = "admin_login_attempt_events_v2";
const PUBLIC_LEAD_ATTEMPTS_TABLE = "public_lead_submission_events";
const CONSENT_VERSION = "consent-draft-1.0";
const MAX_BODY_BYTES = 8 * 1024;
const ALLOWED_CHANNELS = new Set(["WhatsApp", "Telegram", "Телефон", "Email"]);
const ALLOWED_STATUSES = new Set(["new", "in_progress", "waiting", "done", "archived"]);
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const LOGIN_WINDOW_MS = 10 * 60 * 1000;
const LOGIN_MAX_ATTEMPTS = 10;
const PUBLIC_LEAD_WINDOW_MS = 60 * 60 * 1000;
const PUBLIC_LEAD_MAX_ATTEMPTS = 5;

let driverPromise;
let schemaPromise;

function jsonResponse(statusCode, body, origin) {
  const headers = {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Vary": "Origin"
  };

  const allowedOrigins = (process.env.ALLOWED_ORIGINS || "")
    .split(",")
    .map(value => value.trim())
    .filter(Boolean);

  if (origin && allowedOrigins.includes(origin)) {
    headers["Access-Control-Allow-Origin"] = origin;
    headers["Access-Control-Allow-Methods"] = "GET, POST, PATCH, DELETE, OPTIONS";
    headers["Access-Control-Allow-Headers"] = "Content-Type, Authorization";
    headers["Access-Control-Max-Age"] = "600";
  }

  return {
    statusCode,
    headers,
    isBase64Encoded: false,
    body: JSON.stringify(body)
  };
}

function getHeader(headers, name) {
  if (!headers || typeof headers !== "object") return "";
  const key = Object.keys(headers).find(item => item.toLowerCase() === name.toLowerCase());
  return key ? String(headers[key] || "") : "";
}

function getDriver() {
  if (!driverPromise) {
    const endpoint = process.env.ENDPOINT;
    const database = process.env.DATABASE;

    if (!endpoint || !database) {
      throw new Error("YDB connection settings are missing.");
    }

    const driver = new Driver({
      endpoint,
      database,
      authService: new MetadataAuthService()
    });

    driverPromise = driver.ready(10000).then(ready => {
      if (!ready) {
        throw new Error("YDB driver did not become ready within 10 seconds.");
      }
      return driver;
    }).catch(error => {
      driverPromise = undefined;
      throw error;
    });
  }

  return driverPromise;
}

class LeadsTableDescription extends TableDescription {
  withTextColumns(names) {
    for (const name of names) {
      this.columns.push(new Column(name, Types.UTF8));
    }
    return this;
  }

  withTimestampColumn(name) {
    this.columns.push(new Column(name, Types.optional(Types.TIMESTAMP)));
    return this;
  }
}

async function ensureSchema() {
  if (!schemaPromise) {
    schemaPromise = (async () => {
      const driver = await getDriver();
      await driver.tableClient.withSession(async session => {
        try {
          await session.createTable(
            TABLE_NAME,
            new LeadsTableDescription()
              .withTextColumns([
                "id",
                "name",
                "business_name",
                "business_type",
                "service",
                "channel",
                "contact",
                "message",
                "status",
                "admin_notes",
                "consent_version",
                "consent_at",
                "created_at",
                "updated_at"
              ])
              .withPrimaryKey("id")
          );
        } catch (error) {
          const message = String(error && error.message || error);
          if (!/already exists|scheme[_ ]error/i.test(message)) {
            throw error;
          }
        }

        try {
          await session.createTable(
            SESSIONS_TABLE,
            new LeadsTableDescription()
              .withTextColumns(["token_hash", "created_at", "expires_at"])
              .withPrimaryKey("token_hash")
          );
        } catch (error) {
          const message = String(error && error.message || error);
          if (!/already exists|scheme[_ ]error/i.test(message)) {
            throw error;
          }
        }
        try {
          await session.createTable(
            LOGIN_ATTEMPTS_TABLE,
            new LeadsTableDescription()
              .withTextColumns(["id", "ip_hash"])
              .withTimestampColumn("attempted_at")
              .withPrimaryKey("id")
              .withTtl("attempted_at", 86400)
          );
        } catch (error) {
          const message = String(error && error.message || error);
          if (!/already exists|scheme[_ ]error/i.test(message)) {
            throw error;
          }
        }
        try {
          await session.createTable(
            PUBLIC_LEAD_ATTEMPTS_TABLE,
            new LeadsTableDescription()
              .withTextColumns(["id", "ip_hash"])
              .withTimestampColumn("attempted_at")
              .withPrimaryKey("id")
              .withTtl("attempted_at", 86400)
          );
        } catch (error) {
          const message = String(error && error.message || error);
          if (!/already exists|scheme[_ ]error/i.test(message)) {
            throw error;
          }
        }
      });
      return true;
    })().catch(error => {
      schemaPromise = undefined;
      throw error;
    });
  }

  return schemaPromise;
}

function readBody(event) {
  if (!event || event.body == null) return {};
  if (typeof event.body === "object" && !Buffer.isBuffer(event.body)) return event.body;

  const raw = event.isBase64Encoded
    ? Buffer.from(String(event.body), "base64").toString("utf8")
    : String(event.body);

  if (Buffer.byteLength(raw, "utf8") > MAX_BODY_BYTES) {
    const error = new Error("Request body is too large.");
    error.statusCode = 413;
    throw error;
  }

  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("JSON body must be an object.");
    }
    return parsed;
  } catch {
    const error = new Error("Request body must be valid JSON.");
    error.statusCode = 400;
    throw error;
  }
}

function cleanString(value, maxLength) {
  if (value == null) return "";
  return String(value).trim().slice(0, maxLength);
}

function validateLead(input) {
  const lead = {
    name: cleanString(input.name, 80),
    business_name: cleanString(input.business || input.businessName, 120),
    business_type: cleanString(input.businessType, 60),
    service: cleanString(input.service, 60),
    channel: cleanString(input.channel, 20),
    contact: cleanString(input.contact, 160),
    message: cleanString(input.message, 1200)
  };

  if (!lead.name) return { error: "Укажите имя." };
  if (!lead.service) return { error: "Выберите услугу." };
  if (!ALLOWED_CHANNELS.has(lead.channel)) return { error: "Выберите допустимый канал связи." };
  if (!lead.contact) return { error: "Укажите контакт для обратной связи." };

  const consent = input.consent === true
    || input.consent === "true"
    || input.consent === "on"
    || input.consent === "1";

  if (!consent) return { error: "Необходимо согласие на обработку персональных данных." };

  // Bot submissions are acknowledged without storing any submitted values.
  const honeypot = cleanString(input.website || input.companyWebsite, 200);
  if (honeypot) return { bot: true };

  return { lead };
}

async function insertLead(values) {
  const driver = await getDriver();
  await ensureSchema();

  const query = `
DECLARE $id AS Utf8;
DECLARE $name AS Utf8;
DECLARE $business_name AS Utf8;
DECLARE $business_type AS Utf8;
DECLARE $service AS Utf8;
DECLARE $channel AS Utf8;
DECLARE $contact AS Utf8;
DECLARE $message AS Utf8;
DECLARE $status AS Utf8;
DECLARE $admin_notes AS Utf8;
DECLARE $consent_version AS Utf8;
DECLARE $consent_at AS Utf8;
DECLARE $created_at AS Utf8;
DECLARE $updated_at AS Utf8;

UPSERT INTO leads (
  id, name, business_name, business_type, service, channel, contact,
  message, status, admin_notes, consent_version, consent_at, created_at, updated_at
) VALUES (
  $id, $name, $business_name, $business_type, $service, $channel, $contact,
  $message, $status, $admin_notes, $consent_version, $consent_at, $created_at, $updated_at
);
`;

  const params = {
    $id: TypedValues.utf8(values.id),
    $name: TypedValues.utf8(values.name),
    $business_name: TypedValues.utf8(values.business_name),
    $business_type: TypedValues.utf8(values.business_type),
    $service: TypedValues.utf8(values.service),
    $channel: TypedValues.utf8(values.channel),
    $contact: TypedValues.utf8(values.contact),
    $message: TypedValues.utf8(values.message),
    $status: TypedValues.utf8("new"),
    $admin_notes: TypedValues.utf8(""),
    $consent_version: TypedValues.utf8(values.consent_version || CONSENT_VERSION),
    $consent_at: TypedValues.utf8(values.consent_at),
    $created_at: TypedValues.utf8(values.created_at),
    $updated_at: TypedValues.utf8(values.updated_at)
  };

  await driver.tableClient.withSession(session => session.executeQuery(query, params));
}


async function queryNative(text, parameters = {}) {
  const driver = await getDriver();
  return driver.queryClient.do({
    fn: async session => {
      const result = await session.execute({
        text,
        parameters
      });
      const { resultSets, opFinished } = result;
      const first = await resultSets.next();
      const rows = [];
      if (!first.done && first.value) {
        for await (const row of first.value.rows) rows.push(row);
      }
      await opFinished;
      return rows;
    }
  });
}

function adminPasswordSettings() {
  const value = String(process.env.ADMIN_PASSWORD_HASH || "");
  const parts = value.split(":");
  if (parts.length !== 3 || parts[0] !== "scrypt" || !/^[a-f0-9]{32,128}$/i.test(parts[1]) || !/^[a-f0-9]{64,256}$/i.test(parts[2])) {
    return null;
  }
  return {
    salt: Buffer.from(parts[1], "hex"),
    hash: Buffer.from(parts[2], "hex"),
    raw: value
  };
}

function verifyAdminPassword(password, settings) {
  if (typeof password !== "string" || password.length < 1 || password.length > 256) return false;
  const candidate = crypto.scryptSync(password, settings.salt, settings.hash.length, {
    N: 16384,
    r: 8,
    p: 1,
    maxmem: 64 * 1024 * 1024
  });
  return candidate.length === settings.hash.length && crypto.timingSafeEqual(candidate, settings.hash);
}

function getSessionSigningKey(settings) {
  return crypto.createHash("sha256")
    .update("TapeStudio admin session signing v1:")
    .update(settings.raw)
    .digest();
}

function createSessionToken(settings) {
  const tokenId = crypto.randomBytes(32).toString("hex");
  const signature = crypto.createHmac("sha256", getSessionSigningKey(settings))
    .update(tokenId)
    .digest("hex");
  return { token: tokenId + "." + signature, tokenId };
}

function parseBearerToken(headers) {
  const auth = getHeader(headers, "authorization");
  const match = /^Bearer ([a-f0-9]{64}\.[a-f0-9]{64})$/i.exec(auth);
  return match ? match[1] : "";
}

function hashSessionId(tokenId) {
  return crypto.createHash("sha256").update(tokenId).digest("hex");
}

function verifySessionSignature(token, settings) {
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [tokenId, signature] = parts;
  if (!/^[a-f0-9]{64}$/i.test(tokenId) || !/^[a-f0-9]{64}$/i.test(signature)) return null;
  const expected = crypto.createHmac("sha256", getSessionSigningKey(settings))
    .update(tokenId)
    .digest();
  const supplied = Buffer.from(signature, "hex");
  if (supplied.length !== expected.length || !crypto.timingSafeEqual(expected, supplied)) return null;
  return { tokenId, tokenHash: hashSessionId(tokenId) };
}

async function createAdminSession(settings) {
  const driver = await getDriver();
  await ensureSchema();
  const { token, tokenId } = createSessionToken(settings);
  const now = new Date();
  const expires = new Date(now.getTime() + SESSION_TTL_MS);
  const tokenHash = hashSessionId(tokenId);
  const query = [
    "DECLARE $token_hash AS Utf8;",
    "DECLARE $created_at AS Utf8;",
    "DECLARE $expires_at AS Utf8;",
    "UPSERT INTO admin_sessions (token_hash, created_at, expires_at)",
    "VALUES ($token_hash, $created_at, $expires_at);"
  ].join("\n");
  await driver.tableClient.withSession(session => session.executeQuery(query, {
    $token_hash: TypedValues.utf8(tokenHash),
    $created_at: TypedValues.utf8(now.toISOString()),
    $expires_at: TypedValues.utf8(expires.toISOString())
  }));
  return { token, expires_at: expires.toISOString() };
}

async function authenticateAdmin(headers) {
  const settings = adminPasswordSettings();
  if (!settings) return { unavailable: true };
  const token = parseBearerToken(headers);
  if (!token) return { session: null };
  const signed = verifySessionSignature(token, settings);
  if (!signed) return { session: null };

  await ensureSchema();
  const rows = await queryNative(
    "DECLARE $token_hash AS Utf8; SELECT expires_at FROM admin_sessions WHERE token_hash = $token_hash LIMIT 1;",
    { $token_hash: TypedValues.utf8(signed.tokenHash) }
  );
  if (!rows.length) return { session: null };

  const expiresAt = new Date(rows[0].expiresAt);
  if (!Number.isFinite(expiresAt.getTime()) || expiresAt.getTime() <= Date.now()) {
    await queryNative(
      "DECLARE $token_hash AS Utf8; DELETE FROM admin_sessions WHERE token_hash = $token_hash;",
      { $token_hash: TypedValues.utf8(signed.tokenHash) }
    );
    return { session: null };
  }
  return { session: signed };
}

function originAllowed(origin) {
  if (!origin) return false;
  return (process.env.ALLOWED_ORIGINS || "")
    .split(",")
    .map(value => value.trim())
    .filter(Boolean)
    .includes(origin);
}

async function checkLoginLimit(event) {
  const sourceIp = String(
    event && event.requestContext && (
      event.requestContext.identity?.sourceIp
      || event.requestContext.http?.sourceIp
    ) || "unknown"
  );
  const ipHash = crypto.createHash("sha256").update(sourceIp).digest("hex");
  const now = new Date();
  const cutoff = new Date(now.getTime() - LOGIN_WINDOW_MS);

  await ensureSchema();

  // Retain only the current sliding window for this hashed source IP.
  await queryNative(
    "DECLARE $ip_hash AS Utf8; DECLARE $cutoff AS Timestamp; DELETE FROM admin_login_attempt_events_v2 WHERE ip_hash = $ip_hash AND attempted_at < $cutoff;",
    {
      $ip_hash: TypedValues.utf8(ipHash),
      $cutoff: TypedValues.timestamp(cutoff)
    }
  );

  const countAttempts = async () => {
    const rows = await queryNative(
      "DECLARE $ip_hash AS Utf8; DECLARE $cutoff AS Timestamp; SELECT COUNT(*) AS total FROM admin_login_attempt_events_v2 WHERE ip_hash = $ip_hash AND attempted_at >= $cutoff;",
      {
        $ip_hash: TypedValues.utf8(ipHash),
        $cutoff: TypedValues.timestamp(cutoff)
      }
    );
    return Number(rows[0]?.total || 0);
  };

  const currentAttempts = await countAttempts();
  if (currentAttempts >= LOGIN_MAX_ATTEMPTS) return false;

  await queryNative(
    [
      "DECLARE $id AS Utf8;",
      "DECLARE $ip_hash AS Utf8;",
      "DECLARE $attempted_at AS Timestamp;",
      "INSERT INTO admin_login_attempt_events_v2 (id, ip_hash, attempted_at)",
      "VALUES ($id, $ip_hash, $attempted_at);"
    ].join("\n"),
    {
      $id: TypedValues.utf8(crypto.randomUUID()),
      $ip_hash: TypedValues.utf8(ipHash),
      $attempted_at: TypedValues.timestamp(now)
    }
  );

  // Re-read after the insert. A 24-hour table TTL automatically removes stale
  // events; the query-level filter enforces the 10-minute sliding window.
  return (await countAttempts()) <= LOGIN_MAX_ATTEMPTS;
}

async function checkPublicLeadLimit(event) {
  const sourceIp = String(
    event && event.requestContext && (
      event.requestContext.identity?.sourceIp
      || event.requestContext.http?.sourceIp
    ) || ""
  ).trim();
  if (!sourceIp) {
    throw new Error("Public request source IP is missing; refusing to bypass submission throttling.");
  }

  const ipHash = crypto.createHash("sha256").update(sourceIp).digest("hex");
  const now = new Date();
  const cutoff = new Date(now.getTime() - PUBLIC_LEAD_WINDOW_MS);
  await ensureSchema();

  await queryNative(
    "DECLARE $ip_hash AS Utf8; DECLARE $cutoff AS Timestamp; DELETE FROM public_lead_submission_events WHERE ip_hash = $ip_hash AND attempted_at < $cutoff;",
    { $ip_hash: TypedValues.utf8(ipHash), $cutoff: TypedValues.timestamp(cutoff) }
  );

  const countAttempts = async () => {
    const rows = await queryNative(
      "DECLARE $ip_hash AS Utf8; DECLARE $cutoff AS Timestamp; SELECT COUNT(*) AS total FROM public_lead_submission_events WHERE ip_hash = $ip_hash AND attempted_at >= $cutoff;",
      { $ip_hash: TypedValues.utf8(ipHash), $cutoff: TypedValues.timestamp(cutoff) }
    );
    return Number(rows[0]?.total || 0);
  };

  if (await countAttempts() >= PUBLIC_LEAD_MAX_ATTEMPTS) return false;

  await queryNative(
    [
      "DECLARE $id AS Utf8;",
      "DECLARE $ip_hash AS Utf8;",
      "DECLARE $attempted_at AS Timestamp;",
      "INSERT INTO public_lead_submission_events (id, ip_hash, attempted_at)",
      "VALUES ($id, $ip_hash, $attempted_at);"
    ].join("\n"),
    {
      $id: TypedValues.utf8(crypto.randomUUID()),
      $ip_hash: TypedValues.utf8(ipHash),
      $attempted_at: TypedValues.timestamp(now)
    }
  );

  return (await countAttempts()) <= PUBLIC_LEAD_MAX_ATTEMPTS;
}

function makeLeadCursor(lead) {
  const settings = adminPasswordSettings();
  if (!settings) throw new Error("Admin password settings are unavailable for cursor signing.");
  const payload = Buffer.from(JSON.stringify({
    createdAt: lead.createdAt,
    id: lead.id
  })).toString("base64url");
  const signature = crypto.createHmac("sha256", getSessionSigningKey(settings))
    .update(payload)
    .digest("base64url");
  return payload + "." + signature;
}

function parseLeadCursor(value) {
  if (!value) return null;
  if (typeof value !== "string" || value.length > 2048) {
    const error = new Error("Некорректный курсор списка заявок.");
    error.statusCode = 400;
    throw error;
  }
  const match = /^([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]{43})$/.exec(value);
  if (!match) {
    const error = new Error("Некорректный курсор списка заявок.");
    error.statusCode = 400;
    throw error;
  }

  const settings = adminPasswordSettings();
  if (!settings) throw new Error("Admin password settings are unavailable for cursor validation.");
  const expected = crypto.createHmac("sha256", getSessionSigningKey(settings))
    .update(match[1])
    .digest();
  const supplied = Buffer.from(match[2], "base64url");
  if (supplied.length !== expected.length || !crypto.timingSafeEqual(expected, supplied)) {
    const error = new Error("Курсор списка заявок недействителен.");
    error.statusCode = 400;
    throw error;
  }

  let payload;
  try {
    payload = JSON.parse(Buffer.from(match[1], "base64url").toString("utf8"));
  } catch {
    const error = new Error("Некорректный курсор списка заявок.");
    error.statusCode = 400;
    throw error;
  }

  if (typeof payload.createdAt !== "string"
    || !Number.isFinite(Date.parse(payload.createdAt))
    || typeof payload.id !== "string"
    || !/^[a-f0-9-]{36}$/i.test(payload.id)) {
    const error = new Error("Некорректный курсор списка заявок.");
    error.statusCode = 400;
    throw error;
  }
  return payload;
}

async function listAdminLeads(status, channel, search, cursor, pageSize = 100) {
  await ensureSchema();
  const safeLimit = Math.min(100, Math.max(1, Number.isInteger(pageSize) ? pageSize : 100));
  const parsedCursor = parseLeadCursor(cursor);
  const normalizedSearch = String(search || "")
    .trim()
    .normalize("NFC")
    .toLocaleLowerCase("ru-RU")
    .slice(0, 120);
  const query = [
    "DECLARE $status AS Utf8;",
    "DECLARE $channel AS Utf8;",
    "DECLARE $search AS Utf8;",
    "DECLARE $cursor_created_at AS Utf8;",
    "DECLARE $cursor_id AS Utf8;",
    "DECLARE $limit AS Uint64;",
    "SELECT id, name, business_name, business_type, service, channel, contact,",
    "message, status, admin_notes, consent_version, consent_at, created_at, updated_at",
    "FROM leads",
    'WHERE ($status = "" OR status = $status)',
    '  AND ($channel = "" OR channel = $channel)',
    '  AND ($search = "" OR',
    "    Unicode::Find(Unicode::ToLower(name), $search) IS NOT NULL OR",
    "    Unicode::Find(Unicode::ToLower(business_name), $search) IS NOT NULL OR",
    "    Unicode::Find(Unicode::ToLower(business_type), $search) IS NOT NULL OR",
    "    Unicode::Find(Unicode::ToLower(service), $search) IS NOT NULL OR",
    "    Unicode::Find(Unicode::ToLower(channel), $search) IS NOT NULL OR",
    "    Unicode::Find(Unicode::ToLower(contact), $search) IS NOT NULL OR",
    "    Unicode::Find(Unicode::ToLower(message), $search) IS NOT NULL)",
    '  AND ($cursor_created_at = "" OR created_at < $cursor_created_at OR (created_at = $cursor_created_at AND id < $cursor_id))',
    "ORDER BY created_at DESC, id DESC",
    "LIMIT $limit;"
  ].join("\n");
  const rows = await queryNative(query, {
    $status: TypedValues.utf8(status || ""),
    $channel: TypedValues.utf8(channel || ""),
    $search: TypedValues.utf8(normalizedSearch),
    $cursor_created_at: TypedValues.utf8(parsedCursor?.createdAt || ""),
    $cursor_id: TypedValues.utf8(parsedCursor?.id || ""),
    $limit: TypedValues.uint64(safeLimit + 1)
  });

  const hasMore = rows.length > safeLimit;
  const leads = hasMore ? rows.slice(0, safeLimit) : rows;
  return {
    leads,
    nextCursor: hasMore && leads.length ? makeLeadCursor(leads[leads.length - 1]) : null
  };
}

async function getAdminLeadStats() {
  await ensureSchema();
  const rows = await queryNative(
    "SELECT status, COUNT(*) AS total FROM leads GROUP BY status;"
  );
  const stats = {
    total: 0,
    new: 0,
    in_progress: 0,
    waiting: 0,
    done: 0,
    archived: 0
  };
  for (const row of rows) {
    if (Object.prototype.hasOwnProperty.call(stats, row.status) && row.status !== "total") {
      stats[row.status] = Number(row.total || 0);
      stats.total += stats[row.status];
    }
  }
  return stats;
}

async function updateAdminLead(id, status, notes) {
  await ensureSchema();
  const query = [
    "DECLARE $id AS Utf8;",
    "DECLARE $status AS Utf8;",
    "DECLARE $admin_notes AS Utf8;",
    "DECLARE $updated_at AS Utf8;",
    "UPDATE leads",
    "SET status = $status, admin_notes = $admin_notes, updated_at = $updated_at",
    "WHERE id = $id;"
  ].join("\n");
  await queryNative(query, {
    $id: TypedValues.utf8(id),
    $status: TypedValues.utf8(status),
    $admin_notes: TypedValues.utf8(notes),
    $updated_at: TypedValues.utf8(new Date().toISOString())
  });
}

async function readLeadById(id) {
  const query = [
    "DECLARE $id AS Utf8;",
    "SELECT id, name, business_name, business_type, service, channel, contact,",
    "message, status, admin_notes, consent_version, consent_at, created_at, updated_at",
    "FROM leads WHERE id = $id LIMIT 1;"
  ].join("\n");
  const rows = await queryNative(query, { $id: TypedValues.utf8(id) });
  return rows[0] || null;
}

async function deleteLeadById(id) {
  const driver = await getDriver();
  const query = [
    "DECLARE $id AS Utf8;",
    "DELETE FROM leads WHERE id = $id;"
  ].join("\n");
  await driver.tableClient.withSession(session => session.executeQuery(query, {
    $id: TypedValues.utf8(id)
  }));
}

async function deleteStaleStorageTestRecords() {
  const driver = await getDriver();
  const query = [
    "DECLARE $business_type AS Utf8;",
    "DECLARE $business_name AS Utf8;",
    "DELETE FROM leads",
    "WHERE business_type = $business_type AND business_name = $business_name;"
  ].join("\n");
  await driver.tableClient.withSession(session => session.executeQuery(query, {
    $business_type: TypedValues.utf8("internal-test"),
    $business_name: TypedValues.utf8("Synthetic internal test — no customer")
  }));
}

async function runStorageRoundTripTest() {
  const id = crypto.randomUUID();
  const secondId = crypto.randomUUID();
  const now = new Date();
  const nowIso = now.toISOString();
  const searchToken = "TSTEST-" + id.slice(0, 8).toUpperCase();
  const baseRecord = {
    name: "TapeStudio automated storage test " + searchToken,
    business_name: "Synthetic internal test — no customer",
    business_type: "internal-test",
    service: "storage-roundtrip",
    channel: "Telegram",
    contact: "not-a-real-contact",
    message: "Synthetic record. No customer data.",
    consent_version: "internal-test-no-personal-data",
    consent_at: nowIso,
    created_at: nowIso,
    updated_at: nowIso
  };
  const testRecord = { ...baseRecord, id };
  const secondRecordTime = new Date(now.getTime() + 1000).toISOString();
  const secondRecord = {
    ...baseRecord,
    id: secondId,
    name: baseRecord.name + " second page",
    contact: "not-a-real-contact-second",
    created_at: secondRecordTime,
    updated_at: secondRecordTime
  };

  let writePassed = false;
  let readPassed = false;
  let listPassed = false;
  let paginationPassed = false;
  let searchPassed = false;
  let statsPassed = false;
  let deletePassed = false;
  let updatePassed = false;
  let rereadPassed = false;
  let sessionCreatePassed = false;
  let sessionVerifyPassed = false;
  let sessionRevokePassed = false;
  let persistentRateLimitPassed = false;
  let publicLeadRateLimitPassed = false;
  const attemptedLeadIds = [];
  let sessionToken = "";
  let sessionTokenHash = "";
  let rateLimitIpHash = "";
  let publicLeadRateLimitIpHash = "";
  let stage = "ensure-schema";

  try {
    await ensureSchema();

    stage = "cleanup-stale-test-records";
    await deleteStaleStorageTestRecords();

    stage = "insert-lead";
    attemptedLeadIds.push(id);
    await insertLead(testRecord);
    attemptedLeadIds.push(secondId);
    await insertLead(secondRecord);
    writePassed = true;

    stage = "read-inserted-lead";
    const created = await readLeadById(id);
    if (!created) throw new Error("Inserted test record was not returned by YDB.");
    if (created.name !== testRecord.name || created.contact !== testRecord.contact
      || created.businessName !== testRecord.business_name
      || created.status !== "new"
      || created.consentVersion !== testRecord.consent_version) {
      throw new Error("Read-back did not match the inserted test record.");
    }
    readPassed = true;

    stage = "list-admin-leads";
    const firstPage = await listAdminLeads("", "Telegram", searchToken.toLocaleLowerCase("ru-RU"), "", 1);
    if (firstPage.leads.length !== 1 || !firstPage.nextCursor
      || firstPage.leads[0].id !== secondId) {
      throw new Error("First CRM page did not return the newest matching synthetic record and next cursor.");
    }
    listPassed = true;
    searchPassed = true;

    stage = "list-admin-leads-page-two";
    const secondPage = await listAdminLeads("", "Telegram", searchToken.toLocaleLowerCase("ru-RU"), firstPage.nextCursor, 1);
    if (secondPage.leads.length !== 1 || secondPage.nextCursor
      || secondPage.leads[0].id !== id
      || secondPage.leads[0].id === firstPage.leads[0].id) {
      throw new Error("Second CRM page did not return the remaining synthetic record exactly once.");
    }
    paginationPassed = true;

    stage = "admin-lead-global-stats";
    const stats = await getAdminLeadStats();
    if (!stats || stats.total < 2 || stats.new < 2) {
      throw new Error("Global CRM statistics did not include both new synthetic test records.");
    }
    statsPassed = true;

    stage = "update-lead";
    const note = "SELF-TEST " + id;
    await updateAdminLead(id, "in_progress", note);
    updatePassed = true;

    stage = "read-updated-lead";
    const updated = await readLeadById(id);
    if (!updated || updated.status !== "in_progress" || updated.adminNotes !== note) {
      throw new Error("Updated record did not persist the new status and note.");
    }
    rereadPassed = true;

    stage = "create-admin-session";
    const passwordSettings = adminPasswordSettings();
    if (!passwordSettings) {
      throw new Error("Admin password hash is not configured for the session self-test.");
    }
    const createdSession = await createAdminSession(passwordSettings);
    sessionToken = createdSession.token;
    const tokenId = sessionToken.split(".")[0];
    sessionTokenHash = hashSessionId(tokenId);
    sessionCreatePassed = true;

    stage = "verify-admin-session";
    const authenticated = await authenticateAdmin({
      Authorization: `Bearer ${sessionToken}`
    });
    if (!authenticated.session || authenticated.session.tokenHash !== sessionTokenHash) {
      throw new Error("New admin session did not authenticate against YDB.");
    }
    sessionVerifyPassed = true;

    stage = "delete-lead-through-authenticated-route";
    const deleteResponse = await exports.handler({
      httpMethod: "DELETE",
      path: "/admin/leads/" + id,
      headers: {
        Authorization: "Bearer " + sessionToken,
        Origin: "https://tapestudio-site-web-1491085172.website.yandexcloud.net"
      }
    });
    const deletePayload = JSON.parse(deleteResponse.body || "{}");
    if (deleteResponse.statusCode !== 200 || deletePayload.ok !== true || deletePayload.deleted !== true) {
      throw new Error("Authenticated DELETE route did not confirm successful removal of a synthetic lead.");
    }
    if (await readLeadById(id)) {
      throw new Error("Authenticated DELETE route returned success but the synthetic lead remained in YDB.");
    }
    deletePassed = true;

    stage = "revoke-admin-session";
    const driver = await getDriver();
    const revokeQuery = [
      "DECLARE $token_hash AS Utf8;",
      "DELETE FROM admin_sessions WHERE token_hash = $token_hash;"
    ].join("\n");
    await driver.tableClient.withSession(session => session.executeQuery(revokeQuery, {
      $token_hash: TypedValues.utf8(sessionTokenHash)
    }));
    const revokedSession = await authenticateAdmin({
      Authorization: `Bearer ${sessionToken}`
    });
    if (revokedSession.session) {
      throw new Error("Revoked admin session was still accepted.");
    }
    sessionRevokePassed = true;
    sessionToken = "";
    sessionTokenHash = "";

    stage = "persistent-login-rate-limit";
    const syntheticIp = "tapestudio-self-test-" + crypto.randomUUID();
    rateLimitIpHash = crypto.createHash("sha256").update(syntheticIp).digest("hex");
    const rateLimitEvent = {
      requestContext: { identity: { sourceIp: syntheticIp } }
    };
    for (let attempt = 1; attempt <= LOGIN_MAX_ATTEMPTS; attempt++) {
      const allowed = await checkLoginLimit(rateLimitEvent);
      if (!allowed) {
        throw new Error("Persistent login rate limit blocked before the configured threshold.");
      }
    }
    const blocked = await checkLoginLimit(rateLimitEvent);
    const stillBlocked = await checkLoginLimit(rateLimitEvent);
    if (blocked || stillBlocked) {
      throw new Error("Persistent login rate limit did not keep blocking attempts beyond the threshold.");
    }
    persistentRateLimitPassed = true;

    stage = "public-lead-submission-rate-limit";
    const syntheticPublicIp = "tapestudio-public-lead-self-test-" + crypto.randomUUID();
    publicLeadRateLimitIpHash = crypto.createHash("sha256").update(syntheticPublicIp).digest("hex");
    const publicRateLimitEvent = {
      requestContext: { identity: { sourceIp: syntheticPublicIp } }
    };
    for (let attempt = 1; attempt <= PUBLIC_LEAD_MAX_ATTEMPTS; attempt++) {
      const allowed = await checkPublicLeadLimit(publicRateLimitEvent);
      if (!allowed) {
        throw new Error("Public lead submission limiter blocked before the configured threshold.");
      }
    }
    const publicBlocked = await checkPublicLeadLimit(publicRateLimitEvent);
    const publicStillBlocked = await checkPublicLeadLimit(publicRateLimitEvent);
    if (publicBlocked || publicStillBlocked) {
      throw new Error("Public lead submission limiter did not block attempts beyond the configured threshold.");
    }
    publicLeadRateLimitPassed = true;

    return {
      ok: true,
      test_id: id,
      checks: {
        write: writePassed,
        read: readPassed,
        admin_list: listPassed,
        pagination: paginationPassed,
        search: searchPassed,
        global_stats: statsPassed,
        delete: deletePassed,
        update: updatePassed,
        reread: rereadPassed,
        session_create: sessionCreatePassed,
        session_verify: sessionVerifyPassed,
        session_revoke: sessionRevokePassed,
        persistent_login_rate_limit: persistentRateLimitPassed,
        public_lead_rate_limit: publicLeadRateLimitPassed
      },
      cleanup: "completed"
    };
  } catch (error) {
    error.storageSelfTestStage = stage;
    throw error;
  } finally {
    if (publicLeadRateLimitIpHash) {
      try {
        await queryNative(
          "DECLARE $ip_hash AS Utf8; DELETE FROM public_lead_submission_events WHERE ip_hash = $ip_hash;",
          { $ip_hash: TypedValues.utf8(publicLeadRateLimitIpHash) }
        );
        const remainingPublicAttempts = await queryNative(
          "DECLARE $ip_hash AS Utf8; SELECT id FROM public_lead_submission_events WHERE ip_hash = $ip_hash LIMIT 1;",
          { $ip_hash: TypedValues.utf8(publicLeadRateLimitIpHash) }
        );
        if (remainingPublicAttempts.length) {
          throw new Error("Synthetic public submission rate-limit rows remained after cleanup.");
        }
      } catch (error) {
        error.storageSelfTestStage = "cleanup-test-public-lead-rate-limit";
        throw error;
      }
    }
    if (rateLimitIpHash) {
      try {
        await queryNative(
          "DECLARE $ip_hash AS Utf8; DELETE FROM admin_login_attempt_events_v2 WHERE ip_hash = $ip_hash;",
          { $ip_hash: TypedValues.utf8(rateLimitIpHash) }
        );
        const remainingAttempts = await queryNative(
          "DECLARE $ip_hash AS Utf8; SELECT id FROM admin_login_attempt_events_v2 WHERE ip_hash = $ip_hash LIMIT 1;",
          { $ip_hash: TypedValues.utf8(rateLimitIpHash) }
        );
        if (remainingAttempts.length) {
          throw new Error("Synthetic login rate-limit row remained after cleanup.");
        }
      } catch (error) {
        error.storageSelfTestStage = "cleanup-test-rate-limit";
        throw error;
      }
    }
    if (sessionTokenHash) {
      try {
        const driver = await getDriver();
        const cleanupSessionQuery = [
          "DECLARE $token_hash AS Utf8;",
          "DELETE FROM admin_sessions WHERE token_hash = $token_hash;"
        ].join("\n");
        await driver.tableClient.withSession(session => session.executeQuery(cleanupSessionQuery, {
          $token_hash: TypedValues.utf8(sessionTokenHash)
        }));
      } catch (error) {
        error.storageSelfTestStage = "cleanup-test-session";
        throw error;
      }
    }
    for (const leadId of attemptedLeadIds) {
      try {
        stage = "cleanup-test-lead";
        await deleteLeadById(leadId);
        const remaining = await readLeadById(leadId);
        if (remaining) throw new Error("Synthetic self-test record remained in the leads table after cleanup.");
      } catch (error) {
        error.storageSelfTestStage = "cleanup-test-lead";
        throw error;
      }
    }
  }
}

exports.handler = async function handler(event) {
  const headers = event && event.headers ? event.headers : {};
  const origin = getHeader(headers, "origin");
  const method = String(
    event && (event.httpMethod || (event.requestContext && event.requestContext.http && event.requestContext.http.method)) || "GET"
  ).toUpperCase();
  const path = String(event && (event.path || event.rawPath) || "/").replace(/\/+$/, "") || "/";

  if (method === "OPTIONS") {
    return jsonResponse(204, {}, origin);
  }

  if (method === "GET" && path === "/health") {
    try {
      await getDriver();
      await ensureSchema();
      return jsonResponse(200, {
        ok: true,
        service: "tapestudio-leads-api",
        database: "connected"
      }, origin);
    } catch (error) {
      console.error("Health check failed:", error && error.message || "unknown error");
      return jsonResponse(503, {
        ok: false,
        service: "tapestudio-leads-api",
        error: "Database unavailable."
      }, origin);
    }
  }


  if (method === "POST" && path === "/internal/storage-self-test") {
    const expectedToken = String(process.env.INTERNAL_SELF_TEST_TOKEN || "");
    const suppliedToken = getHeader(headers, "x-tapestudio-self-test");
    const expected = Buffer.from(expectedToken);
    const supplied = Buffer.from(suppliedToken);
    const validToken = expected.length >= 32
      && supplied.length === expected.length
      && crypto.timingSafeEqual(expected, supplied);

    if (!validToken) {
      const headerNames = Object.keys(headers || {}).map(name => name.toLowerCase());
      const reason = expected.length < 32
        ? "server-token-not-configured"
        : supplied.length === 0
          ? "test-header-not-forwarded"
          : "test-token-mismatch";
      console.warn("Storage self-test authorization rejected:", {
        reason,
        method,
        path,
        configured: expected.length >= 32,
        receivedHeaderLength: supplied.length,
        headerPresent: headerNames.includes("x-tapestudio-self-test")
      });
      return jsonResponse(404, {
        ok: false,
        error: "Not found.",
        diagnostic: {
          reason,
          method,
          path,
          configured: expected.length >= 32,
          receivedHeaderLength: supplied.length,
          headerPresent: headerNames.includes("x-tapestudio-self-test"),
          expectedFingerprint: expected.length ? crypto.createHash("sha256").update(expected).digest("hex").slice(0, 16) : "",
          receivedFingerprint: supplied.length ? crypto.createHash("sha256").update(supplied).digest("hex").slice(0, 16) : ""
        }
      }, origin);
    }

    try {
      const result = await runStorageRoundTripTest();
      return jsonResponse(200, result, origin);
    } catch (error) {
      console.error("YDB storage round-trip self-test failed:", error && error.storageSelfTestStage || "unknown-stage", error && error.message || "unknown error");
      return jsonResponse(500, {
        ok: false,
        error: "YDB storage round-trip test failed.",
        stage: String(error && error.storageSelfTestStage || "unknown-stage"),
        diagnostic: String(error && error.message || "unknown error").slice(0, 800)
      }, origin);
    }
  }

  if (method === "POST" && path === "/leads") {
    if (process.env.PUBLIC_LEADS_ENABLED !== "true") {
      return jsonResponse(503, {
        ok: false,
        error: "Приём заявок временно отключён."
      }, origin);
    }
    try {
      if (!(await checkPublicLeadLimit(event))) {
        return jsonResponse(429, {
          ok: false,
          error: "Слишком много попыток отправки. Попробуйте позже."
        }, origin);
      }
      const input = readBody(event);
      const validation = validateLead(input);

      if (validation.bot) {
        return jsonResponse(202, { ok: true }, origin);
      }

      if (validation.error) {
        return jsonResponse(400, { ok: false, error: validation.error }, origin);
      }

      const now = new Date().toISOString();
      const id = crypto.randomUUID();

      await insertLead({
        ...validation.lead,
        id,
        consent_at: now,
        created_at: now,
        updated_at: now
      });

      return jsonResponse(201, {
        ok: true,
        id,
        message: "Заявка принята."
      }, origin);
    } catch (error) {
      const statusCode = Number(error && error.statusCode) || 500;
      if (statusCode >= 500) {
        console.error("Lead submission failed:", error && error.message || "unknown error");
      }
      return jsonResponse(statusCode, {
        ok: false,
        error: statusCode === 500
          ? "Не удалось принять заявку. Попробуйте позже."
          : error.message
      }, origin);
    }
  }

  if (path.startsWith("/admin") && !originAllowed(origin)) {
    return jsonResponse(403, { ok: false, error: "Origin not allowed." }, origin);
  }

  if (method === "POST" && path === "/admin/login") {
    try {
      const settings = adminPasswordSettings();
      if (!settings) {
        return jsonResponse(503, { ok: false, error: "Административный доступ ещё не настроен." }, origin);
      }
      if (!(await checkLoginLimit(event))) {
        return jsonResponse(429, { ok: false, error: "Слишком много попыток. Попробуйте позже." }, origin);
      }
      const input = readBody(event);
      if (!verifyAdminPassword(input.password, settings)) {
        return jsonResponse(401, { ok: false, error: "Неверный пароль." }, origin);
      }
      const session = await createAdminSession(settings);
      return jsonResponse(200, {
        ok: true,
        token: session.token,
        expires_at: session.expires_at
      }, origin);
    } catch (error) {
      console.error("Admin login failed:", error && error.message || "unknown error");
      return jsonResponse(500, { ok: false, error: "Не удалось выполнить вход." }, origin);
    }
  }

  if (path.startsWith("/admin/") && !adminPasswordSettings()) {
    return jsonResponse(503, { ok: false, error: "Административный доступ ещё не настроен." }, origin);
  }

  if (method === "GET" && path === "/admin/session") {
    try {
      const auth = await authenticateAdmin(headers);
      if (auth.unavailable) return jsonResponse(503, { ok: false, error: "Административный доступ ещё не настроен." }, origin);
      if (!auth.session) return jsonResponse(401, { ok: false, error: "Требуется вход." }, origin);
      return jsonResponse(200, { ok: true, authenticated: true }, origin);
    } catch (error) {
      console.error("Admin session check failed:", error && error.message || "unknown error");
      return jsonResponse(500, { ok: false, error: "Не удалось проверить сессию." }, origin);
    }
  }

  if (method === "POST" && path === "/admin/logout") {
    try {
      const auth = await authenticateAdmin(headers);
      if (auth.unavailable) return jsonResponse(503, { ok: false, error: "Административный доступ ещё не настроен." }, origin);
      if (!auth.session) return jsonResponse(401, { ok: false, error: "Требуется вход." }, origin);
      await queryNative(
        "DECLARE $token_hash AS Utf8; DELETE FROM admin_sessions WHERE token_hash = $token_hash;",
        { $token_hash: TypedValues.utf8(auth.session.tokenHash) }
      );
      return jsonResponse(200, { ok: true }, origin);
    } catch (error) {
      console.error("Admin logout failed:", error && error.message || "unknown error");
      return jsonResponse(500, { ok: false, error: "Не удалось завершить сессию." }, origin);
    }
  }

  if (method === "GET" && path === "/admin/leads") {
    try {
      const auth = await authenticateAdmin(headers);
      if (auth.unavailable) return jsonResponse(503, { ok: false, error: "Административный доступ ещё не настроен." }, origin);
      if (!auth.session) return jsonResponse(401, { ok: false, error: "Требуется вход." }, origin);
      const query = event.queryStringParameters || {};
      const requestedStatus = cleanString(query.status, 32);
      const requestedChannel = cleanString(query.channel, 20);
      const requestedSearch = cleanString(query.q, 120);
      const requestedCursor = cleanString(query.cursor, 2048);
      if (requestedStatus && !ALLOWED_STATUSES.has(requestedStatus)) {
        return jsonResponse(400, { ok: false, error: "Недопустимый статус." }, origin);
      }
      if (requestedChannel && !ALLOWED_CHANNELS.has(requestedChannel)) {
        return jsonResponse(400, { ok: false, error: "Недопустимый канал связи." }, origin);
      }
      const page = await listAdminLeads(
        requestedStatus,
        requestedChannel,
        requestedSearch,
        requestedCursor,
        100
      );
      const stats = await getAdminLeadStats();
      return jsonResponse(200, {
        ok: true,
        leads: page.leads,
        next_cursor: page.nextCursor,
        stats
      }, origin);
    } catch (error) {
      console.error("Admin lead list failed:", error && error.message || "unknown error");
      return jsonResponse(500, { ok: false, error: "Не удалось загрузить заявки." }, origin);
    }
  }

  const leadIdMatch = /^\/admin\/leads\/([a-f0-9-]{36})$/i.exec(path);
  if (method === "PATCH" && leadIdMatch) {
    try {
      const auth = await authenticateAdmin(headers);
      if (auth.unavailable) return jsonResponse(503, { ok: false, error: "Административный доступ ещё не настроен." }, origin);
      if (!auth.session) return jsonResponse(401, { ok: false, error: "Требуется вход." }, origin);
      const input = readBody(event);
      const status = cleanString(input.status, 32);
      const notes = cleanString(input.admin_notes, 2000);
      if (!ALLOWED_STATUSES.has(status)) {
        return jsonResponse(400, { ok: false, error: "Недопустимый статус." }, origin);
      }
      if (typeof input.admin_notes !== "string" || input.admin_notes.length > 2000) {
        return jsonResponse(400, { ok: false, error: "Заметка слишком длинная или имеет неверный формат." }, origin);
      }
      await updateAdminLead(leadIdMatch[1], status, notes);
      return jsonResponse(200, { ok: true }, origin);
    } catch (error) {
      console.error("Admin lead update failed:", error && error.message || "unknown error");
      return jsonResponse(500, { ok: false, error: "Не удалось сохранить изменения." }, origin);
    }
  }

  if (method === "DELETE" && leadIdMatch) {
    try {
      const auth = await authenticateAdmin(headers);
      if (auth.unavailable) return jsonResponse(503, { ok: false, error: "Административный доступ ещё не настроен." }, origin);
      if (!auth.session) return jsonResponse(401, { ok: false, error: "Требуется вход." }, origin);

      const existing = await readLeadById(leadIdMatch[1]);
      if (!existing) {
        return jsonResponse(404, { ok: false, error: "Заявка не найдена." }, origin);
      }

      await deleteLeadById(leadIdMatch[1]);
      const remaining = await readLeadById(leadIdMatch[1]);
      if (remaining) {
        throw new Error("Lead still exists in YDB after delete.");
      }
      return jsonResponse(200, { ok: true, deleted: true }, origin);
    } catch (error) {
      console.error("Admin lead deletion failed:", error && error.message || "unknown error");
      return jsonResponse(500, { ok: false, error: "Не удалось удалить заявку." }, origin);
    }
  }

  if (path.includes("storage-self-test")) {
    return jsonResponse(404, {
      ok: false,
      error: "Internal self-test route did not match.",
      diagnostic: { method, path }
    }, origin);
  }

  return jsonResponse(404, { ok: false, error: "Not found." }, origin);
};
