# Эксплуатация

## Локальный runbook

```bash
cp .env.example .env
docker compose -f docker-compose.test.yml up -d
npm install
npm run build
npm run seed:members
npm run dev
```

Заполните локальный `.env` Telegram-токеном, всеми Telegram ID и `TIMEWEB_AI_TOKEN`. `DIGEST_IMPORT_ENABLED` задаётся только как точное `true` или `false`; без producer view оставьте `false`. Пример `DATABASE_URL` уже настроен на pgvector-контейнер на `127.0.0.1:55432`.

App Platform хранит production-переменные отдельно и не переносит их в локальные файлы. Репозиторий не содержит реальных значений, а приложение читает `.env`, не `.env.local`.

Быстрая проверка:

```bash
docker compose -f docker-compose.test.yml exec postgres-test \
  psql -U club_bot -d club_bot_test -c "SELECT extversion FROM pg_extension WHERE extname = 'vector';"

docker compose -f docker-compose.test.yml exec postgres-test \
  psql -U club_bot -d club_bot_test -c "SELECT COUNT(*) FROM members WHERE source = 'mock';"
```

Обычная остановка сохраняет данные: `docker compose -f docker-compose.test.yml down`. Ключ `-v` удалит локальный volume — используйте его только намеренно.


## Timeweb: подтверждение перед действиями

До создания платного кластера, постоянного ключа AI Gateway, внесения ключа или реквизитов базы в App Platform, а также до подтверждения списания, остановитесь и получите action-time подтверждение. Оно должно включать конфигурацию PostgreSQL, регион, период оплаты, выбор публичного IP и backup, а также точную сумму из панели Timeweb.

## Cutover реального каталога (только после явной авторизации)

Ни этот документ, ни локально проверенный код не авторизуют production-действия.
Перед началом получите отдельное action-time подтверждение владельца production:
оно должно разрешать deploy, остановку polling и деактивацию mocks. Выполняйте шаги
строго в указанном порядке; не печатайте credentials, profile values или canonical
documents.

1. Confirm shared PostgreSQL backup and tested restore path.
2. Confirm the site migration/view/grants are deployed.
3. Confirm at least three eligible real rows using count-only SQL.
4. Stop Telegram polling during the cutover window and verify the active mock count is exactly 20; abort the cutover if it differs.
5. Deploy bot migration/code and wait for web source generation >= 1.
6. Confirm active web count >= 3 and pending_count = 0.
7. In one explicit transaction, UPDATE members SET active = false, updated_at = now() WHERE source = 'mock' AND active = true; verify its affected-row count is exactly 20 before committing.
8. Verify active mock count = 0 and active web count matches source state.
9. Start one bot instance and run three representative #запрос checks.
10. Observe request states, sync counts, latency, and Telegram delivery.

For step 7, run exactly this guarded transaction. A mock population other than 20
raises an exception, so PostgreSQL rolls the transaction back instead of committing
a partial cutover:

```sql
BEGIN;
DO $$
DECLARE
  changed_count integer;
BEGIN
  UPDATE members
  SET active = false, updated_at = now()
  WHERE source = 'mock' AND active = true;
  GET DIAGNOSTICS changed_count = ROW_COUNT;
  IF changed_count <> 20 THEN
    RAISE EXCEPTION 'expected 20 active mock members, changed %', changed_count;
  END IF;
END $$;
SELECT
  COUNT(*) FILTER (WHERE source = 'mock' AND active)::integer AS active_mock,
  COUNT(*) FILTER (WHERE source = 'web' AND active)::integer AS active_web
FROM members;
COMMIT;
```

Rollback: redeploy the prior bot commit, leave web data and embeddings intact, keep
mocks inactive, and leave the additive site columns and view in place. Never
reinterpret revoked consent and never automatically reactivate a mock fallback.

## Проверка legacy member import (count-only)

Подготовка, review, atomic write и rollback legacy-анкет принадлежат companion
репозиторию `club-site`; используйте там
`docs/operations/legacy-member-import.md`. Ни наличие runbook, ни локальные
коммиты не подтверждают, что production import уже выполнен.

До import запишите baseline `club.member_matching_source` только как число. После
разрешённого write import site-side delta должна быть ровно `+23`. После bot sync
запустите из консоли worker следующий count-only запрос — он не печатает Telegram
ID, username, profile text или embedding:

