# Результат 1.1

Рішення main: `openspec/changes/fix-raf-codex-report-not-delivered-2026-11-28/tasks.md#1.1`.
База RAF: `ac0fbf356086b37e396c290d3b41cc6cb9e38e9a`.

Виправлено доведену регресію приймання наявного succeeded після смерті launch worker.
Причину зникнення `foico27e-2.1.json` у вихідному запуску **не встановлено**.
Ці висновки не ототожнюються: новий fixture відтворює втрату watcher і пізній файл,
але не відтворює зникнення файлу вихідного інциденту.

## Рішення main та межі

Після повідомлення про видалені артефакти main дозволив завершити дослідження з
висновком «причина не встановлена» без спекулятивної production-правки та додати
діагностику втрати watcher. Після встановлення конкретного пропуску через
`!gitAllowed()` main уточнив: «Виправ саме це: RED на agent-report-orphan,
відновлення прийняття за чинним контрактом, GREEN»; зникнення файлу лишити
невстановленим. Це рішення main, не цитата власника. Реалізація відповідає
чинному `projects/raf/agent-report`: приймання наявного звіту командами/worker,
одноразова публікація результату та збереження відмови. Service не отримав
watcher: `projects/raf/background-runtime` відносить цю роботу до launch worker
і команд, а не до служби.

## Факти вихідного запуску

- `original-report-write.json` містить адресний витяг рядка 571 з rollout,
  шлях джерела та SHA-256. О 2026-11-27 12:00:08.290Z Python завершився кодом 0
  після `fsync` та `os.replace(tmp,path)` на абсолютний reportPath. Це підтверджує
  запис у видимому Codex середовищі; незалежного host-спостереження появи файла немає.
- Main перед close особисто бачив brief та службові каталоги, але не JSON.
  Run-каталог і tmux pane згодом видалені його close. Час виходу worker невідомий.
  Збережений main session row: `openspec/changes/fix-raf-codex-report-not-delivered-2026-11-28/evidence/main-session-row.json`.
  Worker PID 2804285 належав `runProductionWorker` слота raf-main-b, runner PID
  2804316. Запуск 11:19:45 відбувся після handover служби о 11:00:28.
- `codex-raf-results-*` належить `src/codex-raf-command-access.ts`: це stdout,
  stderr і receipt виконання дозволених команд, не reportPath. Mtime 11:58
  відповідає попередній доставці через цей канал; він не доводить запис звіту туди.

## Аудит видалення та lifecycle

- `src/agent-report.ts:readReportSnapshot/createAgentReportWatcher` читають файл;
  не перейменовують і не споживають його перед валідацією. Production
  `reportPorts.fs.removeTree` є no-op. `src/report-rejection.ts` зберігає відмову
  в SQLite; reportPath не видаляє. Fixture перевіряє збереження байтів після прийняття.
- `src/codex-sandbox.ts:prepareCodexSandbox` дозволяє запис у runDirectory;
  cleanup прибирає helper і порожні mountpoints, не JSON. Native Linux sandbox
  fixture з тією ж Python-послідовністю проходив ще до production-виправлення.
- `src/startup-context-lifecycle.ts:finalizeStartupContextRun` (виклик
  removeRunDirectory) та `src/startup-context-runtime.ts` прибирають весь
  каталог після підтвердженого виходу й фіналізації. `cleanupUnstarted` та
  `cleanQueuedReport` у production-runtime відмовляються прибирати running launch.
  Це не пояснює окремо відсутній JSON поруч із brief до close.
- Watcher живе у launch worker через `runLaunchWrapper`, не в service. Restart
  service не відновлює watcher і не має це робити за чинним контрактом.
  Смерть worker зупиняє watcher, тоді як tmux runner може лишитися живим.
- Доведена помилка поточної бази: `acceptPendingReport` повертав session для
  валідного succeeded при `!gitAllowed()`. CLI-команди виконуються в цьому
  режимі, тому orphaned JSON лишався неприйнятим. Це не доводить, що саме ця
  версія коду чи ця послідовність спричинили зникнення історичного файла.

## Реалізація і читабельність

- `src/production-report-worker.ts:reconcileReportWithWorker` передає конкретні
  context/runId та очікує результат дочірнього worker. `runReportRecoveryWorker`
  перевіряє той самий HOME/state/tmp, утримує generation lease, відкриває SQLite,
  викликає чинне приймання й звільняє ресурси. CLI не виконує Git; worker виконує
  існуючу процедуру checkbox commit. Ні runner, ні його модель/effort не змінюються.
