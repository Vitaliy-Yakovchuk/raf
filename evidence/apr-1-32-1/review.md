# Рішення main: audit-process-rules/tasks.md#1.32.1

Аудит актуальності: дефект відповідає поточному тесту та core/process/test-first,
сценарій «Помилка в самому тесті». Нових вимог або змін flow немає.

Причина, доведена регресією: спільна Python-фікстура читала
os.environ['TMPDIR']; без змінної всі її споживачі завершуються KeyError до
реєстрації. Node test runner повідомляє AssertionError через stdout, тому
порожній stderr gate не виключає цього падіння. Журнали verify-q132 у брифі
не були доступні за вказаними відносними адресами; конкретне середовище
п'яти запусків main не спостерігалось. Повну активацію виконує main.

Виправлення: стандартний tempfile.TemporaryDirectory() вибирає доступну
тимчасову теку, враховуючи TMPDIR/TEMP. Новий тест видаляє TMPDIR з дочірнього
середовища, передаючи TEMP із приватної TMPDIR цього QA-прогону. Він перевіряє
успішну реєстрацію і збережений запис. Наявні конкурентні перевірки збережені.

Обидва прогони: workspace /srv/dev/work/orchestrator/raf-hotfix,
HEAD 1487edfc2cc02cae5e542f54dbc236d27aaa8656, незакомічений лише власний
test/test-run-registration.test.ts; стабільна група
audit-process-rules/test-run-registration, той самий файл, без --only.
RED містить додану регресію до виправлення фікстури; GREEN — виправлену фікстуру.

- RED: red-result.json, runId 0f842ac9-f9e3-49f1-97d1-8ab0f4137c94,
  assertions-failed, CLI 1, child exitCode 1. Єдиний knownRed — нова регресія,
  AssertionError з KeyError TMPDIR; setup/import failure немає.
  cleanup complete, timedOut false, unexecuted/unknown порожні,
  groupState idle, nextAction implement.
- GREEN: green-result.json, runId 94ce2522-7cba-4087-b7ef-764629d61364,
  passed, CLI 0, child exitCode 0, cleanup complete, timedOut false,
  timeoutCount 0, knownRed/unexecuted/unknown порожні,
  groupState complete, nextAction complete. Усі три тести пройшли.

Повні незмінені TestRunResult скопійовані з фактичної теки цього запуску.
Команди, CLI коди та отримані chunks — red-command.json / green-command.json.
RED tool output обрізано інструментом: збережені chunks не відновлюють відкинуте;
маркер шляху результату теж був обрізаний. Єдиний створений на той момент файл
test-run-96dbfa61-45bd-4f2f-b9d4-7f524cb2996b.json знайдено адресно у власній
теці запуску і скопійовано повністю. Його diagnostics не обрізані.
GREEN tool output повний. exec_command повертає змішані stdout/stderr;
окремий незмінений stderr CLI цей інтерфейс не надає. Окремого stderr не вигадано.

Самоперевірка читабельності: область — python helper, Python-фікстура та новий
тест у test/test-run-registration.test.ts. Вхідне середовище helper тепер явне,
побічний ефект обмежений дочірнім Python і тимчасовою конфігурацією.
Стандартний tempfile прибирає приховану обов'язкову залежність; нових абстракцій,
вкладеності, обмежень або змін production-коду немає. GREEN зберігає перевірки
writer lock, злиття inventory, відсутності дублікатів та сторонніх полів.
tasks.md не змінено; інші пункти відкриті, архівація не застосовується.
