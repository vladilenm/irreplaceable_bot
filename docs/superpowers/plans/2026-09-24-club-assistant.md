# «Незаменимый»: план поставки для архитектурного ревью

> **For agentic workers:** после утверждения проекта использовать `superpowers:executing-plans` для выполнения по проверяемым задачам. Делегирование не требуется; согласованный пользователем способ работы имеет приоритет.

**Статус:** proposed, выполнение не начато. Это последовательность инженерных задач и критериев приёмки к [спецификации](../specs/2026-09-24-club-assistant-design.md), без реализации в этом изменении. Подробные патчи пишутся по TDD после одобрения архитектуры, а не подменяют её ревью.

**Goal:** дать участникам клуба три ограниченных сценария помощи и редкие инициативные предложения без вызова LLM на обычные сообщения.

**Architecture:** один существующий worker; PostgreSQL хранит политику, очередь, кнопки, бюджеты и готовые ответы. Новая область `src/assistant/` использует текущие matching, Telegram transport и persistence. Никакого самостоятельного цикла инструментов модели.

**Tech Stack:** текущие Node.js 22+, TypeScript, grammY, PostgreSQL/pgvector, OpenAI-compatible transport, Zod, Vitest. Версии и embedding model в рамках задачи не обновляются.

## Общие ограничения

- Семь обязательных env-переменных остаются прежними; defaults — в `src/runtime-defaults.ts`, режим топика — в PostgreSQL.
- Один polling process на bot token. Никаких production seed, импорта экспорта, изменения анкет или реактивации mocks.
- Новый `people`: минимум 1, максимум 3; legacy `#запрос`: минимум 3, максимум 5.
- Порядок middleware: команды → legacy requests → assistant → terminal capture.
- История — только текущий включённый топик `TARGET_CHAT_ID`, до 90 дней.
- Лимиты и сроки из разделов 4, 5, 8, 9 спецификации — единый контракт. При пересмотре числа сначала изменить спецификацию и затем tests/defaults.
- Для каждого изменения: падающий тест поведения → минимальная реализация → focused tests → локальный тематический commit. Push/deploy отдельно разрешает владелец.
- До начала выполнить `git status --short --branch` и `git log --oneline --decorate -8`; не включать чужие изменения в коммиты. Текущий `main` уже содержит два локальных documentation commits.

## Контракты между задачами

Общие типы определяются в `src/assistant/types.ts`. Они не экспортируют Telegram Context, Pool или OpenAI SDK наружу.

| Контракт | Вход → выход |
|---|---|
| `evaluateAssistantInput(input, policy, session)` | Нормализованный update, policy, найденная owned session → `ignore | legacy | menu | invoke(action, query) | close | initiativeCandidate` |
| `AssistantRequestRepository.admit(input)` | Scope, origin, trigger key, bounded snapshot, action, quota class → `accepted(request) | duplicate(requestId) | busy | queue_full | limited` |
| `AssistantRequestRepository.claimNext(now)` | Время → `ClaimedRequest | null`; claim содержит lease generation и computation deadline |
| `AssistantRequestRepository.consumeAction(input)` | Token hash, caller scope, Telegram message id, now → разрешённый переход или `invalid | expired | forbidden | consumed` |
| `AssistantBudget.reserveAttempt(input)` | requestId, kind, ordinal, inputBytes, maxOutputTokens, now → reservation или `budget_exceeded` |
| `AssistantHistoryRepository.search(input)` | chat/thread, query, cutoff, limit → `HistoryHit[]` с оригинальными IDs, датами, hash и excerpt |
| `AssistantKnowledge.lookup(input)` | query, now → exact FAQ либо ранжированные catalog entries |
| `AssistantTools.run(input)` | action, bounded context, source scope, execution policy → `AssistantResult` |
| `revalidateAssistantSources(refs, scope, now)` | Сохранённые ссылки и область → доступные версии + отклонённые refs |
| `renderAssistantResult(result, sources)` | Проверенные блоки и сущности → bounded HTML, keyboard actions, source refs |
| `AssistantDelivery.dispatchDue(now)` | Время → только Telegram delivery attempts и сохранение их исходов |
| `AssistantRuntime.start()/stop()` | Lifecycle; stop прекращает новые claims, abort-ит HTTP и дожидается ограниченного drain |

