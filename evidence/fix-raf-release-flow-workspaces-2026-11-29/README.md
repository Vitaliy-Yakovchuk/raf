# Виправлення робочих дерев релізного циклу

Рішення main: `openspec/changes/fix-raf-release-flow-workspaces-2026-11-29/tasks.md#1-виправлення`, пункт 1.1. Чинні вимоги: «Кандидат і продуктовий реліз» та «Термінове виправлення prod» в `projects/orchestrator/product-release-flow`.

- Позначка `[candidate]` після мітки етапу спрямовує призначення до гілки `candidate` у профілі проєкту. Hotfix продукту бере гілку `production`; Dash працює в `main`, raf у `hotfix`. Для призначення на `pre-release` чи `release` виклик `test run` цього самого проєкту використовує призначене дерево, з якого вже визначаються cwd runner-а й ключ групи.
- Точний [патч позначок](release-cycle-candidate-markers.patch) для пунктів release-cycle 1.1–1.5 передано main. [Записи груп](test-run-entries.json) внесені in-place через реєстратор у `conf/test-runs.json`; усі файли вже належали відповідним профілям.
- Самоперевірка читабельності. Вибір гілки зібрано в `branchFor`. `deriveTaskContext` один раз передає результат на перевірку чинного маршруту. Межі запису беруться з отриманого cwd. `runSandboxTestCommand` використовує те саме призначене дерево для релізних гілок, решта викликів користується чинним вибором від cwd. Маршрутні перевірки не змінено. Регресії називають очікувані гілки й перевіряють фактичний шлях або ключ запуску.

## Прогони

Робоче дерево `/srv/dev/work/orchestrator/raf-hotfix`, HEAD `107dbbc2b40ecb51cb6ed5f9aa6696e2834b6773`. На RED незакоміченими були два тестові файли. Незакомічені шляхи для GREEN зафіксовані в журналах команд. Інструмент обрізав консольний вивід. Скопійовані файли TestRunResult містять повні результати, а журнали зберігають отримані chunks і код CLI окремо від exitCode дочірнього процесу.

| Прогін | runId | Доказ |
| --- | --- | --- |
| RED, два файли. 4 цільові падіння і 15 падінь чинної тестової підготовки чи очікувань. CLI 1, child 1, idle, implement | `aafd75d7-728d-42ab-ae4b-351731755051` | [TestRunResult](red-result.json) · [Команда](red-command-chunks.json) |
| GREEN, п'ять unit-файлів, 176 пройшли. CLI 0, child 0, complete | `c09e711c-47ff-403c-95cc-06c3e9a40320` | [TestRunResult](green-result.json) · [Команда](green-command-chunks.json) |
| Інтеграція Git/FS/SQLite, 9 пройшли. CLI 0, child 0, complete | `ef94d868-843c-42d9-af5b-e8cd16abf9f4` | [TestRunResult](integration-result.json) · [Команда](integration-command-chunks.json) |

Обидва успішні прогони завершили cleanup, не мали таймаутів і залишили порожні knownRed, unexecuted та unknown. На RED — cleanup complete, без таймауту, 19 knownRed та порожні unexecuted і unknown.

Проміжні результати збережено окремо. [Перший hotfix](hotfix-before-fixture-update-result.json) прибрав усі чотири цільові падіння. Щоб відновити решту перевірок, тестова підміна OpenSpec відповідає на `--version`, а [очікування списку команд](hotfix-before-command-list-update-result.json) включає чинні підкоманди bug. [Паралельний запис реєстру](hotfix-config-concurrency-result.json) спричинив одноразову відмову до старту дочірнього процесу. Інтеграційна підготовка тепер [ініціалізує runner](integration-before-fixture-update-result.json) перед використанням SQLite і [компілює CLI-каталог](integration-before-catalog-update-result.json) за справжнім конфігом, залишаючи маршрути тестових дерев у fixture.
