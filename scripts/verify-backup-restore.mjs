import crypto from "node:crypto";
import zlib from "node:zlib";
import { Driver } from "@ydbjs/core";
import { query } from "@ydbjs/query";

const BUCKET = process.env.YC_BUCKET_NAME || "tapestudio-assets-1491085172";
const IAM_TOKEN = String(process.env.YC_IAM_TOKEN || "");
const SECRET = String(process.env.TAPESTUDIO_BACKUP_ENCRYPTION_KEY || "").trim();
const DB_CONNECTION = "grpc://127.0.0.1:2136/local";
const PREFIX = "backups/leads/";
const TABLE = "leads_restore_verification";
const BATCH_SIZE = 200;

const COLUMNS = [
  "id", "name", "business_name", "business_type", "service", "channel",
  "contact", "message", "status", "admin_notes", "consent_version",
  "consent_at", "created_at", "updated_at"
];

function fail(message) {
  throw new Error(message);
}

function xmlDecode(value) {
  return String(value || "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}

async function objectStorageRequest(url) {
  const response = await fetch(url, {
    headers: { Authorization: "Bearer " + IAM_TOKEN },
    signal: AbortSignal.timeout(60000)
  });
  if (!response.ok) {
    const detail = (await response.text()).slice(0, 300);
    fail("Object Storage GET failed with HTTP " + response.status + (detail ? ": " + detail : ""));
  }
  return response;
}

async function findLatestBackup() {
  let continuationToken = "";
  let pages = 0;
  const objects = [];

  do {
    const url = new URL("https://storage.yandexcloud.net/" + BUCKET);
    url.searchParams.set("list-type", "2");
    url.searchParams.set("prefix", PREFIX);
    if (continuationToken) url.searchParams.set("continuation-token", continuationToken);

    const xml = await (await objectStorageRequest(url.toString())).text();
    for (const match of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
      const entry = match[1];
      const keyMatch = entry.match(/<Key>([\s\S]*?)<\/Key>/);
      const timeMatch = entry.match(/<LastModified>([\s\S]*?)<\/LastModified>/);
      if (!keyMatch || !timeMatch) continue;

      const key = xmlDecode(keyMatch[1]);
      const modifiedAt = Date.parse(xmlDecode(timeMatch[1]));
      if (key.startsWith(PREFIX) && Number.isFinite(modifiedAt) && key.endsWith(".json.gz.enc")) {
        objects.push({ key, modifiedAt });
      }
    }

    const truncated = /<IsTruncated>\s*true\s*<\/IsTruncated>/i.test(xml);
    const next = xml.match(/<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/);
    continuationToken = truncated && next ? xmlDecode(next[1]) : "";
    pages += 1;
    if (pages > 20) fail("Backup listing exceeded 20 pages.");
  } while (continuationToken);

  objects.sort((a, b) => b.modifiedAt - a.modifiedAt);
  if (!objects.length) fail("No encrypted backup objects were found in the private bucket.");
  return objects[0];
}

function decryptBackup(file) {
  const magic = Buffer.from("TSBKP1");
  if (file.length < magic.length + 12 + 16 || !file.subarray(0, magic.length).equals(magic)) {
    fail("Backup object has an unknown or truncated format.");
  }

  const ivStart = magic.length;
  const tagStart = ivStart + 12;
  const dataStart = tagStart + 16;
  const iv = file.subarray(ivStart, tagStart);
  const tag = file.subarray(tagStart, dataStart);
  const ciphertext = file.subarray(dataStart);

  const decipher = crypto.createDecipheriv("aes-256-gcm", Buffer.from(SECRET, "hex"), iv);
  decipher.setAuthTag(tag);
  const compressed = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return zlib.gunzipSync(compressed);
}

function toCamel(snake) {
  return snake.replace(/_([a-z])/g, (_, letter) => letter.toUpperCase());
}

function normalizeRecord(record) {
  if (!record || typeof record !== "object" || Array.isArray(record)) {
    fail("A backup record is not a JSON object.");
  }

  const normalized = {};
  for (const column of COLUMNS) {
    const camel = toCamel(column);
    const value = Object.prototype.hasOwnProperty.call(record, column)
      ? record[column]
      : record[camel];

    if (value == null) {
      normalized[column] = "";
    } else if (typeof value === "string") {
      normalized[column] = value;
    } else if (typeof value === "number" || typeof value === "boolean") {
      normalized[column] = String(value);
    } else {
      fail("Backup contains an invalid value type in a record field.");
    }
  }

  if (!normalized.id) fail("A backup record is missing its id.");
  return normalized;
}

function readExpectedSnapshot(plaintext) {
  let snapshot;
  try {
    snapshot = JSON.parse(plaintext.toString("utf8"));
  } catch {
    fail("Decrypted backup is not valid JSON.");
  }

  if (snapshot.format !== "tapestudio-leads-backup"
    || snapshot.version !== 1
    || !Array.isArray(snapshot.records)
    || !Number.isSafeInteger(snapshot.recordCount)
    || snapshot.recordCount < 0
    || snapshot.recordCount !== snapshot.records.length) {
    fail("Decrypted backup does not match the supported TapeStudio snapshot format.");
  }

  const records = snapshot.records.map(normalizeRecord);
  const ids = new Set();
  for (const record of records) {
    if (ids.has(record.id)) fail("Backup contains duplicate record identifiers.");
    ids.add(record.id);
  }

  return { snapshot, records };
}

function rowsEqual(expected, actual) {
  if (expected.length !== actual.length) return false;

  const expectedById = new Map(expected.map(row => [row.id, row]));
  for (const row of actual) {
    const normalized = {};
    for (const column of COLUMNS) {
      const value = row[column];
      normalized[column] = value == null ? "" : String(value);
    }

    const source = expectedById.get(normalized.id);
    if (!source) return false;
    for (const column of COLUMNS) {
      if (normalized[column] !== source[column]) return false;
    }
  }
  return true;
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function waitForLocalDatabase(sql) {
  let lastError;
  for (let attempt = 0; attempt < 30; attempt++) {
    try {
      const [rows] = await sql`SELECT 1 AS ready`;
      if (Number(rows?.[0]?.ready) === 1) return;
      lastError = new Error("YDB readiness query returned an unexpected result.");
    } catch (error) {
      lastError = error;
    }
    await sleep(1000);
  }
  fail("Local YDB accepted TCP but did not become query-ready: " + (lastError?.message || "unknown error"));
}

async function upsertRows(sql, rows) {
  for (const row of rows) {
    await sql`
      UPSERT INTO leads_restore_verification (
        id, name, business_name, business_type, service, channel, contact,
        message, status, admin_notes, consent_version, consent_at,
        created_at, updated_at
      )
      VALUES (
        ${row.id}, ${row.name}, ${row.business_name}, ${row.business_type},
        ${row.service}, ${row.channel}, ${row.contact}, ${row.message},
        ${row.status}, ${row.admin_notes}, ${row.consent_version},
        ${row.consent_at}, ${row.created_at}, ${row.updated_at}
      )
    `;
  }
}
async function readAllRows(sql) {
  const [rows] = await sql`
    SELECT
      id, name, business_name, business_type, service, channel, contact,
      message, status, admin_notes, consent_version, consent_at,
      created_at, updated_at
    FROM leads_restore_verification
    ORDER BY id ASC
  `;
  return rows || [];
}

function makeSyntheticRecord() {
  const timestamp = new Date().toISOString();
  return {
    id: "restore-check-" + crypto.randomUUID(),
    name: "Synthetic restore verification",
    business_name: "Not a real customer",
    business_type: "test-only",
    service: "restore-verification",
    channel: "email",
    contact: "restore-test@example.invalid",
    message: "Synthetic payload with apostrophe O'Brien, newline\nand UTF-8 symbol 🔐.",
    status: "new",
    admin_notes: "",
    consent_version: "test-only",
    consent_at: timestamp,
    created_at: timestamp,
    updated_at: timestamp
  };
}

async function main() {
  if (!IAM_TOKEN) fail("YC_IAM_TOKEN is missing.");
  if (!/^[a-f0-9]{64}$/i.test(SECRET)) {
    fail("TAPESTUDIO_BACKUP_ENCRYPTION_KEY must be exactly 64 hexadecimal characters.");
  }

  const latest = await findLatestBackup();
  const encodedKey = latest.key.split("/").map(encodeURIComponent).join("/");
  const objectUrl = "https://storage.yandexcloud.net/" + BUCKET + "/" + encodedKey;
  const encryptedFile = Buffer.from(await (await objectStorageRequest(objectUrl)).arrayBuffer());
  const plaintext = decryptBackup(encryptedFile);
  const { snapshot, records } = readExpectedSnapshot(plaintext);

  console.log("PASS: latest encrypted backup located and authenticated with AES-256-GCM.");
  console.log("Backup object: " + latest.key);
  console.log("Backup timestamp: " + new Date(latest.modifiedAt).toISOString());
  console.log("Backup records to restore: " + records.length + ".");

  const driver = new Driver(DB_CONNECTION);
  let tableCreated = false;

  try {
    await driver.ready();
    const sql = query(driver);
    await waitForLocalDatabase(sql);
    console.log("PASS: disposable local YDB database is query-ready.");

    await sql`
      CREATE TABLE leads_restore_verification (
        id Utf8 NOT NULL,
        name Utf8 NOT NULL,
        business_name Utf8 NOT NULL,
        business_type Utf8 NOT NULL,
        service Utf8 NOT NULL,
        channel Utf8 NOT NULL,
        contact Utf8 NOT NULL,
        message Utf8 NOT NULL,
        status Utf8 NOT NULL,
        admin_notes Utf8 NOT NULL,
        consent_version Utf8 NOT NULL,
        consent_at Utf8 NOT NULL,
        created_at Utf8 NOT NULL,
        updated_at Utf8 NOT NULL,
        PRIMARY KEY (id)
      )
    `;
    tableCreated = true;

    await upsertRows(sql, records);
    const restoredBackupRows = await readAllRows(sql);
    if (!rowsEqual(records, restoredBackupRows)) {
      fail("Restored backup records differ from the decrypted source snapshot.");
    }
    console.log("PASS: actual encrypted backup restored into an isolated YDB test table.");
    console.log("PASS: restored backup row count and every stored field match the source snapshot.");

    const synthetic = makeSyntheticRecord();
    await upsertRows(sql, [synthetic]);
    const allRows = await readAllRows(sql);
    const expectedWithSynthetic = [...records, synthetic];
    if (!rowsEqual(expectedWithSynthetic, allRows)) {
      fail("Synthetic write/read verification failed after restoring the backup.");
    }
    console.log("PASS: synthetic test record was written and read back with exact field values.");
    console.log("PASS: total restored/test rows verified: " + allRows.length + ".");

    await sql`DROP TABLE leads_restore_verification`;
    tableCreated = false;
    console.log("PASS: isolated restore table was dropped; no test data was retained.");
    console.log("RESTORE VERIFICATION: SUCCESS.");
  } finally {
    if (tableCreated) {
      try {
        const sql = query(driver);
        await sql`DROP TABLE leads_restore_verification`;
      } catch {
        // The entire local YDB container is ephemeral and is stopped by the workflow.
      }
    }
    await driver.close();
  }

  if (snapshot.recordCount !== records.length) {
    fail("Snapshot record count changed during verification.");
  }
}

main().catch(error => {
  console.error("TapeStudio restore verification failed:", error && error.message || "unknown error");
  process.exitCode = 1;
});