```bash
node --input-type=module -e 'import{Pool}from"pg";const p=new Pool({connectionString:process.env.DATABASE_URL});const q=`WITH idx AS (SELECT embedding_model,dimensions,pending_count FROM member_index_state WHERE provider = $1) SELECT (SELECT COUNT(*)::integer FROM club.member_matching_source) AS site_eligible,(SELECT COUNT(*)::integer FROM members WHERE source = $2 AND active) AS active_web,(SELECT COUNT(*)::integer FROM members WHERE source = $3 AND active) AS active_mock,COALESCE((SELECT pending_count FROM idx),-1)::integer AS pending_count,COALESCE((SELECT dimensions FROM idx),0)::integer AS dimensions,(SELECT COUNT(*)::integer FROM members AS m INNER JOIN member_embeddings AS e ON e.member_id=m.member_id INNER JOIN idx ON e.model=idx.embedding_model AND e.dimensions=idx.dimensions WHERE m.source=$2 AND m.active AND e.content_hash=m.content_hash) AS indexed_current_web FROM (SELECT 1) AS singleton`;const{rows}=await p.query(q,["postgres","web","mock"]);console.table(rows);await p.end()'
```

Критерии после завершившихся snapshot/index циклов:

- `site_eligible` увеличился относительно baseline ровно на 23;
- `active_web = site_eligible`;
- `pending_count = 0`;
- `dimensions = 1536`;
- `indexed_current_web = active_web`;
- `active_mock = 0`.

Если любой count не совпадает, не запускайте smoke `#запрос`, не реактивируйте
mocks и не делайте повторный import с новым batch ID. Сначала проверьте
`member_source_state`, `member_index_state`, безопасные error classes и site-side
batch status.

## Timeweb: production checklist

После этого подтверждения выполните шаги по порядку:

1. Создайте один ключ AI Gateway и сохраните его как `TIMEWEB_AI_TOKEN`.
2. Для задеплоенного `597be1c` подтвердите `openai/gpt-4.1-mini` через `/models` и убедитесь, что `openai/text-embedding-3-large` возвращает 1536 значений при передаче `dimensions: 1536`. Локальный latency-WIP переключает defaults на `openai/gpt-5.6-luna` и `openai/text-embedding-3-small`; это изменение нельзя деплоить без полного release gate и переиндексации карточек.
3. Создайте Managed PostgreSQL с pgvector. Для подключения по private IP добавьте App Platform и базу в одну приватную сеть и используйте RFC1918-адрес в `DATABASE_URL`; для подключения по домену или публичному IP используйте защищённый URL.
4. Текущий production использует семь обязательных переменных: `BOT_TOKEN`, `TARGET_CHAT_ID`, `AI_RADAR_THREAD_ID`, `THREAD_SUMMARY_THREAD_ID`, `TRACKED_THREAD_IDS`, `TIMEWEB_AI_TOKEN`, `DATABASE_URL`. Перед deploy Topic Digest consumer добавьте восьмую обязательную `DIGEST_IMPORT_ENABLED=false`; включайте её только после проверки producer migration, view и grants. Необязательный `TELEGRAM_PROXY_VLESS_URL` добавляется только после отдельного согласования proxy rollout; значение — полный VLESS URI, его нельзя печатать, коммитить или передавать в обычные логи. Необязательный `PRIVATE_TEST_ADMIN_ID` включает `/test_request` только для одного точного Telegram user ID; значение также не печатается и не коммитится.
5. Разверните один экземпляр бота и проверьте `/start`, затем `/status` в целевой группе от неанонимного администратора. В текущем коде `/status` в личке не подтверждает права администратора клуба.
6. Один раз запустите `node dist/member.seed.js --allow-production` из консоли приложения, чтобы добавить 20 временных карточек. Production-образ не содержит dev dependency `tsx`, поэтому `npm run seed:members` внутри контейнера не является правильной командой.
7. Проверьте `#запрос` на трёх репрезентативных запросах и убедитесь, что каждый ответ содержит 3–5 упоминаний.

Для Managed PostgreSQL приложение отключает TLS только для loopback и RFC1918 private IPv4 (`10/8`, `172.16/12`, `192.168/16`). Такое подключение допустимо только внутри общей приватной сети Timeweb. Для доменов, публичных IP и остальных адресов приложение включает строгий TLS и проверяет цепочку по сертификату `config/timeweb-cloud-ca.crt`.

В App Platform должен работать ровно один экземпляр для одного `BOT_TOKEN`, поскольку Telegram long polling не допускает конкурентные процессы. Контейнеры App Platform заменяемы; данные остаются в Managed PostgreSQL.

Приложение не поднимает HTTP-сервер. Строка deploy log `No HTTP ports discovered` нормальна для этого worker, если далее Timeweb пишет `App is healthy` и `Deploy succeeded`.