`action = materials | people | help`; `origin = message | continuation | action | initiative`. `AssistantScope = { chatId, threadId, userId }`. `SourceRef` и `AssistantResult` определены разделом 7.3 спецификации; `outcome = answered | clarify | no_match | unavailable`.

Execution policy — общий AI-контракт, не зависимость ядра matcher от `src/assistant/`: `{ signal, deadlineAt, maxInputBytes, maxAttempts, beforeAttempt, afterAttempt }`. Hooks получают только численные границы и идентификатор попытки. В `requestJson` policy — опциональный третий аргумент; у embedding `embed(texts, policy?)`; у matcher — опциональное поле `execution` в options.

## A. Основание: права, состояние, бюджет и доставка

### Задача 1. Gate и policy без AI

**Файлы:** создать `src/assistant/types.ts`, `gate.ts`, `gate.test.ts`, `policy.repository.ts`, `policy.repository.test.ts`; изменить `src/runtime-defaults.ts` и добавить первую аддитивную миграцию в `src/db/migrations.ts` для topic settings/preferences. Номер выбирать по HEAD.

**Производит:** `evaluateAssistantInput`, persisted topic policy и opt-out. Пока не регистрировать публичный handler.

- [ ] Описать table-driven fixtures: имя в начале; название клуба в объявлении; имя внутри quote/code; реальная/чужая mention; `#помоги`; одновременный `#запрос`; reply на owned/чужую/просроченную session; edited/forwarded/bot/anonymous update; неизвестный топик; благодарность.
- [ ] Запустить `npx vitest run src/assistant/gate.test.ts src/assistant/policy.repository.test.ts`; зафиксировать ожидаемые failures отсутствующих gate/persistence.
- [ ] Реализовать чистый gate и параметризованные policy queries; off по умолчанию. Проверка права администратора привязана к TARGET_CHAT_ID.
- [ ] Повторить focused tests. Ни один тест не обращается к реальным Telegram/AI.
- [ ] Локально закоммитить только типы, defaults, policy/gate и их тесты.

**Приёмка:** постороннее сообщение не создаёт invocation; выбранный origin/action однозначен; mode и opt-out переживают создание нового repository instance.

### Задача 2. Durable admission, actions и квоты

**Файлы:** создать `src/assistant/requests.repository.ts`, `requests.repository.test.ts`, `budget.repository.ts`, `budget.repository.test.ts`, `budget.ts`, `budget.test.ts`; дополнить `src/db/migrations.ts`, `src/db/migrations.test.ts`, `src/persistence.ts`. Создать оставшиеся четыре таблицы спецификации, не переписывая старые migrations.

**Потребляет:** scope/action/policy из задачи 1. **Производит:** admit/claimNext/consumeAction, session grouping, budget reservations и readiness состояния.

- [ ] В PostgreSQL contract tests воспроизвести параллельные admit одного update, два callback одного шага, последний доступный слот очереди и последнюю квоту одновременно у двух запросов.
- [ ] Запустить `npx vitest run src/assistant/requests.repository.test.ts src/assistant/budget.repository.test.ts src/assistant/budget.test.ts` и подтвердить ожидаемые failures.
- [ ] Реализовать транзакции с единым порядком блокировок, уникальные ограничения, token hash/TTL, conditional lease updates, admission counters, физические попытки и неизвестный исход без refund.
- [ ] Проверить новый repository instance после имитации restart; fake clock через полночь МСК; истёкший session root; запрет чужого callback; три шага сессии; ограничения bytes/output.
- [ ] Запустить также `npx vitest run src/db/migrations.test.ts`; проверить миграции на чистой схеме и поверх текущих трёх миграций; локальный commit.

**Приёмка:** гонки не превышают лимиты, чужая кнопка не меняет состояние, рестарт не обнуляет квоты. Меню/точный FAQ используют free anti-flood, поиск — search admission; ACK принятой задачи не блокируется бесплатной квотой.

### Задача 3. Ограниченные AI-вызовы и подробный matcher result

**Файлы:** создать `src/ai-execution.ts`, `src/ai-execution.test.ts`; изменить `src/llm.ts`, `src/llm.test.ts`, `src/embeddings.ts`, `src/members.ts`, `src/request.matcher.ts`, `src/request.matcher.test.ts`, `src/members.repository.ts`, `src/members.repository.test.ts`; обновить затронутые test doubles.

