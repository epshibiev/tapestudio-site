#!/usr/bin/env bash
set -Eeuo pipefail

if [[ ! -t 0 ]]; then
  echo "Откройте Cloud Shell и запустите скрипт из интерактивного терминала." >&2
  exit 1
fi

ADMIN_PASSWORD=""
ADMIN_PASSWORD_CONFIRM=""

cleanup() {
  unset ADMIN_PASSWORD ADMIN_PASSWORD_CONFIRM TAPESTUDIO_ADMIN_PASSWORD
  stty echo 2>/dev/null || true
}
trap cleanup EXIT INT TERM

read -r -s -p "Придумайте пароль администратора (минимум 16 символов): " ADMIN_PASSWORD
printf '\n'
if [[ ${#ADMIN_PASSWORD} -lt 16 || ${#ADMIN_PASSWORD} -gt 256 ]]; then
  echo "Пароль должен содержать от 16 до 256 символов." >&2
  exit 1
fi

read -r -s -p "Повторите пароль: " ADMIN_PASSWORD_CONFIRM
printf '\n'
if [[ "$ADMIN_PASSWORD" != "$ADMIN_PASSWORD_CONFIRM" ]]; then
  echo "Пароли не совпадают." >&2
  exit 1
fi

export TAPESTUDIO_ADMIN_PASSWORD="$ADMIN_PASSWORD"

node <<'NODE'
"use strict";
const crypto = require("node:crypto");

const password = process.env.TAPESTUDIO_ADMIN_PASSWORD;
if (typeof password !== "string" || password.length < 16 || password.length > 256) {
  console.error("Некорректная длина пароля.");
  process.exit(1);
}

const salt = crypto.randomBytes(16);
const hash = crypto.scryptSync(password, salt, 64, {
  N: 16384,
  r: 8,
  p: 1,
  maxmem: 64 * 1024 * 1024
});

console.log("");
console.log("Сохраните эту строку как GitHub Actions secret TAPESTUDIO_ADMIN_PASSWORD_HASH:");
console.log("");
console.log("scrypt:" + salt.toString("hex") + ":" + hash.toString("hex"));
console.log("");
console.log("Пароль не записан в файл и не выводился в терминал. Не отправляйте хеш в чат.");
NODE
