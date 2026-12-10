# TapeStudio — зафиксированные решения и план запуска

Дата фиксации: 10 декабря 2026 года.

## 1. Цель первой версии
Запустить стабильный сайт TapeStudio как публичную витрину услуг по разработке электронных QR-меню и сайтов для заведений. Сайт должен собирать обращения через форму и предоставлять владельцу закрытую панель для обработки заявок.

## 2. Принятые продуктовые решения
- Аудитория: рестораны, кафе, кальянные и лаунжи, салоны красоты, шаурмичные и другие заведения.
- Базовый пакет QR-меню: 5 000 ₽ единоразово.
- Базовый пакет без фотографий блюд; вариант с фотографиями оценивается отдельно.
- Последующие изменения позиций, цен и дизайна оплачиваются отдельно по согласованному прайсу.
- Портфолио: DGR BAR 2.0 и Dmitrov Golf Resort. Временные иллюстративные макеты нельзя выдавать за реальные скриншоты или отдельные действующие демо-ссылки.
- Сначала функциональность, безопасность и проверка; финальная визуальная доработка — отдельным этапом после этого.

## 3. Архитектура
- GitHub — исходный код и контроль версий.
- GitHub Pages — временный публичный preview, не целевой production-хостинг.
- Yandex Object Storage — production-размещение публичных статических файлов сайта.
- Yandex API Gateway — HTTPS API.
- Yandex Cloud Functions — серверная логика формы, авторизация и административные операции.
- YDB Serverless — постоянное хранение заявок и административных данных.
- GitHub Actions + Yandex Workload Identity Federation (OIDC) — безопасное автоматизированное развёртывание без долгоживущего статического ключа.
- Перед созданием платных ресурсов настроить контроль расходов и уведомления бюджета. Бесплатные квоты не трактовать как гарантию отсутствия затрат.

## 4. Система заявок
Поля формы:
- Имя — обязательно.
- Название заведения — необязательно.
- Тип бизнеса — необязательно.
- Услуга — обязательно.
- Канал связи (WhatsApp / Telegram / телефон / email) — обязательно.
- Контакт — обязательно.
- Комментарий — необязательно.
- Согласие на обработку персональных данных — обязательно перед реальной отправкой.

Админ-панель:
- Защищённый вход и серверная проверка сессии для каждого admin API.
- Список, поиск и фильтры.
- Карточка заявки с контактами и текстом обращения.
- Статусы: Новая, В работе, Ожидает ответа, Завершена, Архив.
- Внутренние заметки.
- Ссылки для перехода в выбранный канал связи; сообщения отправляет вручную владелец, система ничего не отправляет автоматически.
- Ручное обновление страницы для получения новых заявок допустимо для MVP.

## 5. Хранение и безопасность
- Никакого localStorage как хранилища клиентских заявок.
- Записи создаёт и читает только серверная функция с валидацией и проверкой полномочий.
- Секреты не помещаются в репозиторий или браузерный JavaScript.
- HTTPS, ограничение частоты запросов, honeypot, ограничения длины/формата, защита административной сессии и CSRF/origin checks.
- Публичные маршруты никогда не возвращают список заявок.
- Резервный экспорт/backup и контроль ошибок.
- Реальные заявки не принимать до подключения backend, защищённой админки и проверки политики обработки персональных данных и согласия.

## 6. Домены клиентов
- Домен конкретного клиента должен по возможности регистрироваться на клиента/его организацию; клиент сохраняет права администратора и оплачивает регистрацию/продление.
- TapeStudio настраивает DNS и подключение сайта по согласованному техническому доступу.
- Регистрация домена обычно оплачивается на период (для распространённых зон .ru/.рф — год), затем требуется продление; это не вечная разовая покупка.
- Разработка, домен, хостинг и дальнейшее обслуживание показываются клиенту отдельными строками сметы. Не обещать бессрочное обслуживание за разовый платёж.
- Если клиент поручает оплату домена TapeStudio, заранее отдельно согласовать стоимость и срок продления, плательщика и порядок передачи контроля.