**Потребляет:** budget hooks задачи 2. **Производит:** опциональная AI execution policy, `matchDetailed()`, source filter и чтение актуальных карточек по IDs. `MemberMatchOptions.source?: 'web'`; `MemberRepository.search` получает опциональный шестой аргумент `filter?: { source: 'web' }`, используемый до top-20.

- [ ] Добавить тесты физического подсчёта `json_schema → json_object`, единственного repair, исчерпанного cap, AbortSignal, late response, oversized payload и отсутствия SDK retry в assistant path.
- [ ] Запустить `npx vitest run src/ai-execution.test.ts src/llm.test.ts src/request.matcher.test.ts src/members.repository.test.ts`; ошибки должны указывать на отсутствующий контракт, не на live credentials.
- [ ] Добавить policy только как опциональную зависимость. Вынести общий matcher run; `matchDetailed()` добавляет evidenceId/contentHash/model, `match()` явно возвращает прежний `PublicMemberMatch[]`. Реализовать deterministic evidence packing без перенумерации ID.
- [ ] Проверить assistant minimum 1 и legacy minimum 3, запрет hallucinated evidence, актуальность content hash, исключение автора, web-only scope и отмену при остаточном deadline. Проверить, что indexer `embed(batch)` без policy сохраняет поведение.
- [ ] Выполнить focused tests, `npm run typecheck`; локальный commit.

**Приёмка:** неучтённых физических вызовов assistant нет; исчерпанный бюджет останавливает следующую попытку до HTTP; legacy вывод и индексирование не меняются.

### Задача 4. Worker и доставка с восстановлением

**Файлы:** создать `src/assistant/worker.ts`, `worker.test.ts`, `delivery.ts`, `delivery.test.ts`, `runtime.ts`; изменить `src/telegram.ts`, `src/telegram.test.ts`. Runtime пока не включать для пользователей.

**Потребляет:** repositories, budget, AI policy. **Производит:** обработка одного leased job, известный ack id перед computation, persisted result/edit retry, ограниченный stop/drain.

- [ ] Написать fault-injection tests: crash до send, после send до сохранения id, после сохранения результата до edit, неопределённый edit, 429 за пределами deadline, удалённый placeholder, истёкший lease и выключенный топик.
- [ ] Запустить `npx vitest run src/assistant/worker.test.ts src/assistant/delivery.test.ts src/telegram.test.ts` и подтвердить failures отсутствующих переходов.
- [ ] Реализовать state machine раздела 10. Не переиспользовать scheduled_publications для requests; initial send без blind retry, известное сообщение менять через edit.
- [ ] Под fake clock проверить queue TTL, computation deadline, backoff и восстановление ready без AI. Отдельно доказать: running после restart не генерируется повторно; late result не публикуется; stop завершается до pool.end.
- [ ] Повторить focused tests, `npm run typecheck`; локальный commit.

**Приёмка:** один ответ занимает один известный Telegram message; сетевая ошибка final edit не повторяет генерацию. Неизвестный initial send явно отражён как ack-uncertain.

## B. Рабочие явные обращения

### Задача 5. Каталог, история и проверяемые источники

**Файлы:** создать `src/assistant/knowledge.ts`, `knowledge.test.ts`, `history.repository.ts`, `history.repository.test.ts`, `sources.ts`, `sources.test.ts`, `render.ts`, `render.test.ts`, `config/club-knowledge.json`; добавить FTS index аддитивной миграцией; при необходимости расширить чтение сообщений в `src/messages.repository.ts` и его tests.

**Потребляет:** SourceRef/scope. **Производит:** точные FAQ, bounded search, повторная проверка версий и renderer.

