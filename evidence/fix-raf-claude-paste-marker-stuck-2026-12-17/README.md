# Доставка до композера Claude

Рішення main: `openspec/changes/fix-raf-claude-paste-marker-stuck-2026-12-17/tasks.md#1.1`. Чинний контракт доставки описано у вимозі «Команда повідомлення агенту» в `openspec/specs/projects/raf/agent-message/spec.md`.

Обидва прогони взято з `/srv/dev/work/orchestrator/raf-develop` на базі `0f3dd66207b2bb7fa6e23eabd95a1e1133dd82cf`. У RED робоче дерево містило новий тест і початковий production-код. У GREEN перевірено той самий тест та змінений `src/message-delivery.ts`. Обидва прогони використали групу `fix-raf-claude-paste-marker-stuck-2026-12-17/message-delivery`.

| Прогін | Run ID | Відбір | Результат | CLI / child | Стан / наступна дія |
| --- | --- | --- | --- | --- | --- |
| [RED](red-result.json) | `b299d450-0dcf-403d-802e-c982175ef07a` | Новий файл, 3 тести | `assertions-failed`, 1 пройшов, 2 knownRed, 0 unexecuted, 0 unknown | 1 / 1 | `idle` / `implement` |
| [GREEN](implement-result.json) | `905aa4a1-2182-4407-ac77-889697264831` | Усі 8 файлів message-delivery | `passed`, 42 пройшли, 0 knownRed, 0 unexecuted, 0 unknown | 0 / 0 | `complete` / `complete` |

В обох прогонах cleanup завершився, залишкових PID і таймаутів не було. У RED відмова залишила `[Pasted text #4 +5 lines]` у композері. У GREEN перевірено надсилання повторним Enter, очищення власної вставки при відмові та збереження іншого маркера. Повні TestRunResult скопійовано без змін. Інструмент обрізав суміщений вивід обох команд. Команди, надані інструментом chunks і коди CLI збережено в [RED](red-command-chunks.json) та [GREEN](implement-command-chunks.json). Рядки stderr, видимі в цих chunks, збережено в [RED](red-stderr.txt) та [GREEN](implement-stderr.txt).

Самоперевірка читабельності охопила `deliverInComposer` і нові сценарії в `test/message-delivery-claude-paste-marker.test.ts`. Callback між paste і першим Enter запам’ятовує точний маркер із чинного протоколу Claude. У циклі доставки `ownPasteMarker` явно поєднує тотожність маркера та перевірку вмісту композера. Єдиний наявний шлях `clearVerifiedDraft` повторно звіряє identity та кадр перед очищенням. Часові бюджети й кількість Enter лишилися чинними. Робочі SHA-256 перевірених файлів у GREEN: `9e249a2da17fecc7b29c38fe56c4c1926f766c26693778ecd7a83c273f2631dd` для production і `1eb71c928bf502912a4f225fa57fa7c1d04ed15bcabed44e8184e05fde08ce0c` для тесту.

[Точне доповнення реєстру](test-runs-registration.json) для проєкту `raf` внесено in-place до `conf/test-runs.json` штатним реєстратором. Цей спільний файл комітить main.