- `src/production-runtime.ts:acceptPendingReport` делегує лише наявний валідний
  succeeded та перечитує durable session після завершення worker.
  `reconcileProductionReports` може обробити точний runId; нових таймаутів,
  правил звіту, service-процесів чи автоматичного перезапуску runner немає.
- `src/agent-control.ts:exitedReportWatcher`, `ps`, `closeSelected` показують
  `reconciliation.code=REPORT_WATCHER_EXITED` за підтвердженого виходу worker,
  живого runner та відсутнього прийнятого результату. Unknown identity не
  прирівнюється до смерті; persisted lifecycle і події не змінюються діагностикою.
  У відповіді close це спостереження перед закриттям, не статус уже закритого runner.
- Самоперевірка за `core/process/modularity-and-reuse`: область — названі
  функції, новий fixture та доданий тест agent-control. Входи, побічні ефекти,
  обробка помилок і cleanup простежуються через явні аргументи й await/finally.
  Delegation виділено з великого runtime у самостійний компонент; одноразове
  приймання, блокування checkbox writer та доставку подій не дубльовано.
  Перевірювана ревізія — база вище плюс файли/хеші `tested-workspace.json`.
  Остаточні commit OID перелічені в JSON-звіті виконавця.

## Перевірки

Стабільна група `fix-raf-codex-report-not-delivered-2026-11-28/report-delivery`.
Кінцевий відбір: `test/codex-report-delivery.test.ts`, `test/agent-control.test.ts`,
`test/agent-report-orphan.test.ts`. Останній файл не змінено.

| Доказ | Run ID | Фактичний результат |
| --- | --- | --- |
| red-TestRunResult.json | 702ca120-8dc5-40b7-946c-900981a8b23e | Native sandbox baseline passed; це НЕ доказ RED інциденту |
| confirmed-red-TestRunResult.json | 4702e214-77a8-4993-8729-ac856cf1fe26 | RED діагностики ps/close, два assertions |
| orphan-red-TestRunResult.json | 12d38b39-d001-4ac3-aaca-f075a9574e75 | RED приймання; три старі orphan-сценарії та новий late-report не проходять |
| orphan-green-TestRunResult.json | 4851424c-2ab5-41d6-b3b6-85d482bd386e | GREEN 46 тестів, CLI=0, child=0, group complete / nextAction complete |

GREEN: cleanup.complete=true, remainingPids=[], timedOut=false,
knownRed=[], unexecuted=[], unknown=[]. Чинний timeoutPolicy з conf/flow.json
не змінено. Native Codex sandbox перевіряє os.replace на reportPath; production
fixture вбиває worker, лишає runner живим, створює атомарний файл 0600 і запускає
новий CLI-процес. Перевірено приймання через ps та close, одноразові події,
checkbox commit і збереження rejected report з durable notice.

Повні незмінені TestRunResult скопійовано з оголошених RAF шляхів. `runs.json`
містить точні команди, SHA-256 доказів, child/CLI codes і стан агрегату.
`*-command-chunks.json` та `*-cli-output.log` зберігають весь отриманий вивід;
інструмент обрізав console output усіх test run. Він об'єднує stdout/stderr,
тому окремий byte-exact stderr відновити неможливо. Це явно позначено в
`*-cli.json`; повні файли TestRunResult не обрізані, stderr не був підставою повтору.

Проміжні невдалі прогони також збережені. Спершу synthetic fixture мав невалідний
runner transition після відбору одного runner, вимкнену synthetic модель та
неповний каталог команд brief. У test/agent-run-fixture.ts актуалізовано лише
ізольовані fixture settings. Далі виправлено дві помилки нового тестового harness
(форма ps-масиву і відокремлене завершення close). Ці збої не названі RED production.

Додаткова TypeScript-перевірка не чиста: 120 діагностик і на базі, і на кандидатові.
Базу витягнуто під TMPDIR та видалено після перевірки. Порівняння file/error-code
множин однакове, три текстові відмінності — порядок union types. У новому worker
та новому fixture помилок немає. Докази: targeted-typecheck.json,
baseline-typecheck.json, typecheck-comparison.json. Простий tsc --noEmit без
tsconfig спочатку повернув help/exit 1; він не видається за виконану перевірку.

Реєстр доповнено in-place штатним registrar; точні записи в registry.json.
Власник коміту conf/test-runs.json — main. Передача підтверджена receipt у
main-green-handoff.json; після цієї передачі склад групи не змінювався.