Ожидаемый app log успешного старта:

```text
PostgreSQL migrations complete
Starting bot...
Bot is running (long-polling mode)
Scheduler started
Initial member source sync attempt finished
```

При `DIGEST_IMPORT_ENABLED=true` после запуска dispatcher-а дополнительно ожидается
безопасная строка `Digest importer started`.

## Topic Digest consumer и исторический инцидент 2026-08-23

В этой проверенной ветке бот больше не запускает digest cron и не генерирует
выпуск. При включённом kill switch он каждые 30 секунд читает
`digest.telegram_issue_source`, валидирует `PublishedDigest v3/v4` и ставит один Rich
Message на `digestId` в outbox. Сводка тем остаётся cron-задачей; cron выражения
интерпретируются в UTC.

Поддержка редакционного v4 проверена локально и требует отдельного deploy. Перед
началом публикации v4 разверните совместимые bot/site consumers и примените
producer owner migration `002_editorial_publication_v4.sql`. Новая миграция бота
или env-переменная для v4 не нужна. Исторические v3 outbox rows доставляются как
раньше; текущие lease, backoff и origin idempotency сохраняются.

Локальное исправление от 2026-10-21 перед отправкой скачивает исходные файлы в RAM
и загружает их multipart через существующий Telegram transport. Новые env и
миграции не требуются; до явного deploy это не production-поведение. Невалидный
или постоянно недоступный файл исключается отдельно, доступные медиа сохраняются.
Временный сбой скачивания возвращает `telegram-media-unavailable` на первых двух
outbox-попытках; третья публикует доступную часть. Событие `digest-media-prepared`
показывает requested/prepared/omitted counts, transient/permanent counts, категории
причин, объём и длительность без URL или raw errors. `digest-media-fallback`
фиксирует одну дополнительную отправку без всех медиа после окончательного API 400.
Transport/429/5xx при самой отправке продолжают отложенные повторы без немедленного
второго сообщения. Успех подготовки не подтверждает доставку; её подтверждает
`Scheduled publication chunk delivered`.

Расписание:

| Pipeline | Триггер | Время |
|---|---:|---:|
| Topic Digest delivery | poll producer view | каждые 30 секунд |
| Сводка тем | `30 6 * * *` | 09:30 МСК |

Production `597be1c` всё ещё содержит legacy digest cron и старое `30 3 * * *`
для сводки (06:30 МСК), пока эта ветка не будет явно развёрнута.

Topic Digest и сводка намеренно отправляются в один Telegram forum topic. Совпадение target thread для этих pipeline является штатной конфигурацией.

23 августа оба scheduled pipeline успешно дошли до LLM, но не опубликовали результат:

- Сводка выполнила три fallback-вызова после того, как Timeweb AI Gateway отклонил `json_schema` с HTTP 400. Два результата не прошли локальную schema-валидацию, один был успешным.
- После формирования сводки первоначальный Telegram `sendMessage` и retry через 3 секунды завершились `Network request for 'sendMessage' failed` с `error_code=no-code`.
- AI-радар в 09:00 дошёл до `AI filtering complete` и `Digest ready`, но обе попытки Telegram `sendMessage` завершились такой же транспортной ошибкой.
- В обоих случаях Telegram не вернул API error code. Это отличает сетевой сбой до ответа Telegram от ошибок permissions, chat ID или thread ID.
- Job state меняется только после подтверждённой доставки, поэтому состояния обоих pipeline не продвинулись. Однако scheduler не делает отложенный автоматический повтор после исчерпания встроенного retry.

В реализованной ветке final payload сохраняется в PostgreSQL outbox до первого Telegram request. Dispatcher сохраняет результат каждого chunk и повторяет transport/5xx/429 ошибки с persisted backoff `3s → 15s → 1m → 5m → 15m → 30m` до следующей полуночи МСК. Не-429 4xx переводят публикацию в `failed`; просроченные публикации — в `expired`. В обоих случаях администратор целевой группы запускает `/retry_publications [digest|summary|all]`; это повторяет только сохранённую доставку и не вызывает LLM. `/status` показывает только безопасные counts очереди.

## Telegram egress через Amsterdam VLESS (локальный WIP до deploy)

