# Readiness Claude з діагностикою

Рішення main: `openspec/changes/fix-raf-readiness-status-diagnostics-2026-12-06/tasks.md#перевірка-11`, пункт 1.1.

Видиму частину екрана взято з `.last-screens/63241ecb-fc12-453b-b0d4-1a9ea90cd1af/last-screen.txt` із додатковим маскуванням приватних рядків. У фікстурі `test/fixtures/claude-status-63241ecb.txt` збережені заголовок `System diagnostics`, попередження й нижня межа діалогу. У тесті повну історію панелі змодельовано з призначеним або іншим UUID перед цією видимою частиною. Наявність рядка UUID в реальній історії панелі перевіряє main під час приймання кандидата.

Група `fix-raf-readiness-status-diagnostics-2026-12-06/readiness`, проєкт `raf`. Під час прогонів HEAD дорівнював `5a11870fa55abcc07c0d346800bfba9932a5d5d4`. RED містив незакомічені регресійний тест і фікстуру. GREEN містив ті самі файли, виправлення `src/production-runtime.ts` і доповнення VM-фікстури `test/z432-native-readiness.test.ts`. У проміжних прогонах базове виправлення Claude вже було в дереві. У першому Z439 бракувало прив’язок для запису етапів, у другому також виявився відсутнім спільний стан `statusSubmissionPending`. У фінальному прогоні VM отримує ті самі залежності, від яких залежить витягнений production-код. Очікування Z439 залишилися без змін.

| Фаза | Run ID | Відбір | Результат | Код CLI / child | Стан групи → наступна дія |
| --- | --- | --- | --- | --- | --- |
| RED | `7a53c93e-dbb5-475d-b99d-49c1bd0a42f2` | `test/claude-status-readiness.test.ts` | `assertions-failed`, 12 пройшли, один `knownRed` | 1 / 1 | `idle` → `implement` |
| Hotfix, перший | `043782f2-bdce-497d-9be1-d88870b00cea` | Усі 7 файлів групи | `assertions-failed`, дві помилки прив’язок Z439 | 1 / 1 | `idle` → `fix-implementation` |
| Hotfix, другий | `21a310a7-dba9-44ce-b859-134381310a8b` | Усі 7 файлів групи | `assertions-failed`, дві помилки прив’язок Z439 | 1 / 1 | `idle` → `fix-implementation` |
| GREEN | `8b8211eb-39aa-4783-acd0-0e18ca4e875f` | Усі 7 файлів групи | `passed`, 78 пройшли | 0 / 0 | `complete` → `complete` |

Повні файли `*-test-run.json` скопійовано з адрес, повідомлених raf. У всіх прогонах `cleanup.complete` дорівнює `true`, `remainingPids`, `unexecuted` і `unknown` порожні, `timedOut` дорівнює `false`. У GREEN `knownRed` порожній. Файли `*-command-chunks.json` зберігають точні команди, код CLI та отриманий вивід, включно з доступним stderr. Інструмент об’єднав потоки й обрізав вивід кожної команди. JSON raf збережено повністю.

Самоперевірка читабельності `transport.waitReady` в `src/production-runtime.ts` від бази `5a11870fa55abcc07c0d346800bfba9932a5d5d4` до повного робочого diff GREEN. Після `/status` видимий заголовок діагностики запускає наявний `adapter.capture`, який читає панель з історією. Наявний парсер читає UUID, а явне порівняння з `assignedId` визначає єдине присвоєння `nativeId`. Далі чинна гілка закриває діалог і очікує готовий композер. Відсутній, інший UUID або помилка читання залишають чинний шлях відмови; таймаути не змінені. Тести в `test/claude-status-readiness.test.ts` перевіряють готовність після закриття діалогу й відмову для іншого UUID. Фінальний прогін покриває також наявні сценарії readiness і launch wrapper.

Доповнення реєстру групи в `test-runs-entries.json` застосоване in-place через `register-test-runs.py`. Файли вже були в `unitFiles` профілю `node`. Під час завершальної звірки цей запис уже був присутній у HEAD Orchestrator. Правку плану внесено in-place, точний diff є в `tasks.patch`. Коміт плану в корені Orchestrator завершився кодом 128 через `Read-only file system` для `.git/index.lock`.
