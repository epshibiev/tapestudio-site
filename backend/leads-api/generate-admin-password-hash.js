"use strict";

const crypto = require("node:crypto");

if (!process.stdin.isTTY || typeof process.stdin.setRawMode !== "function") {
  console.error("Run this script in an interactive terminal so the password can be entered without echo.");
  process.exit(1);
}

function readHidden(prompt) {
  return new Promise((resolve, reject) => {
    const stdin = process.stdin;
    const decoder = new TextDecoder();
    let value = "";
    process.stdout.write(prompt);
    stdin.setRawMode(true);
    stdin.resume();

    const cleanup = () => {
      stdin.removeListener("data", onData);
      stdin.setRawMode(false);
      stdin.pause();
    };

    const onData = chunk => {
      const decoded = decoder.decode(chunk, { stream: true });
      for (const character of decoded) {
        if (character === "\\u0003") {
          cleanup();
          process.stdout.write("\\nCancelled.\\n");
          reject(new Error("Cancelled"));
          return;
        }
        if (character === "\\r" || character === "\\n") {
          cleanup();
          process.stdout.write("\\n");
          resolve(value);
          return;
        }
        if (character === "\\u007f" || character === "\\b") {
          value = Array.from(value).slice(0, -1).join("");
          continue;
        }
        if (character >= " " && character !== "\\u007f") value += character;
      }
    };
    stdin.on("data", onData);
  });
}

(async () => {
  try {
    const password = await readHidden("Придумайте пароль администратора (не менее 16 символов): ");
    if (Array.from(password).length < 16 || Array.from(password).length > 256) {
      throw new Error("Пароль должен содержать от 16 до 256 символов.");
    }
    const confirmation = await readHidden("Повторите пароль: ");
    if (password !== confirmation) throw new Error("Пароли не совпадают.");

    const salt = crypto.randomBytes(16);
    const hash = crypto.scryptSync(password, salt, 64, {
      N: 16384,
      r: 8,
      p: 1,
      maxmem: 64 * 1024 * 1024
    });
    process.stdout.write("\\nСохраните эту строку как GitHub Actions secret TAPESTUDIO_ADMIN_PASSWORD_HASH:\\n\\n");
    process.stdout.write(`scrypt:${salt.toString("hex")}:${hash.toString("hex")}\\n\\n`);
    process.stdout.write("Сам пароль никуда не записывался. Не публикуйте и не отправляйте его в чат.\\n");
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
})();
