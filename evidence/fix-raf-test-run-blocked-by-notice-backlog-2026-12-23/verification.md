# Перевірка 1.1. Черга звітів raf

Рішення main: openspec/changes/fix-raf-test-run-blocked-by-notice-backlog-2026-12-23/tasks.md#1.1. Підстави — Why і What Changes у proposal.md. Обхід черги виконується при резервуванні й звільненні групи. Початкова перевірка готовності поля може застаріти до фактичної доставки. RED підтвердив актуальність обох причин блокування й незакритих звітів.

Для hotfix потрібен **один коміт raf `2e89d1b25b93a7c58df7079013b5b85b819399e7`**. База develop `16f55b396b6d1ea90d9520ab6b92e51b0f9f5167`. Під час RED поверх бази були власні зміни `test/result-notice-backlog.test.ts` та `test/agent-close-z474.test.ts`, production-код залишався базовим. Перший implement охоплював також чотири файли src, production-fixture і worker-launch-busy-main. Фінальний implement перевірив незакомічений вміст усіх дев’яти файлів коміту hotfix у `/srv/dev/work/orchestrator/raf-develop`. Після нього код і тести не змінювалися. Документація, реєстр та докази не потрібні для перенесення виправлення. Перевірка живого середовища й архівація належать до 1.2.

## Прогони

Група `fix-raf-test-run-blocked-by-notice-backlog-2026-12-23/notice-backlog`, проєкт raf, профіль node. Для RED вибрані два файли. Для implement використано всі вісім із [реєстрації](registration.json), без --only. Обидві фази використовували один агрегат.

```sh
node /srv/dev/work/orchestrator/raf-main/bin/raf.ts test run --project raf --phase red --group fix-raf-test-run-blocked-by-notice-backlog-2026-12-23/notice-backlog --files test/result-notice-backlog.test.ts test/agent-close-z474.test.ts
node /srv/dev/work/orchestrator/raf-main/bin/raf.ts test run --project raf --phase implement --group fix-raf-test-run-blocked-by-notice-backlog-2026-12-23/notice-backlog
```

| JSON результату | runId | CLI / child | outcome | Пройшли / knownRed | groupState / nextAction |
|---|---|---|---|---|---|
| [Початковий RED](red-result.json) | 1b316937-c4a2-4fc6-aab7-8c6cf5fcb5c6 | 1 / 1 | assertions-failed | 4 / 6 | idle / implement |
| [Підтверджений RED](red-confirmed-result.json) | 0157ef3e-6945-4553-914b-b90a807dd995 | 1 / 1 | assertions-failed | 5 / 5 | idle / implement |
| [Перший implement](implement-result.json) | ab1ab789-9c2f-4d0c-8e34-8c57a1e2ada0 | 1 / 1 | assertions-failed | 101 / 2 | idle / fix-implementation |
| [GREEN](implement-final-result.json) | 998749d3-b185-4fcc-888b-c7751e03561b | 0 / 0 | passed | 103 / 0 | complete / complete |

У кожному результаті unexecuted і unknown порожні, timedOut=false, cleanup.complete=true, remainingPids=[], diagnosticSummary.truncated=false. Отримані фрагменти команди й окремі коди CLI збережені у [першому](red-command-chunks.json), [підтвердженому](red-confirmed-command-chunks.json), [проміжному](implement-command-chunks.json) й [фінальному](implement-final-command-chunks.json) журналах. Інструмент обрізав суміщений потік stdout/stderr усіх чотирьох прогонів. [Доступні рядки stderr та коди](cli.json) не відновлюють відкинутого. Для GREEN рядок шляху не потрапив у вивід. Ідентичність `/home/dev/.raf/tmp/16a0e916-5148-4744-b211-205405dc4c44/test-run-bb1d34bb-e9de-4a6e-9979-9ea7d55ac115.json` перевірено за runId з виводу та group. Повні TestRunResult скопійовано побайтово, копії звірено через cmp. Між двома RED помилково передано шлях JSON як команду, [shell повернув 126](red-corrected-command-chunks.json), raf і тести тоді не запускалися.

