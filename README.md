# Смена

Self-hosted MVP для небольшого проката инструмента: занятость, брони, выдача,
возврат, залог, акты, клиенты и простая аналитика. Работает в локальной сети,
данные хранятся на компьютере проката. Интерфейс и документы — на русском.

**Стек:** Node.js 26, только стандартная библиотека — `node:http`, `node:sqlite`,
`node:crypto`, `node:fs`, `node:test`. Серверный рендеринг не нужен: статические
HTML/CSS/JS без сборки и npm-зависимостей.

> Это не касса, не бухгалтерия и не онлайн-витрина. Онлайн-оплаты, эквайринга,
> фискальных чеков, SMS и квалифицированной ЭП нет.

## Что внутри

- Каталог единиц и комплектов, статусы `available` / `repair` / `retired`, история статусов.
- Календарь занятости (день/неделя), просрочки и брони «под риском».
- Бронь на несколько единиц, проверка пересечений и буфера подготовки в транзакции.
- Выдача и возврат с чек-листом, состоянием, повреждениями и залогом.
- Акт выдачи/возврата A4 в HTML с SHA-256-хешем снимка; печать средствами браузера.
- Клиенты, поиск по имени/телефону, история броней.
- Аналитика: брони, суммы, загрузка, простои, залоги, просрочки, повреждения; CSV/JSON.
- Роли `owner` / `operator` / `viewer`, scrypt-пароли, сессии, CSRF, Origin, rate limit.
- Аудит действий, резервное копирование и восстановление SQLite + файлов.
- Экспорт CSV для Excel: UTF-8 с BOM, разделитель `;`.

## Требования

- Node.js **26+** (используется стабильный `node:sqlite`).
- Linux/macOS/Windows, 1 точка по умолчанию.
- Обратный прокси с TLS для доступа из недоверенной сети. Порт приложения не
  выставляйте в интернет напрямую.

## Быстрый старт

```bash
cd smena
node src/cli.js init --data-dir ./data
node src/cli.js create-user --data-dir ./data \
  --username owner --password 'change-me-please-12' --role owner
node src/cli.js seed --data-dir ./data       # 20 демо-единиц и 3 клиента
node src/cli.js serve --data-dir ./data --port 3000
```

Откройте `http://127.0.0.1:3000`, войдите как `owner`. Демо-данные не нужны в
production: пропустите `seed`.

### Переменные окружения

Скопируйте `.env.example` в `.env` или задайте переменные вручную. Все
переменные читаются один раз при старте.

| Переменная | Назначение |
|---|---|
| `SMENA_DATA_DIR` | Каталог БД и файлов, по умолчанию `./data` |
| `SMENA_HOST` | Адрес прослушивания, по умолчанию `127.0.0.1` |
| `SMENA_PORT` | Порт, по умолчанию `3000` |
| `SMENA_ORIGIN` | Ожидаемый origin, например `https://smena.local` |
| `SMENA_COOKIE_SECURE=1` | Флаг `Secure` для cookie за HTTPS-прокси |
| `SMENA_TIMEZONE` | Пояс новых установок, по умолчанию `Europe/Moscow` |
| `SMENA_BOOTSTRAP_USERNAME` | Создать owner при пустой БД (одноразовый bootstrap) |
| `SMENA_BOOTSTRAP_PASSWORD` | Пароль bootstrap-пользователя, 12+ символов |

### CLI

```bash
node src/cli.js init [--data-dir DIR]
node src/cli.js create-user --username NAME --password PASS --role owner|operator|viewer
node src/cli.js serve [--data-dir DIR] [--port 3000] [--host 127.0.0.1] [--origin URL]
node src/cli.js seed [--data-dir DIR]
node src/cli.js backup --out backups/ [--data-dir DIR]
node src/cli.js restore --from backups/smena-....db [--data-dir DIR]
```