- [ ] Сначала tests на пустой/невалидный/просроченный каталог; одинаковые слова в чужом и текущем топиках; сообщение за cutoff; русский текст вместе с названием инструмента; словарь «публикация приложения → деплой»; отсутствующий sourceId; изменённый hash; HTML/URL injection.
- [ ] Запустить `npx vitest run src/assistant/knowledge.test.ts src/assistant/history.repository.test.ts src/assistant/sources.test.ts src/assistant/render.test.ts` и подтвердить failures.
- [ ] Реализовать parameterized FTS и bounded context, source map и revalidation. Никаких HTTP-fetch из search. Renderer принимает структурированные блоки, подставляет code-owned ссылки и укладывает результат в лимит.
- [ ] Прогнать `EXPLAIN (ANALYZE, BUFFERS)` только на локальном синтетическом наборе; сохранить в review вывод об индексе и времени создания. Не считать production-версию PostgreSQL автоматически равной версии документации.
- [ ] Заполнить каталог только проверенными владельцем материалами. Если их ещё нет, оставить валидный пустой каталог, явно отразить недоступность FAQ и не объявлять этот источник готовым. Локальный commit после focused tests.

**Приёмка:** источник с нарушенным scope/hash/сроком не публикуется. Поиск не переносит контент из других топиков. Пустой каталог не ломает history/people.

### Задача 6. Три сценария и Telegram UX

**Файлы:** создать `src/assistant/tools.ts`, `tools.test.ts`, `handlers.ts`, `handlers.test.ts`, `prompts/assistant-materials.md`, `prompts/assistant-help.md`; дополнить `src/assistant/runtime.ts`; изменить `src/bot.ts`, `src/bot.test.ts`, `src/application.ts`, `src/application.test.ts`, `src/startup.ts`, `src/startup.test.ts`, `src/persistence.ts`. Актуальную точку runtime wiring подтвердить перед редактированием.

**Потребляет:** все компоненты A и источники задачи 5. **Производит:** режим invoked, три действия, продолжение разговора, feedback, команды управления.

- [ ] Написать end-to-end tests с фальшивыми Telegram/AI: обращение → ACK → источники → edit; пустое обращение → меню; callback → выполнение; уточнение → reply того же автора; выбор people сохраняет исходную задачу.
- [ ] Запустить `npx vitest run src/assistant/tools.test.ts src/assistant/handlers.test.ts src/bot.test.ts src/application.test.ts src/startup.test.ts`; подтвердить failures нового поведения.
- [ ] Реализовать tools по одному: exact FAQ без AI; materials с source selection; people через matchDetailed/minimum 1; help с единственным уточнением или тремя шагами. Не добавлять скрытый вызов people из help.
- [ ] Подключить handlers перед terminal capture, явный upsert принятого input, lifecycle и команды. Обновить `/start` так, чтобы новые действия показывались только в доступной области; в остальных контекстах не обещать недоступные функции.
- [ ] Проверить malicious source instructions, неверный JSON, конфликтующие источники, отсутствие каталога/индекса, turn limits, чужую кнопку, уход за пределы контекста. Повторить capture/legacy regressions и локально закоммитить.

**Приёмка:** можно отдельно включить invoked в тестовом топике и пройти все три сценария; обычные сообщения вызывают ноль новых AI-запросов. В production режимы по-прежнему off до отдельного решения о запуске.

## C. Согласованная редкая инициатива

### Задача 7. Недельная просьба → бесплатное предложение

**Файлы:** создать `src/assistant/initiative.ts`, `initiative.test.ts`; дополнить `gate.ts`, `handlers.ts`, `worker.ts`, `policy.repository.ts`, `requests.repository.ts` и их tests. `pilot` использовать только после готовности этого этапа.

**Потребляет:** рабочий invoked, persisted offers/actions/counters. **Производит:** выбранный владельцем сценарий инициативы.

- [ ] Написать fixtures на просьбу в отчёте; «помощь не требуется»; объявление администратора; прямое обращение к человеку; edited/forwarded post; прямой ответ за пять минут; отказ пользователя; полуночную границу и окно 10:00–20:00 МСК.
- [ ] Запустить `npx vitest run src/assistant/initiative.test.ts src/assistant/gate.test.ts src/assistant/handlers.test.ts` и подтвердить failures новых правил.
- [ ] Реализовать бесплатное сохранение кандидата, повторную проверку через пять минут, ограничение возраста 30 минут и атомарное резервирование group/day + user/seven-days перед отправкой. После неопределённого send слот не возвращать.
- [ ] Проверить restart, два одновременных кандидата, выключение pilot и кнопку «Не предлагать». Opt-out и feedback допустимы без запуска работы даже после выключения топика; compute callbacks при off запрещены.
- [ ] Доказать нулевое число AI-вызовов до нажатия пользователем кнопки и обычный metered flow после нажатия. Локальный commit.