При заданном `TELEGRAM_PROXY_VLESS_URL` процесс запускает bundled Xray, ждёт loopback SOCKS и направляет через него только grammY. Проверка после deploy — `getMe` в startup/preflight и успешная доставка существующей outbox-публикации через `/retry_publications digest`; ручных команд генерации дайджеста в этой ветке нет. Если прокси не стартует или Telegram всё ещё недоступен, удалите только optional secret и сделайте rollback приложения: direct mode будет восстановлен, а сохранённая публикация останется в outbox. Личный mobile URI не используется ботом; его ротация и ротация bot URI выполняются независимо.

Отправка является at-least-once: обрыв сети после того, как Telegram принял запрос, нельзя надёжно отличить от неполученного сообщения. Поэтому при recovery возможен один дубликат конкретного chunk. Terminal записи очищаются через семь дней.

Timeweb AI Gateway в инциденте отвергал `json_schema` с 400. Локальный WIP кэширует эту capability по endpoint/model и после первого rejection использует `json_object` сразу; malformed/schema-invalid/all-hallucinated output получает ровно одну повторную генерацию. Это не меняет production до deploy.

Ранние повторяющиеся записи `Missing required environment variable: AI_API_KEY` и `PostgreSQL migrations failed` относятся к предыдущему образу с устаревшим env-контрактом. При анализе текущего процесса отсчитывайте boot от последовательности `PostgreSQL migrations complete` → `Starting bot...` → `Bot is running`.

## Проверка `#запрос`

После тестового сообщения проверьте последние записи из консоли приложения:

```bash
node --input-type=module -e 'import{Pool}from"pg";const p=new Pool({connectionString:process.env.DATABASE_URL});const{rows}=await p.query("SELECT thread_id,tg_message_id,status,match_count,error_code,started_at,completed_at FROM member_requests ORDER BY started_at DESC LIMIT 10");console.table(rows);await p.end()'
```

- Нет строки: сообщение не прошло extractor. Проверяйте `TARGET_CHAT_ID`, forum topic, `message_thread_id` и точную hashtag entity `#запрос`.
- `processing`: pipeline ещё выполняется.
- `completed`: Telegram подтвердил итоговый ответ; `match_count` должен быть от 3 до 5.
- `no_match`: после evidence-проверки осталось меньше трёх кандидатов.
- `failed`: используйте `error_code` и app logs, не выводя query или credentials.

После будущего deploy событие `member-match-rerank` различает model selection и
структурное отбрасывание безопасными счётчиками. `unknownEvidenceCount > 0` или
`schemaValid=false` вместе с `retryUsed=true` означает, что matcher использовал
единственный validation retry. Событие не содержит query, profile, evidence,
member IDs, usernames или provider response.

Два разных `tg_message_id` — два реальных Telegram-сообщения, а не повторная обработка одного update. При production-проверке 2026-08-22 успешный запрос занял около 139 секунд, а второй почти одновременный запрос завершился `processing-failed` примерно через 269 секунд. Это исходная точка для latency-патча, а не целевая производительность.

## Приватная проверка подбора

После настройки `PRIVATE_TEST_ADMIN_ID` владелец отправляет боту в личном чате:

```text
/test_request Ищу специалиста по B2B-продажам
```

Команда сначала показывает `⏳ Ищу подходящих участников…`, затем редактирует это
сообщение. Она допускает один grounded-кандидат, сохраняет лимит пять и разрешает
показать карточку владельца. Другой пользователь и вызов в группе не получают
ответа. При пустой переменной команда не регистрируется. Публичный `#запрос`
по-прежнему исключает автора по Telegram ID. LLM выбирает участника и `evidenceId`
из подготовленных кодом точных фрагментов анкеты. Код проверяет принадлежность ID
участнику и показывает исходный substring из `profileText`; свободный LLM-пересказ
в Telegram не публикуется. Структурно невалидный ответ повторяется не более одного
раза, а валидный пустой ответ не повторяется.

Это smoke реального embedding → PostgreSQL/pgvector → LLM reranking pipeline, но
не smoke таблицы `member_requests`: приватные команды не создают в ней строк. После
вызова проверяйте безопасные app logs и count-only `/status`, не выводя значение
переменной, текст запроса, анкеты или embeddings. Публичный `#запрос` продолжает
требовать минимум три валидных совпадения.

## Запуск расширенного помощника (реализация 21 октября, пока без подтверждения deploy)

1. Разверните изменения платформы с `/api/bot/knowledge`. Используется уже
   настроенный `CLUB_MATERIALS_TOKEN`; контракт `/api/bot/materials` не изменён.
   Каталог FAQ расположен в `src/lib/bot-knowledge/catalog.ts` платформы.
   В нём 12 проверенных записей со сроком до 19 января 2027 года: перед продлением
   перепроверьте факты и ссылки, затем обновите даты обычным коммитом и деплоем.