`backup` делает `wal_checkpoint`, копирует БД и каталог `uploads`, проверяет
`integrity_check`. `restore` копирует БД и файлы в чистый каталог, удаляет
старые `-wal/-shm` и печатает результат проверки. Останавливайте запись на
время копирования, если используете внешние инструменты.

## Docker

```bash
cp .env.example .env
# задайте SMENA_BOOTSTRAP_PASSWORD в .env
docker compose up -d --build
docker compose exec smena node src/cli.js seed --data-dir /data
```

Порт в `docker-compose.yml` привязан к `127.0.0.1`. Для доступа по сети
поставьте перед контейнером reverse proxy с TLS.

## Тесты

```bash
npm test
```

49 тестов `node:test`, без сети и сторонних пакетов:

- инициализация, PRAGMA, bootstrap и scrypt-хеш;
- CRUD клиентов и единиц, XSS-экранирование в акте;
- пересечения, буфер, атомарность многоединичной брони;
- две конкурентные брони (HTTP и два worker-потока с барьером) и две конкурентные выдачи;
- выдача/возврат, залог и его инвариант, поздний возврат и `at_risk`;
- auth, CSRF, Origin, роли, IDOR, rate limit;
- отчёт на эталонной фикстуре, CSV с BOM, JSON;
- backup/restore через CLI и перезапуск с сохранением данных и сессии;
- DST и часовые пояса (`Europe/Berlin`, `America/New_York`, Москва, Екатеринбург).

## Структура

```
src/
  app.js            маршруты API, статика, сессии/CSRF/роли
  server.js         HTTP-сервер и bootstrap
  cli.js            init / create-user / serve / seed / backup / restore
  db.js             схема SQLite, транзакции, аудит, нумерация
  auth.js           scrypt, сессии, CSRF, rate limit
  time.js           локальное время ↔ UTC, DST, полуоткрытые интервалы
  http.js           JSON, cookie, заголовки, ошибки
  services/
    bookings.js     конфликты, бронь, выдача, возврат, залог
    documents.js    снимок акта, канонический JSON, SHA-256, HTML A4
    reports.js      метрики, CSV/JSON
public/             интерфейс без сборки: index.html, app.js, app.css, login.*
test/               node:test
docs/index.html     лендинг без внешних CDN
```

## Ключевые правила модели

- Все моменты в БД — UTC `YYYY-MM-DDTHH:MM:SSZ`; локальные даты/время и пояс
  брони сохраняются снимком.
- Интервалы полуоткрытые `[start_at, end_at)`: стык 18:00–18:00 разрешён.
- Буфер подготовки применяется между разными бронями, но не внутри одной.
- Деньги — целые копейки, без float.
- Проверка конфликтов и запись — в `BEGIN IMMEDIATE`; при конфликте не
  создаётся ни одной строки.
- Блокируют новые брони только `reserved` и `issued`.
- Возврат не блокируется поздним сроком; выдача следующей брони проверяет
  фактическую занятость единицы.
- Залог: `hold = release + withhold + adjust`. Закрытие без урегулирования
  отклоняется.
- Удаление сущностей с историей не предусмотрено; используйте `retired`,
  архив и `cancelled`.

## Ограничения MVP

- Одна активная точка в интерфейсе; схема хранит несколько.
- Фото/сканы: API загрузки файлов не входит в этот срез; акт и подписи — HTML.
- Нет онлайн-оплаты, витрины, SMS/email, 1С, PDF-библиотек, квалифицированной ЭП.
- Отчёт о загрузке считает доступность по текущему статусу единицы, а не по
  полной истории статусов. Формула зафиксирована в `src/services/reports.js`.
- Юридическая сила акта, 54-ФЗ и 152-ФЗ не проверены; нужен юрист проката.

## Лицензия

MIT, см. `LICENSE`. Коммерческие условия и цены-гипотеза — `COMMERCIAL.md`.
Безопасность и развёртывание — `SECURITY.md`.
