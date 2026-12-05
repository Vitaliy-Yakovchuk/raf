## Перенесення 1.1 у raf-hotfix

Рішення main: `openspec/changes/fix-raf-claude-readiness-hang-2026-12-05/tasks.md#1.2`. Початковий HEAD дерева `raf-hotfix` під час прогонів — `b2edf033620d9cc89f2078dd703aa9b5c86ee3d3`. Джерело виправлення — `raf-develop` `6afdcf68a11d52dfe276b4eb6527ec5d19143eec`. Зворотне застосування патча в режимі `--check` підтвердило відповідність production-коду, тесту Grok і спільного тестового helper. У тесті Claude змінено тільки відносний шлях до `conf/raf.json`, щоб читати спільну конфігурацію з `raf-hotfix`.

Група `fix-raf-claude-readiness-hang-2026-12-05/readiness` в обох фазах використала той самий відбір `test/claude-status-readiness.test.ts test/grok-usage-dialog-readiness.test.ts`. Налаштовані група й профіль уже містили потрібні записи.

| Прогін | Run ID | Результат | CLI / child | Стан групи / наступна дія |
| --- | --- | --- | --- | --- |
| RED, підготовка тестів | `d5ecd1ee-5c52-44ae-80c5-e9220209128c` | `setup-failed`, `ENOENT` при читанні `conf/raf.json` | 1 / 1 | `idle` / `fix-setup` |
| RED, тестова правка без production-патча | `ebf8651b-1adf-4729-8a27-8bf837d1550c` | `assertions-failed`, 7 відтворених падінь Claude | 1 / 1 | `idle` / `implement` |
| GREEN, перенесені незакомічені зміни коду й тестів | `2e4e2e2c-a01d-4153-ba16-ba920e4b9f6d` | `passed`, 13 тестів | 0 / 0 | `complete` / `complete` |

RED і GREEN завершили cleanup без залишкових PID і таймаутів. `unexecuted` і `unknown` порожні в обох. У RED `knownRed` містить сім тестів Claude, у GREEN порожній. Інструмент обрізав командний вивід усіх трьох прогонів. Повні незмінені `TestRunResult` збережено поряд із журналами команд і кодами CLI.

- [Журнал setup](red-setup-command-chunks.json), [повний результат setup](red-setup-TestRunResult.json)
- [Журнал RED](red-command-chunks.json), [повний результат RED](red-TestRunResult.json)
- [Журнал GREEN](green-command-chunks.json), [повний результат GREEN](green-TestRunResult.json)

Перевірка читабельності охопила цикл readiness у `runProductionWorker`, helper тестів і виклик верифікатора. Умови `previousComposer`, `commandEcho`, `submit` і `retry` показують, коли Claude отримує Enter, а повернення `unknown_screen` видиме на місці втрати переходу. Стан подання змінюється одразу після `sendKeys`. Спільний helper запускає ту саму production readiness для Claude, Grok і захоплення last screen. Регресія покриває echo, підтвердження UUID, відсутній UUID і маскування last screen. Верифікатор явно передає дерево, ізольований HOME та відбір групи. `git diff --check` і `node --check` пройшли.

## Виклик штатного верифікатора для main

```bash
node /srv/dev/work/orchestrator/raf-hotfix/evidence/fix-raf-claude-readiness-hang-2026-12-05/1.2/verify-candidate.mjs "${qa_home:?потрібен абсолютний шлях до ізольованого QA HOME}"
```

`qa_home` задає main. Виклик запускає `describeHotfixWorktree` і `verifyHotfixCandidate` для HEAD постійного дерева hotfix та повертає SHA і шлях до `verified.json`. Gates верифікатора й активація належать main.