## Спостереження й самоперевірка читабельності

- У першому RED тестовому екрану бракувало маркера активного Codex. Після його додавання контроль прямого повідомлення пройшов на базі. У підтвердженому RED два проходи для 50 звітів дали 100 викликів очікування замка. Обидва види відмови спричинили зайві спроби. Після close у станах finished та exited лишався pending.
- У `src/reminder-cli.ts:339–398` функція settleResultNotices зберігає заблокованих одержувачів лише в межах одного sweep. Після відмови наступні рядки такого адресата пропускаються до claim. Інші адресати продовжують роботу. Прапорець skipBusyComposer явно проходить через AgentControlService.message (`src/agent-control.ts:219–242`) і transport.deliver (`src/production-runtime.ts:944–973`) у deliverWithLease (`src/message-delivery.ts:83–102`). За зайнятого замка sweep повертає відмову до delay, пряме повідомлення зберігає очікування. Отриманий замок звільняється у finally.
- `test/result-notice-backlog.test.ts:36–127` виконує шлях test run через реальну SQLite-чергу з тестовим запуском дочірньої команди. Окремий процес тримає flock. Тести підтвердили запуск без очікувань і читання поля під замком, одну спробу на прохід, збереження чернетки, доставку всіх 50 різних звітів по одному разу після звільнення поля й повторного обходу. Перевірено також нерозпізнане поле та доставку іншому адресату.
- Авторизована адреса closedBy передається з `src/production-runtime.ts:830–837,1700–1702` через closeSelected і reconcile у `src/agent-control.ts:138–156,309–340`. Уже завершена сесія очищається без повторної фіналізації. Для exited очищення передує deliverResults (`src/production-runtime.ts:813–814`). У `src/reminder-cli.ts:422–433` окремі умови обмежують нову дію власним ненадісланим результатом main і конкретним runId. Уже вставлений текст зберігає попередній захист від повтору. Обидва шляхи перевірені в `test/agent-close-z474.test.ts:151–192`.
- `test/worker-launch-busy-main.test.ts:85–112` запускає двох воркерів через prepareWorkerLaunches з копією raf-main-a. Перевірено стан **alive** для identity із service.json після запуску й **dead** для тієї ж identity після прибирання. Раніше спільна fixture прибирала tmux і відстежувані процеси, пропускаючи службу. Тепер stopFixtureService у `test/production-fixture.ts:123–139` використовує штатний stop з каталогом і сокетом тестового HOME до видалення дерева, зокрема при помилці тесту. Живу службу й старі процеси поза fixture не чіпали.
- Перший implement виявив у двох сценаріях L6 підрахунок усіх mkdtemp як коренів fixture. Валідація завдання теж створює тимчасовий каталог (`src/assignment-identity.ts:161,253`). У `test/production-fixture-cleanup.test.ts:78–82` перевірено рівно один корінь raf-prod-* і збережено вимогу видалити **всі** створені каталоги. Пройшли випадки успіху, помилки тіла й помилки підготовки. Перевірка git diff --check пройшла. Нових таймаутів, повторів, лімітів або перевірок вхідних даних немає.

## Реєстр і передача

[Доповнення raf](registration.json) внесені реєстратором in-place, збіг group і unitFiles перевірено у коміті Orchestrator `1b18a00cf58f54cf99764ddbf9a68b269c9cd375` автоматичної реєстрації. Він не належить виконавцю 1.1. [Разова передача main](registration-receipt.json) повернула CLI 1, MESSAGE_NOT_ACCEPTED через ненадісланий текст main. Підтвердження прийняття немає. Повтору не було, чернетку не змінено. Рекомендація CLI — перед повтором перевірити фактичне прийняття одержувачем.
