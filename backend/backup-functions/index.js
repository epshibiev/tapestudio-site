"use strict";

const crypto = require("node:crypto");
const zlib = require("node:zlib");
const {
  Driver,
  MetadataAuthService,
  Column,
  TableDescription,
  Types,
  TypedValues
} = require("ydb-sdk");

const LEAD_COLUMNS = [
  "id", "name", "business_name", "business_type", "service", "channel",
  "contact", "message", "status", "admin_notes", "consent_version",
  "consent_at", "created_at", "updated_at"
];
const LEADS_PREFIX = "backups/leads/";
const VERIFY_PREFIX = "backups/verification/";
const BACKUP_FORMAT = "tapestudio-leads-backup";
const BACKUP_VERSION = 2;
const RESTORE_TABLE = "leads_restore_verification";

class BackupTableDescription extends TableDescription {
  withTextColumns(names) {
    for (const name of names) {
      this.columns.push(new Column(name, Types.UTF8));
    }
    return this;
  }
}

function required(name) {
  const value = String(process.env[name] || "").trim();
  if (!value) throw new Error("Missing required configuration: " + name);
  return value;
}

function xmlDecode(value) {
  return String(value || "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}

function deriveEncryptionKey(secret) {
  if (typeof secret !== "string" || secret.length < 48) {
    throw new Error("Backup encryption secret is missing or too short.");
  }
  return crypto.createHash("sha256")
    .update("TapeStudio backup encryption v2\0", "utf8")
    .update(secret, "utf8")
    .digest();
}

async function getBackupSecret(iamToken) {
  const secretId = required("BACKUP_SECRET_ID");
  const versionId = required("BACKUP_SECRET_VERSION_ID");
  const url = new URL(
    "https://payload.lockbox.api.cloud.yandex.net/lockbox/v1/secrets/" +
    encodeURIComponent(secretId) + "/payload"
  );
  url.searchParams.set("versionId", versionId);
  const response = await fetch(url, {
    headers: { Authorization: "Bearer " + iamToken },
    signal: AbortSignal.timeout(15000)
  });
  if (!response.ok) {
    throw new Error("Could not retrieve the backup key from Yandex Lockbox: HTTP " + response.status);
  }
  const payload = await response.json();
  const entry = (payload.entries || []).find(item => item.key === "backup-key");
  const secret = entry && typeof entry.textValue === "string" ? entry.textValue : "";
  if (!secret) throw new Error("The Yandex Lockbox backup-key entry is missing.");
  return secret;
}

async function getDriver(databasePath) {
  const driver = new Driver({
    endpoint: required("YDB_ENDPOINT"),
    database: databasePath,
    authService: new MetadataAuthService()
  });
  const ready = await driver.ready(20000);
  if (!ready) {
    await driver.destroy();
    throw new Error("YDB driver did not become ready.");
  }
  return driver;
}

async function queryRows(driver, text, parameters = {}) {
  return driver.queryClient.do({
    fn: async session => {
      const result = await session.execute({ text, parameters });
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

async function readAllLeads() {
  const driver = await getDriver(required("PRODUCTION_DATABASE_PATH"));
  try {
    return await queryRows(driver, [
      "SELECT id, name, business_name, business_type, service, channel, contact,",
      "message, status, admin_notes, consent_version, consent_at, created_at, updated_at",
      "FROM leads ORDER BY created_at ASC, id ASC;"
    ].join("\n"));
  } finally {
    await driver.destroy();
  }
}

function syntheticRecord() {
  const now = new Date().toISOString();
  return {
    id: "verification-" + crypto.randomUUID(),
    name: "Synthetic restore verification",
    business_name: "Not a real customer",
    business_type: "test-only",
    service: "backup-restore-check",
    channel: "Email",
    contact: "restore-test@example.invalid",
    message: "Synthetic record. No customer data.",
    status: "new",
    admin_notes: "",
    consent_version: "test-only",
    consent_at: now,
    created_at: now,
    updated_at: now
  };
}

function encryptSnapshot(snapshot, key) {
  const plain = Buffer.from(JSON.stringify(snapshot), "utf8");
  const compressed = zlib.gzipSync(plain, { level: 9 });
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([cipher.update(compressed), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([Buffer.from("TSBKP2"), iv, tag, ciphertext]);
}

function decryptSnapshot(file, key) {
  const magic = Buffer.from("TSBKP2");
  if (file.length < magic.length + 12 + 16 || !file.subarray(0, magic.length).equals(magic)) {
    throw new Error("Backup object has an unknown or truncated format.");
  }
  const ivStart = magic.length;
  const tagStart = ivStart + 12;
  const dataStart = tagStart + 16;
  const decipher = crypto.createDecipheriv(
    "aes-256-gcm",
    key,
    file.subarray(ivStart, tagStart)
  );
  decipher.setAuthTag(file.subarray(tagStart, dataStart));
  const compressed = Buffer.concat([
    decipher.update(file.subarray(dataStart)),
    decipher.final()
  ]);
  return zlib.gunzipSync(compressed);
}

function objectUrl(bucket, key) {
  return "https://storage.yandexcloud.net/" + bucket + "/" +
    key.split("/").map(encodeURIComponent).join("/");
}

async function storageRequest(url, method, iamToken, body) {
  const response = await fetch(url, {
    method,
    headers: {
      Authorization: "Bearer " + iamToken,
      ...(body ? { "Content-Type": "application/octet-stream" } : {})
    },
    ...(body ? { body } : {}),
    signal: AbortSignal.timeout(60000)
  });
  if (!response.ok) {
    const detail = (await response.text()).slice(0, 250);
    throw new Error("Yandex Object Storage " + method + " failed: HTTP " +
      response.status + (detail ? " " + detail : ""));
  }
  return response;
}

function makeObjectKey(prefix, createdAt) {
  const datePath = createdAt.slice(0, 10).replace(/-/g, "/");
  const timestamp = createdAt.replace(/[:.]/g, "-");
  return prefix + datePath + "/leads-" + timestamp + ".json.gz.enc";
}

async function uploadAndVerify(snapshot, prefix, iamToken, key) {
  const encrypted = encryptSnapshot(snapshot, key);
  const localPlaintext = decryptSnapshot(encrypted, key);
  if (localPlaintext.toString("utf8") !== JSON.stringify(snapshot)) {
    throw new Error("Local backup encryption round-trip failed.");
  }

  const createdAt = snapshot.createdAt;
  const objectKey = makeObjectKey(prefix, createdAt);
  const bucket = required("BACKUP_BUCKET");
  const url = objectUrl(bucket, objectKey);

  const upload = await fetch(url, {
    method: "PUT",
    headers: {
      Authorization: "Bearer " + iamToken,
      "Content-Type": "application/octet-stream",
      "Cache-Control": "no-store"
    },
    body: encrypted,
    signal: AbortSignal.timeout(60000)
  });
  if (!upload.ok) {
    throw new Error("Encrypted backup upload failed: HTTP " + upload.status);
  }

  const downloadedResponse = await storageRequest(url, "GET", iamToken);
  const downloaded = Buffer.from(await downloadedResponse.arrayBuffer());
  if (!downloaded.equals(encrypted)) {
    throw new Error("Uploaded backup differs from the original encrypted bytes.");
  }

  const remoteSnapshot = JSON.parse(decryptSnapshot(downloaded, key).toString("utf8"));
  if (remoteSnapshot.format !== BACKUP_FORMAT
    || remoteSnapshot.version !== BACKUP_VERSION
    || remoteSnapshot.recordCount !== snapshot.records.length
    || remoteSnapshot.records.length !== snapshot.records.length) {
    throw new Error("Downloaded backup failed its integrity or record-count check.");
  }

  return { objectKey, encryptedBytes: encrypted.length };
}

async function parseInput(event) {
  if (!event || typeof event !== "object") return {};
  if (typeof event.body === "string") {
    try { return JSON.parse(event.body); } catch { return {}; }
  }
  if (event.body && typeof event.body === "object") return event.body;
  return event;
}

exports.backupHandler = async function backupHandler(event, context) {
  const iamToken = context && context.token && context.token.access_token;
  if (!iamToken) throw new Error("Yandex Cloud runtime IAM token is unavailable.");

  const input = await parseInput(event);
  const verificationMode = input.mode === "verification";
  const createdAt = new Date().toISOString();
  const records = verificationMode ? [syntheticRecord()] : await readAllLeads();

  const snapshot = {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    database: "tapestudio-leads",
    createdAt,
    recordCount: records.length,
    records
  };
  const secret = await getBackupSecret(iamToken);
  const key = deriveEncryptionKey(secret);
  const objectKey = await uploadAndVerify(
    snapshot,
    verificationMode ? VERIFY_PREFIX : LEADS_PREFIX,
    iamToken,
    key
  );

  console.log(
    "BACKUP_OK mode=" + (verificationMode ? "verification" : "production") +
    " records=" + records.length +
    " bytes=" + objectKey.encryptedBytes +
    " object=" + objectKey.objectKey
  );

  return {
    statusCode: 200,
    headers: { "Content-Type": "application/json" },
    isBase64Encoded: false,
    body: JSON.stringify({
      success: true,
      mode: verificationMode ? "verification" : "production",
      recordCount: records.length,
      objectKey: objectKey.objectKey,
      encryptedBytes: objectKey.encryptedBytes
    })
  };
};

function toCamel(snake) {
  return snake.replace(/_([a-z])/g, (_, letter) => letter.toUpperCase());
}

function normalizeRecord(record) {
  if (!record || typeof record !== "object" || Array.isArray(record)) {
    throw new Error("Backup contains a record with an invalid shape.");
  }
  const output = {};
  for (const column of LEAD_COLUMNS) {
    const value = Object.prototype.hasOwnProperty.call(record, column)
      ? record[column]
      : record[toCamel(column)];
    if (value === undefined || value === null) output[column] = "";
    else if (typeof value === "string") output[column] = value;
    else if (typeof value === "number" || typeof value === "boolean") output[column] = String(value);
    else throw new Error("Backup contains an invalid field type.");
  }
  if (!output.id) throw new Error("Backup record is missing its identifier.");
  return output;
}

function readSnapshot(plaintext) {
  const snapshot = JSON.parse(plaintext.toString("utf8"));
  if (snapshot.format !== BACKUP_FORMAT
    || snapshot.version !== BACKUP_VERSION
    || !Array.isArray(snapshot.records)
    || !Number.isSafeInteger(snapshot.recordCount)
    || snapshot.recordCount !== snapshot.records.length) {
    throw new Error("Backup snapshot format or record count is invalid.");
  }

  const records = snapshot.records.map(normalizeRecord);
  const ids = new Set();
  for (const row of records) {
    if (ids.has(row.id)) throw new Error("Backup contains duplicate record identifiers.");
    ids.add(row.id);
  }
  return records;
}

async function createRestoreTable(driver) {
  await driver.tableClient.withSession(async session => {
    try {
      await session.dropTable(RESTORE_TABLE);
    } catch (error) {
      const message = String(error && error.message || error);
      if (!/not found|does not exist|path not exist|scheme[_ ]error/i.test(message)) {
        throw error;
      }
    }

    await session.createTable(
      RESTORE_TABLE,
      new BackupTableDescription()
        .withTextColumns(LEAD_COLUMNS)
        .withPrimaryKey("id")
    );
  });
}

async function upsertRows(driver, rows) {
  const query = [
    "DECLARE $id AS Utf8;",
    "DECLARE $name AS Utf8;",
    "DECLARE $business_name AS Utf8;",
    "DECLARE $business_type AS Utf8;",
    "DECLARE $service AS Utf8;",
    "DECLARE $channel AS Utf8;",
    "DECLARE $contact AS Utf8;",
    "DECLARE $message AS Utf8;",
    "DECLARE $status AS Utf8;",
    "DECLARE $admin_notes AS Utf8;",
    "DECLARE $consent_version AS Utf8;",
    "DECLARE $consent_at AS Utf8;",
    "DECLARE $created_at AS Utf8;",
    "DECLARE $updated_at AS Utf8;",
    "UPSERT INTO " + RESTORE_TABLE + " (",
    LEAD_COLUMNS.join(", "),
    ") VALUES (",
    LEAD_COLUMNS.map(column => "$" + column).join(", "),
    ");"
  ].join("\n");

  for (const row of rows) {
    const parameters = {};
    for (const column of LEAD_COLUMNS) {
      parameters["$" + column] = TypedValues.utf8(row[column]);
    }
    await driver.tableClient.withSession(session => session.executeQuery(query, parameters));
  }
}

async function readRestoreRows(driver) {
  return queryRows(driver, [
    "SELECT " + LEAD_COLUMNS.join(", "),
    "FROM " + RESTORE_TABLE + " ORDER BY id ASC;"
  ].join("\n"));
}

function rowsMatch(expected, actual) {
  if (expected.length !== actual.length) return false;
  const expectedById = new Map(expected.map(row => [row.id, row]));
  for (const source of actual) {
    const row = normalizeRecord(source);
    const expectedRow = expectedById.get(row.id);
    if (!expectedRow) return false;
    for (const column of LEAD_COLUMNS) {
      if (row[column] !== expectedRow[column]) return false;
    }
  }
  return true;
}

exports.restoreHandler = async function restoreHandler(event, context) {
  const iamToken = context && context.token && context.token.access_token;
  if (!iamToken) throw new Error("Yandex Cloud runtime IAM token is unavailable.");

  const input = await parseInput(event);
  const objectKey = String(input.objectKey || "");
  if (!objectKey.startsWith(LEADS_PREFIX) && !objectKey.startsWith(VERIFY_PREFIX)) {
    throw new Error("Restore verification accepts only TapeStudio backup prefixes.");
  }
  if (!objectKey.endsWith(".json.gz.enc") || objectKey.includes("..")) {
    throw new Error("Backup object key is invalid.");
  }

  const secret = await getBackupSecret(iamToken);
  const key = deriveEncryptionKey(secret);
  const url = objectUrl(required("BACKUP_BUCKET"), objectKey);
  const response = await storageRequest(url, "GET", iamToken);
  const encrypted = Buffer.from(await response.arrayBuffer());
  const plaintext = decryptSnapshot(encrypted, key);
  const expected = readSnapshot(plaintext);

  const driver = await getDriver(required("RESTORE_DATABASE_PATH"));
  let tableCreated = false;
  try {
    await createRestoreTable(driver);
    tableCreated = true;

    await upsertRows(driver, expected);
    const restored = await readRestoreRows(driver);
    if (!rowsMatch(expected, restored)) {
      throw new Error("Restored record count or one or more field values do not match the source backup.");
    }

    const probe = syntheticRecord();
    await upsertRows(driver, [probe]);
    const afterProbe = await readRestoreRows(driver);
    if (!rowsMatch([...expected, probe], afterProbe)) {
      throw new Error("Synthetic post-restore read/write verification failed.");
    }

    await driver.tableClient.withSession(session => session.dropTable(RESTORE_TABLE));
    tableCreated = false;

    console.log(
      "RESTORE_OK records=" + expected.length +
      " fields_per_record=" + LEAD_COLUMNS.length +
      " synthetic_write_read=true table_removed=true"
    );

    return {
      statusCode: 200,
      headers: { "Content-Type": "application/json" },
      isBase64Encoded: false,
      body: JSON.stringify({
        success: true,
        objectKey,
        restoredRecords: expected.length,
        verifiedFieldsPerRecord: LEAD_COLUMNS.length,
        syntheticWriteRead: true,
        temporaryTableRemoved: true
      })
    };
  } finally {
    if (tableCreated) {
      try {
        await driver.tableClient.withSession(session => session.dropTable(RESTORE_TABLE));
      } catch (_) {}
    }
    await driver.destroy();
  }
};