**Приёмка:** не больше одного предложения на клуб в день, в обычных вопросах предложения не появляются, без нажатия AI не используется.

## D. Проверка и выпуск

### Задача 8. Retention, наблюдаемость, replay и release gate

**Файлы:** создать `src/assistant/retention.test.ts`, `src/assistant/eval.test.ts`, синтетические fixtures в `tests/fixtures/assistant/`; дополнить `src/scheduler.ts`, `src/scheduler.test.ts`, `/status` в `src/bot.ts`; обновить `README.md`, `docs/architecture.md`, `docs/operations.md`, `AGENTS.md` только в соответствии с проверенным состоянием.

**Потребляет:** A–C. **Производит:** доказательства функциональной готовности и отдельный runbook включения/отключения.

- [ ] Написать tests retention payload 24 часа, metadata семь дней, aggregate 30 дней и сохранения opt-out; log redaction; подсчёта rolling-seven-days metrics; отсутствия AI при невалидных триггерах.
- [ ] Подготовить синтетический eval-набор: не менее 30 gate cases, 15 retrieval cases и 10 случаев source/adversarial validation. Каждый пример содержит ожидаемые action, разрешённые source IDs и запреты; реальные тексты/авторы из экспорта не копируются.
- [ ] Прогнать deterministic replay на fixtures без сети. Для желаемого повторного чтения реального экспорта использовать отдельно указанный локальный файл и выводить только агрегаты; не включать файл или содержимое в Git и не отправлять экспорт в LLM целиком.
- [ ] Пройти focused tests и полный gate: `npm test`, `npm run typecheck`, `npm run build`, `git diff --check`. Проверить отсутствие изменений моделей, обязательного env-контракта и active mock fallback.
- [ ] Провести review diff: реализация соответствует спецификации, все defaults названы, миграции аддитивны, counter/lease races закрыты, тесты не обращаются к production.
- [ ] Локальный commit готовой реализации и документов. Представить пользователю результаты gate и список оставшихся условий запуска, без автоматического push/deploy.

**Функциональная приёмка:** все mandatory кейсы раздела 12 спецификации проходят; в синтетическом corpus для 15 retrieval cases релевантный источник должен попадать в top-6, а для отрицательных кейсов не должно быть выдуманных ссылок. Это проверка контракта, не обещание такой же полноты на всей истории клуба.

**После отдельного разрешения на deploy:** проверить один polling instance, миграции, источники и старые pipelines; включить invoked в одном отслеживаемом топике, выполнить заранее согласованные smoke обращения; затем отдельно включить pilot. Если каталог не наполнен, запуск не объявляет FAQ готовым. Для реальных source correctness и производительности нужен этот наблюдаемый smoke, а не только mocks.

**Откат:** `/assistant_mode off` в пилотном топике, убедиться в отсутствии pending assistant publications; при необходимости предыдущий образ приложения. Новые таблицы оставить, credentials и mocks не менять. Известный отправленный HTTP-запрос невозможно «отменить задним числом»; поздние результаты защищены fencing.

## Матрица покрытия для ревью

| Раздел спецификации | Задачи |
|---|---|
| 1–2: границы и выбранный подход | Все; ограниченный набор tools в 6 |
| 3: область, триггеры, маршрутизация | 1, 2, 6 |
| 4: сценарии и UX | 3, 4, 5, 6 |
| 5: инициатива | 7 |
| 6: интеграция и lifecycle | 3, 4, 6, 8 |
| 7: источники и поиск | 3, 5, 6 |
| 8: сохранение и права кнопок | 1, 2, 4, 8 |
| 9: бюджет и таймауты | 2, 3, 4 |
| 10: отказы и доставка | 4, 6, 7 |
| 11: приватность и наблюдаемость | 5, 6, 8 |
| 12–13: приёмка и решения | 8 и ревью владельца до начала выполнения |

Разрешение реализовать этот план не является разрешением на production rollout. До начала реализации владелец рассматривает спецификацию и при необходимости меняет решения; затем обновляются оба документа.
