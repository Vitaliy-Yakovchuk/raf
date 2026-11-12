# 1.1.28: підготовка активації без блокування launch

Аудит: пункт актуальний на HEAD 15de04cbf8f94de449cac9999e60c76bc677bdeb; відповідає workspace-routing («Перевірений hotfix активується цілісно»): publisher серіалізується, busy slot із readers зберігається, switch атомарний. Зміна виправляє область lock, не змінює retry/таймаути/маршрути.

`activateMainSymlinkHotfix` тепер бере publisher writer lock, перевіряє кандидата й готує inactive slot; reader activation lock бере лише для повторної перевірки й публікації. `ProductionMainSymlinkStorage.withPublicationLock` для інших публікаторів/recovery бере locks у тому самому порядку. Підготовка та recovery не можуть паралельно змінити слот. Використано існуючий writer lock із перевіркою identity та reclaim; нових таймаутів немає.

## Перевірки

Стабільна група `fix-raf-cli-live-latency/activation-lock`; QA HOME у кожному повному TestRunResult незмінний. Команди: `node /srv/dev/work/orchestrator/raf-main/bin/raf.ts test run --project raf --phase <phase> --group fix-raf-cli-live-latency/activation-lock`. Початковий RED: phase red, `--files test/hotfix-activation-wait.test.ts`; GREEN: phase hotfix без files. Додаткова перевірка файлового lock: phase red, `--files test/main-slot-busy.test.ts`; остаточний GREEN: phase hotfix без files.

| Прогін | runId | outcome | passed | knownRed | groupState |
| --- | --- | --- | --- | --- | --- |
| red | 211144b4-c24b-4d15-a871-131426beadf8 | assertions-failed | 3 | 3 | idle |
| green | c06a2c4d-b9cc-4954-a3a7-4854376acec8 | passed | 64 | 0 | complete |
| lock-red | 0b0e25bd-32a1-4054-924d-6e201ce13798 | assertions-failed | 3 | 1 | idle |
| final-green | 884ef21e-80de-465e-9ff9-5ae9e02a73ff | passed | 65 | 0 | complete |

Початковий RED — саме assertion failures: writer очікується поза reader lock. Після RED у fixture додано нові lock ports без зміни assertions. Додатковий lock-red виявив ENOENT для ще не створеного control-каталогу; це setup-дефект нового коду, не первинний поведінковий RED. Виправлено створенням control перед publisher lock. Остаточна перевірка використовує реальні файлові locks: reader заходить під час preparation; інший publisher чекає; обидва lock прибрані після завершення.

CLI/child exit: RED 1/1, GREEN 0/0. У всіх cleanup.complete=true, timedOut=false, unexecuted/unknown=[]; остаточний knownRed=[], groupState=complete, nextAction=complete. Повні незмінені результати — `*.TestRunResult.json`; коди CLI — `*.cli-code`. Початковий stderr обрізаний інструментом, збережено явну позначку; повтору заради stderr не було. Інші stderr збережено із combined tool output у `*.stderr-tool-output.txt`, повні tool envelopes — `*.tool-result.json`. Облік resourceUsage partial/unknown не означає нульове споживання.

Прогони на HEAD 15de04cbf8f94de449cac9999e60c76bc677bdeb з власними незакоміченими змінами: initial RED лише нові тести; фінальний GREEN — патч `workspace.patch`. Build `HOME=<ізольований /tmp QA> RAF_QA_HOME=<той самий QA> npm run build`: CLI 0, логи build.stdout/build.stderr. git diff --check passed.

## Самоперевірка читабельності

База 15de04cbf8f94de449cac9999e60c76bc677bdeb; перевірена ревізія — власний workspace.patch до коміту. Область: activateMainSymlinkHotfix повністю, ProductionMainSymlinkStorage.withPreparationLock/withSwitchLock/withPublicationLock, експорт існуючого withWriterLock, додані тести у hotfix-activation-wait та main-slot-busy. Основний шлях явно розділяє підготовку, повторну перевірку та switch; назви locks показують їх призначення. Власник стану — storage; candidate/destination передаються явно. Альтернативи already-active, busy, main-changed та recovery збережені. Нових коментарів, лімітів та видимих користувачу елементів немає. GREEN і build перевіряють збереження поведінки; приймання main має перевірити цю саму область.

## Передача документів

Реєстр групи додано in-place: profileId node, files=[test/hotfix-activation-wait.test.ts,test/main-slot-busy.test.ts,test/main-symlink-release.test.ts]; unitFiles вже містив усі файли. conf/test-runs.json комітить main за процедурою. Спроба власного commit tasks.md завершилася CLI 128, read-only .git/index.lock (root-commit-error.txt). Точний патч — tasks.patch, передано main. Галочку 1.1.28 не змінював. Live activation/push не виконувались; це повноваження main.
