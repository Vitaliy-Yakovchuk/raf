# Злиття main у develop — 1.1

Рішення main: `openspec/changes/merge-raf-main-into-develop-2026-11-28/tasks.md#1.1`, уточнене повідомленнями main у цій сесії (збережено в `main-decisions.json`). Остаточний критерій: нових падінь щодо батьків немає. Перенесення через raf-hotfix скасоване main; fast-forward та активацію виконує main.

Merge-коміт: `a8de7cb5f0159d3e1603c111ace4fb32cf2a4301`. Батьки: develop `4a5f71845a0faf6a0530590f17501e4472d03335` та main `8494f7d5ded8367b527bb1dc88081fac89cb4886`. Початкове дерево не мало tracked-правок; сторонні untracked `conf/`, `mockups`, `raf-main` не включено. Main явно дозволив merge-коміт усім перевіреним індексом, оскільки Git не підтримує partial merge commit. Push, активація та перезапуск не виконувалися.

## Розв'язання конфліктів і читабельність

Область самоперевірки: дев'ять файлів у `resolution-vs-main.patch`; бази — обидва наведені батьки, результат — merge-коміт. Початкову production-реалізацію завершено до читання тестового конфлікту.

- `scripts/register-test-runs.py::main`: збережено develop-реалізацію цілком, включно з запуском `check-test-run-registration.ts` під writer lock до зміни конфігурації. Перевірка inventory з 4a5f71845 збереглася.
- `src/test-run-integration-profiles.ts::validateProfileInventories`: збережено `findInventoryConflict` develop та пріоритет явного preset із main. Джерело конфлікту й вибраний профіль визначаються явно.
- `src/recurring-reminders.ts::createRecurringReminderRepository` та `src/state-store.ts::openStateStore`: збережено функціональність recurring reminders і виправлення main з окремою attached SQLite базою. Основна схема лишається 20; суперечливий автоматично злитий bump до 21 усунуто разом із застарілою міграцією. Немає нового обмеження чи міграції.
- `src/startup-context-lifecycle.ts::reserveStartupContextReview`: збережено атомарне резервування через спеціалізований `reserveStartupContextReviewEvent` main; не дублюється SQL-транзакція develop. Тест поєднує перевірку відсутності чужих ID і захист від повторного резервування.
- `src/service-host.ts::createServicePorts` та `src/reminder-cli.ts`: збережено cleanup індексів main і потрібний імпорт читання файла.
- `src/test-runs.ts::runTestRun`: збережено main-порядок cleanup/finalization, обробку завершених Vitest-файлів та `finally` з unsubscribe. Додатково збережено develop-перевірку подій поза відбором і діагностику residual knownRed з `confirm-known-red`. Умова `confirmed` названа явно; повернення результату й звільнення підписки не дублюються.
- Конфліктні QA JSON обох сторін збережено незмінними: develop у вихідних `live-refusal.json`/`live-schedule.json`, main — у сусідніх `.main.json`.

Потоки даних та зміни стану в зачеплених компонентах простежуються за аргументами й доменними функціями; зайвих обгорток, нових таймаутів або користувацьких елементів не додано. `resolution-diff-check.json`: exit 0. Успадковані whitespace у старих evidence не редагувалися.

## Перевірки

Повні незмінені TestRunResult, команди, CLI code окремо від child exitCode, revision/dirty state, selection, cleanup, timeout, агрегат і nextAction наведено у `runs.json` та відповідних `*-result.json`, `*-command-chunks.json`, `*-cli-exit.json`. Інструмент урізав частину stdout/stderr; файли `*-stderr-observed.txt` чесно позначені як доступний об'єднаний вивід, не повний stderr. Повні TestRunResult збережено. Для двох результатів marker шляху випав із tool output; файл визначено серед нових артефактів власного запуску і звірено за group/selection/runId без повторного запуску.

- Inventory regression: `fix-raf-register-test-runs-duplicate-inventory-2026-11-28/registration`, 9 passed, CLI 0, child 0, runId `2e6cc51a-611c-42f7-a09c-fe9f48271f5a`, complete.
- Стабільна група злиття: `merge-raf-main-into-develop-2026-11-28/merged-modules`, 51 файл. Реєстрацію внесено in-place штатним реєстратором; точні доповнення — `registration.json`, conf-коміт підтвердив main.
- П'ять тематичних відборів на merge дали 796 passed (255 test-run, 104 state/reminder/hotfix, 213 commands, 72 quality, 152 runtime). У 70 тестах є старі assertions; точні ID всіх 70 підтверджено діагностикою батьків, нових 0 (`assertion-comparison.json`). Parent runId: develop `bed5612e-0271-453e-8eb5-b5473dd72fde`, main `b1e8d214-a47c-41ff-aedf-750c0dd11add`.
- Adapter: merge `7724342d-53c4-4ece-8b08-569cc580fdbe`, develop `3247ee0a-8c8f-4967-b484-fd3c8cea278a`, main `3b697085-c7ca-446a-a591-fcfd3f771f73` — timed-out, cleanup complete. 45 UNEXECUTED залишено як baseline за рішенням main. Початковий широкий прогін: `dbf4947f-b1da-4af7-8a36-1d8dee23f9be`.
- Typecheck всіх `src/*.ts` і `bin/*.ts` з однаковими прапорцями TypeScript 6.0.3: main 132, develop 133, merge 133 помилки; exit 2 у всіх. Нових помилок 0 (`typecheck-comparison.json`). Порівняння прибирає лише номери рядків/колонок, зберігає шлях, TS code та повідомлення. Тимчасові дерева батьків створено під `$TMPDIR`.

Група зберегла історію timeout і baseline failures; її raw outcome не називається GREEN. Під час parent-прогонів штатний ledger прибрав ID відсутніх у відповідному батьку файлів; первісні результати злиття збережені й саме вони використані в порівнянні. За остаточним рішенням main прийнято критерій відсутності нових падінь; старі 70 assertions у п'яти файлах і adapter-зависання main оформить окремою зміною. Після перевірок робоче дерево повернуто на develop. Галочку 1.1 ставить raf; archive до її підтвердження не виконано.
