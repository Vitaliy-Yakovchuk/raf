# Архівне закриття жуків, пункт 1.1

Рішення main: `openspec/changes/fix-raf-bug-sync-invalid-write-loop-2026-11-30/tasks.md#1-виправлення`.

## Причина

[Проєкція service.log, локальної бази й незавершених архівів](live-projection.json) показала 81 946 відмов `invalid-input` без ключа та 13 локальних записів зі статусом `rejected` у п'яти ще не оброблених архівах. Зокрема `projects/etchly/bug#5574106c-d591-4657-bc0e-ff0d9b926595` (ревізія 3) і `projects/etchly/bug#35800c21632e53022a0e8e55f44350c4917190e1b2d9f2f938d8812ee09ff679` (ревізія 4). Це кандидати зі знімка локальної бази. Сам журнал не дозволяє зіставити окремий живий виклик із ключем. Окремо журнал прямо ідентифікує повторні відсутні ключі в Dash і локальній базі.

Ланцюг служби йде від `startBugSyncService` через `closeArchivedBugsForHome` до `setStatus(fixed)`. `fixed` дозволений із `in_progress` і `awaiting_verification`; перехід `rejected → fixed` відхиляє контракт життєвого циклу. Джерела — `shared-libs-main/bugs-api/src/contract-v2.ts` на `eedb1cf0a1c964b37ebd9a570710494a5cda5193` і `dash-main/worker/src/bugs/v2-lifecycle.ts` на `80c312b2036bfa827aab135f93497e856878340b`. Відмова переривала обхід жуків поточного архіву. Архів лишався незавершеним, тому наступний цикл доходив до того самого запису й повторював попередні пошуки відсутніх жуків.

## Перевірка поведінки й читабельності

База raf — `86a822f813340505ea2c0f123e3adfc776b40a0c`. Файли викликів містять SHA й перелік робочих правок на кожному прогоні. `src/bug-sync.ts#createBugWriter` читає актуальний стан Dash, приймає вже закритий стан для архівного сценарію та перед записом звіряє ідентичність операції з ревізією й наявністю власної оренди. Після звільнення щойно взятої оренди зберігається ревізія з відповіді Dash. Повідомлення про нову відмову містить лише ключ, операцію, цільовий статус, ревізію й код. `src/close-archived-change-bugs.ts#closeArchivedChange` продовжує обхід після відмови й відмічає відсутній ключ у межах архіву. `observeArchivedChangeBugCloses` завантажує ці стани на початку циклу та зберігає зміни через атомарний запис архівної пам'яті у `src/close-archived-change-bugs-production.ts#fileMemory`. Старий файл без нових полів читається як порожній стан спроб. Операція CLI з явним статусом як і раніше передає його Dash.

| Прогін | CLI / child | Passed / knownRed / unexecuted / unknown | Стан і наступна дія |
| --- | --- | --- | --- |
| [RED](red-result.json), [команда](red-command.json) | 1 / 1 | 14 / 2 / 0 / 0 | `assertions-failed`, `idle`, `implement` |
| [Перший hotfix](initial-hotfix-result.json), [команда](initial-hotfix-command.json) | 1 / 1 | 40 / 1 / 0 / 0 | `assertions-failed`, `idle`, `fix-implementation` |
| [Цільовий hotfix](green-result.json), [команда](green-command.json) | 1 / 0 | 32 / 1 / 0 / 0 | `assertions-failed`, `idle`, `confirm-known-red` |

В усіх прогонах cleanup повний і без таймауту. Tool обрізав отриманий CLI-вивід. Збережені всі доступні chunks, код CLI та повні незмінені файли `TestRunResult`. RED показав повтор `2 !== 1` і окрему відмову для термінального стану. У цільовому прогоні пройшли всі три нові сценарії, включно з відновленням стану між циклами, записом після зміни ревізії та звільненням щойно взятої оренди. Живих записів у Dash кандидат не виконував.

Агрегат групи зберіг `test/bug-status-terminal.test.ts::awaiting_verification with an expired claim goes directly to fixed`. Цей тест викликає звичайний `setStatus` без архівної політики. У базі `createBugWriter` уже виключає `awaiting_verification` з повторного claim; `00a6dcdfad44d5ee39f5eb0610affb1c07999342` у фікстурі додав `lease-required` для простроченої оренди при переході в будь-який статус, крім `in_progress`. Ці дві умови дають ту саму відмову на базовому шляху за перевіркою коду. Окремого baseline-прогону цього тесту не було. Розбіжність стосується самостійного переходу з простроченою орендою, а група не видала GREEN.

[Точні записи реєстрації](unit-entries.json) внесені in-place реєстратором та вже зафіксовані raf auto в Orchestrator `b4d0263271f18dd21574fce4b65109bda08ea533`. [Патч плану](orchestrator-tasks.patch) застосовано in-place. Коміт плану відхилено з кодом 128 і `Read-only file system` для `/srv/dev/work/orchestrator/.git/index.lock`.