## 7. Последовательность работ
1. Подключить GitHub Actions к Yandex Cloud через OIDC: создать federation в выбранной папке и service account с минимальными ролями, ограничить доверие репозиторием `epshibiev/tapestudio-site` и веткой `main`.
2. Проверить получение временного IAM-токена через workflow, не выводя токен в логи.
3. Подготовить ресурсы Yandex Cloud: Object Storage bucket для сайта, YDB database, Cloud Function(s), API Gateway; включить бюджетные уведомления/контроль.
4. Создать схему YDB и серверные endpoints для отправки заявки, входа администратора, списка/карточки, статуса и заметок.
5. Подключить форму к API; проверить валидацию, антиспам, отказ при ошибке БД и корректную обработку персональных данных.
6. Реализовать /admin, серверную авторизацию и тесты доступа.
7. Выполнить функциональные и security-проверки, тестовые заявки без реальных персональных данных, backup/export.
8. Перенести production frontend в Object Storage и подключить API.
9. После проверки мобильного отображения и доступности — провести отдельный этап финального дизайна.
10. При подключении домена TapeStudio или домена клиента настроить DNS и HTTPS. Домены клиентских проектов оформлять на клиентов.

## 8. Текущий статус
- Создан GitHub-репозиторий `epshibiev/tapestudio-site`.
- Публичная предварительная версия опубликована на GitHub Pages: https://epshibiev.github.io/tapestudio-site/
- Базовые автоматические проверки проходят.
- Форма пока не отправляет и не сохраняет заявки — это намеренное ограничение до backend.
- Черновик политики находится в `privacy.html`; это не финальный юридический документ и не должен считаться готовым согласием.
- Replit-проект через подключённое действие создать не удалось: провайдер вернул `requires_active_subscription`. Поэтому продолжаем через GitHub Actions и Yandex Cloud.

## 9. Официальные материалы Yandex Cloud
- Workload Identity Federation / OIDC: https://yandex.cloud/ru/docs/iam/operations/wlif/setup-wlif
- Пример GitHub Actions + Yandex OIDC: https://yandex.cloud/en/docs/iam/tutorials/wlif-github-integration
- Object Storage static hosting: https://yandex.cloud/ru/docs/storage/concepts/hosting
- Custom domain для Object Storage: https://yandex.cloud/en/docs/storage/operations/hosting/own-domain


## 10. Уточнённая модель IAM для GitHub Actions
- Проверенный OIDC обмен: GitHub Actions получил временный IAM-токен Yandex Cloud; токен и ключи не сохраняются в репозитории и не печатаются в логах.
- Фактический GitHub subject для main: `repo:epshibiev@319882955/tapestudio-site@1491085172:ref:refs/heads/main`. При создании новой федеративной привязки использовать именно фактический subject из OIDC claims, а не старый синтаксис без immutable IDs.
- `sa-tapestudio-deploy` — только для CI/CD, не для выполнения приложения.
- `functions.editor` позволяет управлять Cloud Functions и API Gateway. Отдельная роль `api-gateway.editor` для этого deployer не требуется и является дублирующей; её можно убрать после проверки остальных прав.
- Для создания и управления YDB базой/схемой deployer потребуется `ydb.editor` в отдельном каталоге TapeStudio.
- `storage.editor` позволяет создавать бакеты и загружать объекты, но не разрешает управлять ACL и создавать публично доступные бакеты. Для минимальных прав создаём бакет приватным; затем владелец один раз вручную настраивает публичное чтение объектов (без публичного листинга и чтения конфигурации) и static website hosting. CI продолжает загрузки с `storage.editor`.
- Runtime-аккаунту выдать `ydb.editor` на конкретную базу после её создания, а не на весь каталог. Назначение роли на базу выполняет владелец вручную либо отдельный субъект с соответствующим административным правом.
- Для создания бакета и управления объектами/static website hosting deployer потребуется `storage.editor` в отдельном каталоге TapeStudio. Не выдавать примитивный `editor` на облако.
- В дальнейшем создать отдельный `sa-tapestudio-runtime` для выполнения Cloud Functions. Дать ему доступ только к конкретной YDB базе через роль на уровне базы; не смешивать runtime credentials с deployment credentials. Deployer получит `iam.serviceAccounts.user` на runtime SA, если это потребуется при создании/обновлении функции с указанным runtime account.
- После проверки ролей в каталоге TapeStudio убрать старую роль `functions.editor` с `sa-tapestudio-deploy` в каталоге `default`, чтобы не оставлять доступ к старым проектам.


