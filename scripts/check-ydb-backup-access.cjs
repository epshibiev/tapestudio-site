"use strict";

const { Driver, TokenAuthService } = require("ydb-sdk");

async function main() {
  const token = String(process.env.YC_IAM_TOKEN || "");
  const endpoint = String(process.env.YC_DATABASE_ENDPOINT || "");
  const database = String(process.env.YC_DATABASE_PATH || "");
  if (!token || !endpoint || !database) {
    throw new Error("Missing ephemeral IAM token or YDB connection settings.");
  }

  const driver = new Driver({
    endpoint,
    database,
    authService: new TokenAuthService(token)
  });

  try {
    if (!(await driver.ready(15000))) {
      throw new Error("YDB driver did not become ready within 15 seconds.");
    }

    const count = await driver.queryClient.do({
      fn: async session => {
        const result = await session.execute({
          text: "SELECT COUNT(*) AS total FROM leads;",
          parameters: {}
        });
        const first = await result.resultSets.next();
        let total = 0;
        if (!first.done && first.value) {
          for await (const row of first.value.rows) {
            total = Number(row.total || 0);
          }
        }
        await result.opFinished;
        return total;
      }
    });

    console.log("PASS: GitHub OIDC IAM token authenticated to YDB through TokenAuthService.");
    console.log("PASS: read-only CRM count query completed. Total lead records: " + count + ".");
    console.log("No customer fields were retrieved or written.");
  } finally {
    await driver.destroy();
  }
}

main().catch(error => {
  console.error("TapeStudio YDB backup access check failed:", error && error.message || "unknown error");
  process.exitCode = 1;
});
