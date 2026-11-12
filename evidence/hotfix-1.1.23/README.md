# Hotfix 1.1.23

## Доказ і межі

Host-знімки підтверджують pre-admission resource-wait через disk HOTFIX_ONLY: df має близько 44 GB, після двох живих test reservations і наступного estimate залишається близько 14.95 GB. Claims не stale. Попередній `observeReservedTestTree` завжди повертав `diskBytes: {}`, тому вже виділені блоки output рахувалися і в df, і в повній резервованій оцінці.

Виправлення зберігає до spawn baseline приватних output-каталогів у fenced claim. Admission вимірює поточні ексклюзивні allocated blocks понад baseline на тому самому volume; видалені файли перестають давати credit. Symlink, shared hardlink, невідома/змінена identity та помилка сканування не дають credit. Claims без baseline залишаються консервативними; жоден живий claim не видаляється.

Це не доводить усунення поточної черги: `/tmp` output scopes цих прогонів на іншому volume, старі claims без baseline. Окремий живий owner 4124685 після запису близько 11 GB споживає CPU без I/O. Snapshot `frcl-4124685-b.txt` показує лише `.raf-quality-source-*`, без execution copy; це локалізує проблему до materialize/snapshot/select, але не доводить конкретний цикл. Quality-код main-a і hotfix однаковий. Inspector не вмикався; цей залишок не виправлений. Main дозволив передати окремо дисковий GREEN.

## Перевірки

Стабільна група `fix-raf-cli-live-latency/test-disk-admission`: новий `test/test-run-disk-admission.test.ts`, наявні `test/test-run-admission-z465.test.ts`, `test/test-run-queue.test.ts`. RED відбір — перший файл. Повні незмінені TestRunResult лежать поруч; команди, SHA/dirty workspace, CLI code окремо від child code, runId, cleanup, timeout, залишки й наступні дії — `runs.json`.

RED `c2928e93-97ee-4af5-97f7-e3adfc14efa5` падає на assertion про подвійний облік allocated output. Setup-відмова `green-setup-refused.json` не є pass; причина — наявний z465 не був у unit inventory, запис виправлено без зміни групи. Остаточний GREEN `4b75f502-bf22-468d-aad3-a18388d522ec`: 38 passed, CLI/child 0, cleanup complete, timeout false, knownRed/unexecuted/unknown порожні, complete/complete. Повний фінальний stderr збережено; попередні tool outputs були обрізані, повний stderr не збережений, TestRunResult повні.

`npm run build` з власним ізольованим HOME/RAF_QA_HOME завершився з кодом 0. Це локальний build, не свідчення активації.

## Самоперевірка читабельності

Новий модуль має одну відповідальність: baseline і поточне спостереження run-owned диска. Обхід, перевірка root identity та підрахунок росту відокремлені; зовнішні ефекти — лише читання filesystem. Persist baseline виконується на чинному beforeSpawn fence, admission лише передає scope. Перевірено прямий потік, зрозумілі назви й conservative fallback без нових таймаутів або обмежень. Регресії перевіряють admission, видалення output, baseline, volume mapping, shared links, root identity і SQLite transport scope; assertions не залежать від інтервалів часу.

## Штатна передача main

Лише main має право активації. Після комітів коду й конфігурації, у вже підготовленому ізольованому QA HOME із QA main recipient:

```sh
node /srv/dev/work/orchestrator/raf-hotfix/evidence/hotfix-1.1.23/verify-candidate.mjs /absolute/prepared-qa-home qa-main-address
```

Скрипт викликає чинні `describeHotfixWorktree` і `verifyHotfixCandidate`: build, regression group через test run, runtime-import, help, agent ps/message, service start/ready/status/stop, snapshot fingerprints. Виводить абсолютний шлях `verified.json`; лише після успішного завершення main підставляє цей шлях:

```sh
node /srv/dev/work/orchestrator/raf-hotfix/scripts/activate-hotfix.ts /srv/dev/work/orchestrator /absolute/prepared-qa-home /absolute/verified.json
```

Активація використовує штатний A/B storage, перевіряє seals та живі leases; довільна заміна symlink не потрібна. QA HOME і recipient — обов'язкові підготовлені main передумови, не значення production HOME. Після активації main виконує handover і перенесення в develop за workspace-routing. Виконавець не запускав ці activation gates і switch.