2. Разверните бот одним экземпляром. Миграция 6 создаст таблицы `assistant_*`
   и индекс поиска сообщений автоматически через существующий Dockerfile.
   Новых env нет: нужны действующие `CLUB_MATERIALS_URL`, `CLUB_MATERIALS_TOKEN`,
   для личного теста — `PRIVATE_TEST_ADMIN_ID`. Не запускайте mock seed.
3. В личке владельца проверьте «Незаменимый, как опубликовать приложение?», затем
   reply «А без Vercel?», кнопку другого действия и «Помогло». Ещё два примера:
   «Незаменимый, найди человека с опытом n8n» и «Незаменимый, как заполнить анкету?».
   Для людей нужна успешная синхронизация настоящих анкет; при её отсутствии
   помощник сообщает о недоступности каталога, не подставляет mock-профили.
4. В одном отслеживаемом топике проверьте «Незаменимый, где обсуждали деплой?»
   и «Незаменимый, помоги разобраться с задачей: сделать бота». История доступна
   только в топике и только по сообщениям, уже сохранённым capture.
5. Инициатива выключена по умолчанию. Для пилота администратор пишет в выбранном
   топике `/assistant_mode pilot`. Недельный отчёт с явной просьбой получит
   предложение не раньше пяти минут, если никто не ответил и лимиты допускают.
   Проверяйте в 10:00–20:00 МСК. После кнопки запускается выбранный поиск.
6. `/assistant_mode invoked` возвращает только обращения; `/assistant_mode off`
   останавливает помощника в топике, отменяет незавершённую работу и сессии.
   Участник может отключить инициативу себе через `/assistant_hints off`.
   Эти настройки сохраняются после перезапуска. Они не управляют дайджестом,
   сводками и legacy `#запрос`.

Поиск и выбор кнопками расходуют до шести действий на человека и 40 на чат
в сутки МСК. Сессия — 30 минут и три действия. FAQ, меню и оценки бесплатны.
Ошибки поиска также расходуют резервацию; повторная доставка готового ответа
модель не запускает. При правке задачи начните новое обращение: старая сессия
отменяется. Если placeholder завис, проверьте безопасные события
`assistant-ack-failed`, `assistant-action-failed`, `assistant-delivery-failed`,
`assistant-tick-failed`; не выводите `query`, `payload`, токены и содержимое анкет.

Для rollback помощника сначала выключите его в топиках. При возврате предыдущего
образа оставьте аддитивную миграцию 6 и остальные данные на месте. Наличие новых
таблиц не включает старому образу новые сценарии.

## Rollback

Для остановки consumer-а без rollback сначала установите
`DIGEST_IMPORT_ENABLED=false` и перезапустите один экземпляр worker-а. Producer и
веб-архив при этом продолжают работать, а уже сохранённые outbox rows не удаляются.
Для code rollback разверните предыдущий commit приложения. Аддитивную migration 4
(`message_format`, `origin_digest_id`) и Managed PostgreSQL оставьте без изменений;
не удаляйте producer view и не ротируйте credentials. Не реактивируйте legacy
RSS/LLM radar автоматически: это отдельное осознанное изменение, а не rollback
consumer-а.

## Диагностика и безопасность

- `/status` показывает последнее подтверждённое состояние digest delivery, count-only outbox/web source/index state и аптайм. Для web-каталога он выводит только счётчики, timestamp, generation и embedding model; анкеты, Telegram ID, canonical document, URLs, credentials и raw errors не выводятся. Ошибка чтения статуса даёт `нет данных` и не отменяет административную команду.
- `/status` в текущей реализации разрешён только неанонимному администратору того group/supergroup, где отправлена команда. DM всегда получает отказ.
- При Telegram 409 найдите второй процесс с тем же токеном.
- `Network request for 'sendMessage' failed` без Telegram error code означает транспортный сбой до ответа Telegram. Если далее есть `Telegram sendMessage ok (after retry)`, отправка восстановилась автоматически.
- В Timeweb используйте **Логи приложения** для runtime-событий. Deploy logs подтверждают только сборку и lifecycle контейнера, а dashboard показывает ресурсы, не бизнес-этапы.
- Тексты сообщений, профили, embeddings, ключи и database URLs не должны попадать в Git или обычные логи.
- Запросы и карточки обрабатываются через Timeweb AI Gateway. Перед загрузкой реальных профилей получите информированное согласие участников и проверьте применимые требования к персональным данным и трансграничной передаче с профильным юристом.
