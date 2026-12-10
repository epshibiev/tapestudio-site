# TapeStudio — ручная настройка IAM для резервирования в Yandex Cloud

Дата проверки: 10 декабря 2026 года. Каталог: `b1g8s1i4ajvij4epi06n`; регион целевой рабочей БД и backup-инфраструктуры: `ru-central1`.

Этот документ описывает только те операции, которые deployment identity не смог выполнить из-за недостаточных IAM-прав. Не выдавайте рабочему API сервисному аккаунту дополнительные права ради удобства.

## 1. Что уже существует

| Ресурс | Имя | Состояние |
|---|---|---|
| Рабочая БД заявок | `tapestudio-leads` | Существующая production YDB |
| Бакет сайта | `tapestudio-site-web-1491085172` | Публичное чтение файлов сайта; листинг запрещён |
| Бакет резервных копий | `tapestudio-backups-1491085172` | Создан отдельно; анонимное чтение и листинг отключены |
| Тестовая БД восстановления | `tapestudio-restore-test` | Создана отдельно в ru-central1; deletion protection включена |
| Runtime аккаунт CRM | `sa-tapestudio-runtime` / `ajenkuij4rdphenga9do` | Уже имеет права записи в production YDB; не использовать для резервирования |
| GitHub deployment identity | `aje3njra495oeq13rr02` | Получает временный IAM-токен через OIDC; не имеет прав создавать сервисные аккаунты и читать/создавать Lockbox secret |

Для отдельного backup bucket уже созданы правила Lifecycle: срок для основных backup-объектов 30 дней, тестовых — 7 дней. Версионирование бакета пока не включено: операция вернула HTTP 403. Перед production его следует включить в консоли владельцем каталога.

## 2. Создать три сервисных аккаунта

В консоли Yandex Cloud откройте нужное облако → каталог `b1g8s1i4ajvij4epi06n` → IAM → Сервисные аккаунты → Создать.

Создайте три аккаунта именно в этом каталоге:

1. `sa-tapestudio-backup`
2. `sa-tapestudio-restore`
3. `sa-tapestudio-backup-trigger`

Не создавайте статические access keys. Все вызовы Cloud Functions используют временные IAM-токены и identity сервисного аккаунта функции.

