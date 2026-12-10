"use strict";

const crypto = require("node:crypto");
const zlib = require("node:zlib");
const { Driver, TokenAuthService } = require("ydb-sdk");

const KEY_PREFIX = "backups/leads/";
const RETENTION_DAYS = 30;

function required(name) {
  const value = String(process.env[name] || "");
  if (!value) throw new Error("Required environment variable is missing: " + name);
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

async function fetchObject(url, method, token, body) {
  const response = await fetch(url, {
    method,
    headers: {
      Authorization: "Bearer " + token,
      ...(body ? { "Content-Type": "application/octet-stream" } : {})
    },
    ...(body ? { body } : {}),
    signal: AbortSignal.timeout(30000)
  });
  return response;
}

function decryptBackup(file, key) {
  const magic = Buffer.from("TSBKP1");
  if (file.length < magic.length + 12 + 16 || !file.subarray(0, magic.length).equals(magic)) {
    throw new Error("Backup object has an unknown or truncated format.");
  }
  const ivStart = magic.length;
  const tagStart = ivStart + 12;
  const dataStart = tagStart + 16;
  const iv = file.subarray(ivStart, tagStart);
  const tag = file.subarray(tagStart, dataStart);
  const ciphertext = file.subarray(dataStart);
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  const compressed = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return zlib.gunzipSync(compressed);
}

async function readAllLeads(iamToken) {
  const driver = new Driver({
    endpoint: required("YC_DATABASE_ENDPOINT"),
    database: required("YC_DATABASE_PATH"),
    authService: new TokenAuthService(iamToken)
  });

  try {
    const ready = await driver.ready(15000);
    if (!ready) throw new Error("YDB driver did not become ready within 15 seconds.");

    const rows = await driver.queryClient.do({
      fn: async session => {
        const result = await session.execute({
          text: [
            "SELECT id, name, business_name, business_type, service, channel, contact,",
            "message, status, admin_notes, consent_version, consent_at, created_at, updated_at",
            "FROM leads ORDER BY created_at ASC, id ASC;"
          ].join("\n"),
          parameters: {}
        });
        const { resultSets, opFinished } = result;
        const first = await resultSets.next();
        const items = [];
        if (!first.done && first.value) {
          for await (const row of first.value.rows) items.push(row);
        }
        await opFinished;
        return items;
      }
    });
    return rows;
  } finally {
    await driver.destroy();
  }
}

async function pruneOldBackups(bucket, iamToken) {
  const cutoff = Date.now() - RETENTION_DAYS * 24 * 60 * 60 * 1000;
  let continuationToken = "";
  let deleted = 0;
  let pages = 0;

  do {
    const url = new URL("https://storage.yandexcloud.net/" + bucket);
    url.searchParams.set("list-type", "2");
    url.searchParams.set("prefix", KEY_PREFIX);
    if (continuationToken) url.searchParams.set("continuation-token", continuationToken);

    const listResponse = await fetchObject(url.toString(), "GET", iamToken);
    const xml = await listResponse.text();
    if (!listResponse.ok) {
      throw new Error("Object Storage backup listing failed: HTTP " + listResponse.status);
    }

    const contents = [...xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)];
    for (const match of contents) {
      const entry = match[1];
      const keyMatch = entry.match(/<Key>([\s\S]*?)<\/Key>/);
      const timeMatch = entry.match(/<LastModified>([\s\S]*?)<\/LastModified>/);
      if (!keyMatch || !timeMatch) continue;
      const objectKey = xmlDecode(keyMatch[1]);
      const modifiedAt = Date.parse(xmlDecode(timeMatch[1]));
      if (!objectKey.startsWith(KEY_PREFIX) || !Number.isFinite(modifiedAt) || modifiedAt >= cutoff) continue;

      const deleteUrl = "https://storage.yandexcloud.net/" + bucket + "/" + objectKey.split("/").map(encodeURIComponent).join("/");
      const deletion = await fetchObject(deleteUrl, "DELETE", iamToken);
      if (!deletion.ok && deletion.status !== 204) {
        throw new Error("Could not remove expired backup object: HTTP " + deletion.status);
      }
      deleted += 1;
    }

    const truncated = /<IsTruncated>true<\/IsTruncated>/.test(xml);
    const next = xml.match(/<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/);
    continuationToken = truncated && next ? xmlDecode(next[1]) : "";
    pages += 1;
    if (pages > 20) throw new Error("Backup retention scan exceeded 20 pages.");
  } while (continuationToken);

  return deleted;
}

