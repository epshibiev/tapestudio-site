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
const CONSENT_VERSION = "privacy-draft-0.1";
const MAX_BODY_BYTES = 8 * 1024;
const ALLOWED_CHANNELS = new Set(["WhatsApp", "Telegram", "Телефон", "Email"]);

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
    headers["Access-Control-Allow-Methods"] = "GET, POST, OPTIONS";
    headers["Access-Control-Allow-Headers"] = "Content-Type";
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
    $consent_version: TypedValues.utf8(CONSENT_VERSION),
    $consent_at: TypedValues.utf8(values.consent_at),
    $created_at: TypedValues.utf8(values.created_at),
    $updated_at: TypedValues.utf8(values.updated_at)
  };

  await driver.tableClient.withSession(session => session.executeQuery(query, params));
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

  if (method === "POST" && path === "/leads") {
    try {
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

  return jsonResponse(404, { ok: false, error: "Not found." }, origin);
};