## 11. Каталог и текущие идентификаторы
- Каталог production: `tapestudio-site`, folder ID `b1g8s1i4ajvij4epi06n`.
- Deploy service account ID: `aje3njra495oeq13rr02`.
- Runtime service account ID: `ajenkuij4rdphenga9do`.
- Подтверждённое назначение: deployer — `functions.editor`, `ydb.editor`, `storage.editor`; `api-gateway.editor` добавлена дополнительно, но дублирует управление API Gateway, которое уже включено в `functions.editor`.
- На runtime service account deployer назначена роль `iam.serviceAccounts.user`.

## 12. Созданные облачные ресурсы (10 декабря 2026)
- Production folder: `tapestudio-site` — `b1g8s1i4ajvij4epi06n`.
- YDB Serverless database: `tapestudio-leads` — ID `etno1mnmqpvtepa47vhk`, region `ru-central1`, endpoint `grpcs://ydb.serverless.yandexcloud.net:2135/?database=/ru-central1/b1gpv87lutckv2a3psk7/etno1mnmqpvtepa47vhk`. Database status was verified as `RUNNING`. Storage-size limit set to 1 GiB; provisioned RCU set to 0; deletion protection enabled.
- Object Storage bucket: `tapestudio-assets-1491085172` — resource ID `e3epmibve9a4v077jhg5`. Standard storage, max size 1 GiB; anonymous read/list/config-read all disabled. Bucket deliberately stays private until production static hosting access is configured.
- Runtime service account: `sa-tapestudio-runtime` — `ajenkuij4rdphenga9do`. It must receive `ydb.editor` on this YDB database only. Do not assign `ydb.editor` to runtime at the folder level.
- Assigning database-level roles requires `ydb.admin` (or an equivalent administrative role) on the database. Keep this operation manual by the cloud owner; do not broaden deployer privileges merely to automate one binding.
- A GitHub Actions attempt to assign the runtime binding with deployer permissions was correctly denied. The workflow was removed; it did not alter existing database permissions. The database and bucket creation workflows succeeded.



## 13. Backend и HTTPS API (10 декабря 2026)
- YDB-доступ runtime-аккаунта проверен GitHub Actions: у `sa-tapestudio-runtime` есть `ydb.editor` непосредственно на базе `tapestudio-leads`.
- Создана Cloud Function `tapestudio-api`, function ID `d4eupn1r8p1m9ogk98fb`.
- Текущая успешно опубликованная версия функции: `d4eqjcsq61dgdanki0rl`, runtime Node.js 22, архив после bundle — около 626 КБ.
- Функция использует `MetadataAuthService` из YDB SDK; долговременные ключи в функцию не помещаются.
- Создаются таблицы `leads` и `admin_sessions`; health endpoint проверен реальным HTTPS-запросом и возвращает `database: connected`.
- API Gateway `tapestudio-api`: ID `d5d7lbt2ivjq9m0mo5g7`, домен `d5d7lbt2ivjq9m0mo5g7.g4vq2kuy.apigw.yandexcloud.net`. Спецификация успешно обновлена; маршруты включают `GET /health`, `POST /leads`, CORS preflight, а также административные маршруты.
- На Cloud Function назначена роль `functions.functionInvoker` только сервисному аккаунту `sa-tapestudio-runtime`. Прямой вызов функции для всех пользователей не включён; `allUsers` не назначался.
- Проверены GitHub Actions: YDB runtime role, function invoker, HTTPS health, закрытый вход администратора при отсутствии пароля, отключённый публичный приём заявок и опубликованная страница `/admin.html` — все проверки прошли.
- Публичный приём заявок принудительно выключен флагом `PUBLIC_LEADS_ENABLED=false`. Включать его до проверки политики персональных данных, текста согласия, антиспама и retention/export нельзя.