Причина ручного шага: deployment identity не имеет роли `iam.serviceAccounts.admin` на каталог. По документации Yandex эта роль нужна для создания сервисных аккаунтов. Не выдавайте её постоянно: безопаснее создать три аккаунта владельцем вручную. См. [IAM roles](https://yandex.cloud/ru/docs/iam/security/) и [создание service account](https://yandex.cloud/ru/docs/iam/operations/sa/create).

## 3. Назначить минимально необходимые роли

Роли назначаются на конкретные ресурсы, а не всему каталогу, где это возможно.

| Сервисный аккаунт | Ресурс | Роль | Зачем |
|---|---|---|---|
| `sa-tapestudio-backup` | Production YDB `tapestudio-leads` | `ydb.viewer` | Только чтение заявок для резервной копии |
| `sa-tapestudio-backup` | Бакет `tapestudio-backups-1491085172` | `storage.uploader` | Запись и контрольная загрузка/чтение зашифрованной копии; без удаления объектов |
| `sa-tapestudio-backup` | Один секрет Lockbox | `lockbox.payloadViewer` | Получение ключа шифрования |
| `sa-tapestudio-restore` | Тестовая YDB `tapestudio-restore-test` | `ydb.editor` | Создание/запись/удаление только временной тестовой таблицы |
| `sa-tapestudio-restore` | Бакет `tapestudio-backups-1491085172` | `storage.viewer` | Чтение архивов для восстановления |
| `sa-tapestudio-restore` | Тот же секрет Lockbox | `lockbox.payloadViewer` | Расшифровка архива |
| `sa-tapestudio-backup-trigger` | Функция `tapestudio-backup` | `functions.functionInvoker` | Только вызов ежедневной backup-функции |
| `aje3njra495oeq13rr02` | Функции `tapestudio-backup` и `tapestudio-backup-restore` | `functions.functionInvoker` | Только вызов для синтетического smoke-test после deployment |

**Отдельно разрешить deployment identity** `aje3njra495oeq13rr02` использовать три runtime-аккаунта: назначить ей `iam.serviceAccounts.user` на каждый из трёх аккаунтов. Это требуется, чтобы deployment смог прикрепить нужный аккаунт к версии Cloud Function или Timer Trigger.

**Дополнительно назначить deployment identity** `functions.functionInvoker` на обе функции `tapestudio-backup` и `tapestudio-backup-restore` после их создания. Workflow развёртывания выполняет только синтетический smoke-test через HTTPS под deployment identity; сами функции продолжают работать от имени отдельных backup/restore service accounts. Это не даёт deployment identity доступа к YDB, Object Storage или Lockbox payload.

Не назначайте deployment identity права на чтение содержимого Lockbox.

Нужные роли и области их назначения описаны в документации Yandex: [IAM](https://yandex.cloud/ru/docs/iam/security/), [Cloud Functions](https://yandex.cloud/ru/docs/functions/security/), [Object Storage](https://yandex.cloud/ru/docs/storage/security/), [Lockbox](https://yandex.cloud/ru/docs/lockbox/security/). Роль `storage.uploader` включает права чтения, но не удаление и не настройку бакета; `lockbox.payloadViewer` открывает содержимое конкретного секрета. 



Порядок назначения function invoker:
- `sa-tapestudio-backup-trigger` → `functions.functionInvoker` только на `tapestudio-backup` (Timer).
- `aje3njra495oeq13rr02` → `functions.functionInvoker` на `tapestudio-backup` и `tapestudio-backup-restore` (только синтетическая проверка после деплоя).

## 4. Создать ключ в Yandex Lockbox

1. Откройте Yandex Lockbox в том же каталоге.
2. Создайте секрет `tapestudio-backup-encryption`.
3. Создайте активную версию с одной записью:
   - ключ: `backup-key`
   - значение: случайный секрет не менее 32 байт; рекомендуемый формат — 64 шестнадцатеричных символа.
4. Включите защиту от случайного удаления, если она доступна для выбранного способа создания.
5. Сохраните безопасную резервную копию значения ключа вне GitHub — например, в менеджере паролей владельца. Не отправляйте значение ключа в чат, commit, GitHub Variables или Actions logs.
6. Назначьте `lockbox.payloadViewer` только двум сервисным аккаунтам: `sa-tapestudio-backup` и `sa-tapestudio-restore`.

Cloud Functions получает значение из Lockbox при запуске. Сам ключ не передаётся через GitHub. См. [интеграцию Lockbox с Cloud Functions](https://yandex.cloud/ru/docs/lockbox/concepts/services).

## 5. Включить версионирование отдельного бакета

В консоли Object Storage откройте бакет `tapestudio-backups-1491085172` → Версионирование → Включить.

Это усилит защиту от случайного удаления или перезаписи архивов. Важно: в Yandex Object Storage включение версионирования необратимо — отключить его нельзя, можно только приостановить создание новых версий. Выполнять операцию нужно осознанно. Для её настройки понадобится владелец бакета или временная ресурсная роль `storage.admin` на этот отдельный бакет; не выдавайте `storage.admin` сервисному аккаунту backup-функции. См. [официальную инструкцию по версионированию](https://yandex.cloud/ru/docs/storage/operations/buckets/versioning).

После включения версионирования сроки noncurrent versions нужно проверить отдельно. Текущие Lifecycle правила удаляют основные архивы через 30 дней, тестовые — через 7 дней. Для строгого верхнего предела 30/7 дней noncurrent-версии должны удаляться примерно через 1 день после перехода в noncurrent state; иначе версия объекта может остаться дольше текущего срока.

## 6. Добавить GitHub Actions Variables

В репозитории `epshibiev/tapestudio-site` откройте Settings → Secrets and variables → Actions → Variables и добавьте:

| GitHub Variable | Значение |
|---|---|
| `TAPESTUDIO_BACKUP_SERVICE_ACCOUNT_ID` | ID `sa-tapestudio-backup` |
| `TAPESTUDIO_RESTORE_SERVICE_ACCOUNT_ID` | ID `sa-tapestudio-restore` |
| `TAPESTUDIO_BACKUP_TRIGGER_SERVICE_ACCOUNT_ID` | ID `sa-tapestudio-backup-trigger` |
| `TAPESTUDIO_BACKUP_SECRET_ID` | ID Lockbox secret `tapestudio-backup-encryption` |
| `TAPESTUDIO_BACKUP_SECRET_VERSION_ID` | ID его активной версии |
| `TAPESTUDIO_RESTORE_DATABASE_ID` | ID БД `tapestudio-restore-test` |
| `TAPESTUDIO_BACKUP_BUCKET_VERSIONING_ENABLED` | Строка `true`, только после включения versioning в консоли и повторной проверки |
| `TAPESTUDIO_BACKUP_BUCKET_LIFECYCLE_VERIFIED` | Строка `true`, только после успешной проверки правил Lifecycle |

Это только идентификаторы ресурсов и статусы настроек, не содержимое ключа. Последние две переменные являются fail-closed флагами: workflow не развернёт backup-функции и Timer, пока они не установлены в `true`.

## 7. Запустить проверку и развернуть резервирование

После создания аккаунтов, назначения ролей, создания Lockbox secret и добавления Variables:

1. В GitHub → Actions запустить workflow **TapeStudio — verify isolated backup infrastructure**.
2. Убедиться, что он подтверждает три service accounts, тестовую YDB, приватность бакета и Lifecycle/Versioning.
3. Запустить workflow **TapeStudio — deploy Yandex Cloud backup service**.
4. Убедиться, что он развернул:
   - `tapestudio-backup` — экспорт YDB → AES-256-GCM → отдельный Object Storage bucket;
   - `tapestudio-backup-restore` — восстановление в изолированную тестовую YDB;
   - ежедневный Timer Trigger на 02:37 UTC (05:37 по Москве).
5. Успешный запуск обязан создать одну синтетическую зашифрованную запись, восстановить её в тестовую БД, сверить все 14 полей, проверить запись/чтение и удалить временную таблицу.
6. Только после этого можно считать резервирование в Yandex Cloud фактически протестированным. Данные заявок в GitHub runner не передаются.

## 8. Что остаётся закрытым

Публичный приём заявок остаётся выключенным. Для его будущего включения нужны одновременно:

- рабочие Yandex Cloud backup и restore functions и успешный тест восстановления непустого синтетического архива;
- все IAM роли выше и включённое версионирование отдельного backup bucket;
- заполненные реквизиты оператора и контакты в `privacy.html` и `consent.html`;
- подтверждённое правовое основание обработки и срок хранения;
- проверенное уведомление Роскомнадзора либо документированное исключение, если оно применимо;
- проверка юридического лица Yandex Cloud, договора поручения обработки, мест хранения и отсутствия неразрешённой трансграничной передачи.

До закрытия пунктов выше `LEADS_INTAKE_ENABLED` и `PUBLIC_LEADS_ENABLED` должны оставаться `false`.