async function main() {
  const secret = required("TAPESTUDIO_BACKUP_ENCRYPTION_KEY").trim();
  if (!/^[a-f0-9]{64}$/i.test(secret)) {
    throw new Error("TAPESTUDIO_BACKUP_ENCRYPTION_KEY must be exactly 64 hexadecimal characters (32 bytes).");
  }
  const key = Buffer.from(secret, "hex");
  const iamToken = required("YC_IAM_TOKEN");
  const bucket = required("YC_BUCKET_NAME");
  const createdAt = new Date();
  const createdAtIso = createdAt.toISOString();

  const leads = await readAllLeads(iamToken);
  const snapshot = {
    format: "tapestudio-leads-backup",
    version: 1,
    database: "tapestudio-leads",
    createdAt: createdAtIso,
    recordCount: leads.length,
    records: leads
  };

  const plaintext = Buffer.from(JSON.stringify(snapshot), "utf8");
  const compressed = zlib.gzipSync(plaintext, { level: 9 });
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([cipher.update(compressed), cipher.final()]);
  const tag = cipher.getAuthTag();
  const encryptedFile = Buffer.concat([Buffer.from("TSBKP1"), iv, tag, ciphertext]);

  // Validate encryption and compression before writing anything to cloud storage.
  const verifiedPlaintext = decryptBackup(encryptedFile, key);
  if (!verifiedPlaintext.equals(plaintext)) throw new Error("Local backup encryption verification failed.");

  const datePath = createdAtIso.slice(0, 10).replace(/-/g, "/");
  const fileTimestamp = createdAtIso.replace(/[:.]/g, "-");
  const objectKey = KEY_PREFIX + datePath + "/leads-" + fileTimestamp + ".json.gz.enc";
  const objectUrl = "https://storage.yandexcloud.net/" + bucket + "/" + objectKey;

  const upload = await fetchObject(objectUrl, "PUT", iamToken, encryptedFile);
  if (!upload.ok) {
    throw new Error("Encrypted backup upload failed: HTTP " + upload.status + "; " + (await upload.text()).slice(0, 400));
  }

  const download = await fetchObject(objectUrl, "GET", iamToken);
  const downloadedFile = Buffer.from(await download.arrayBuffer());
  if (!download.ok || !downloadedFile.equals(encryptedFile)) {
    throw new Error("Uploaded backup could not be downloaded byte-for-byte.");
  }

  const remotePlaintext = decryptBackup(downloadedFile, key);
  const restored = JSON.parse(remotePlaintext.toString("utf8"));
  if (restored.format !== "tapestudio-leads-backup"
    || restored.recordCount !== leads.length
    || !Array.isArray(restored.records)
    || restored.records.length !== leads.length) {
    throw new Error("Downloaded encrypted backup failed integrity and record-count verification.");
  }

  const deletedOld = await pruneOldBackups(bucket, iamToken);
  console.log("PASS: YDB leads snapshot exported without printing customer fields.");
  console.log("PASS: backup compressed and encrypted with AES-256-GCM before upload.");
  console.log("PASS: private Object Storage object downloaded and decrypted successfully.");
  console.log("PASS: snapshot integrity and record count verified.");
  console.log("PASS: expired backups removed; retention is " + RETENTION_DAYS + " days.");
  console.log("Backup records: " + leads.length + "; encrypted bytes: " + encryptedFile.length + "; expired backups removed: " + deletedOld + ".");
  console.log("Backup object key: " + objectKey);
}

main().catch(error => {
  console.error("TapeStudio encrypted backup failed:", error && error.message || "unknown error");
  process.exitCode = 1;
});