## 14. Административная панель и текущие ограничения (10 декабря 2026)
- Созданы `admin.html` и `admin.js`; страница: https://epshibiev.github.io/tapestudio-site/admin.html.
- Реализован закрытый интерфейс: вход, список до 100 последних обращений, поиск, фильтр статусов, просмотр контактов, изменение статуса и внутренних заметок, выход.
- Серверные маршруты: `POST /admin/login`, `GET /admin/session`, `POST /admin/logout`, `GET /admin/leads`, `PATCH /admin/leads/{id}`.
- Сессии хранятся на сервере в YDB в виде хеша токена, срок жизни — 12 часов. Сам токен не сохраняется в `localStorage`; он находится в памяти вкладки.
- Пароль администратора задаётся только через GitHub Actions secret `TAPESTUDIO_ADMIN_PASSWORD_HASH`. Формат — `scrypt:<salt-hex>:<hash-hex>`; генератор находится в `backend/leads-api/generate-admin-password-hash.js`. Секрет пока не настроен, поэтому `POST /admin/login` намеренно возвращает HTTP 503; панель недоступна для входа до установки секрета.
- После добавления секрета требуется повторно развернуть Cloud Function, чтобы передать хеш в её окружение. Сам пароль и хеш нельзя помещать в исходный код или отправлять в переписку.
- Ограничение входа по IP сейчас локальное для экземпляра функции (10 попыток за 10 минут); это базовая защита MVP, не глобальный распределённый rate limiter.
- Страница политики `privacy.html` остаётся черновиком с незаполненными сведениями об операторе. Не включать реальный сбор заявок до юридической проверки политики и согласия, настройки полноценного anti-spam/rate limiting, экспорта/удаления и проверки срока хранения.
- До production остаются: установка секрета администратора и проверка входа; тестирование админских запросов с действующей сессией; проверка и усиление anti-spam и rate limiting; финализация 152-ФЗ/персональных данных и согласия; backup/export/retention; публикация production frontend в Object Storage и подключение домена/HTTPS; финальная мобильная и security-проверка.


## 15. Администратор настроен (10 декабря 2026)
- Владелец сохранил GitHub Actions secret `TAPESTUDIO_ADMIN_PASSWORD_HASH`. Значение секрета не выводилось и не помещалось в репозиторий.
- GitHub Actions успешно развернул новую версию Cloud Function `tapestudio-api`: `d4e08ti6lgb28akldj8s`. Workflow подтвердил, что секрет доступен в job (GitHub замаскировал значение).
- Сквозная проверка успешно прошла: `ydb.editor` на базе; `functions.functionInvoker` на функции; HTTPS `/health` сообщает `database: connected`; заведомо неверный пароль администратора отклоняется HTTP 401 (хеш активен); запрос списка заявок без сессии отклоняется HTTP 401; публичный `POST /leads` остаётся отключённым с HTTP 503; административная страница доступна.
- Страница админки: https://epshibiev.github.io/tapestudio-site/admin.html. Пользователь должен самостоятельно выполнить первый вход паролем, созданным локально в Cloud Shell. Пароль не запрашивать и не сохранять в переписке.
- Автоматический тест намеренно не использовал реальный пароль. Успешный вход владельца и первая реальная сессия ещё не подтверждены.
- Приём публичных заявок остаётся выключенным до финализации политики персональных данных и согласия, антиспама/rate limiting, retention/export и security review.
