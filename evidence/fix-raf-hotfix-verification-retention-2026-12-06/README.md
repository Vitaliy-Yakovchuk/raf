# Рішення main

`openspec/changes/fix-raf-hotfix-verification-retention-2026-12-06/tasks.md#1-hotfix`, пункт 1.1. Чинна вимога — «Перевірений hotfix активується цілісно» у `projects/raf/workspace-routing`.

База `b9c429153712b3fb2b9d5b888ede0369b74e2578`. Файли `*.head` і `*.workspace.patch` фіксують SHA та робочі правки кожного прогону. Файли `*.command-chunks.json` містять точні команди, отриманий об'єднаний вивід CLI й коди CLI. Обидва виводи обрізав інструмент. Окремі `*.TestRunResult.json` є повними незміненими результатами raf і містять коди дочірніх процесів.

| Фаза | Run ID | Відбір | Результат | Cleanup / timeout | knownRed / unexecuted / unknown | Стан / наступна дія |
|---|---|---|---|---|---|---|
| red | `1c0b067f-e5cc-4862-8b9c-c0d96c827e80` | `hotfix-verification-retention.test.ts` | 0 пройшли, 2 впали через зайві каталоги, `assertions-failed`, CLI 1, child 1 | завершено, таймаутів 0 | 2 / 0 / 0 | `idle` / `implement` |
| hotfix | `ac14dc8a-a692-49c1-918f-4ccaef4b05e6` | Початковий файл, `hotfix-activation-retry.test.ts`, `hotfix-activation-recovery.test.ts` | 2 регресії та 5 тестів retry пройшли. 10 recovery-тестів впали, `assertions-failed`, CLI 1, child 1 | завершено, таймаутів 0 | 10 / 0 / 0 | `idle` / `fix-implementation` |

У всіх десяти додаткових падінь одна адреса `test/hotfix-activation-assertions.ts:61`. Твердження вимагає, щоб `git show :raf-main` дорівнював цілі робочого symlink. Базовий коміт `44e1aac667eea2a8301e123697ef2c5ff909ceb2` прибрав оновлення цього запису індексу з `ProductionMainSymlinkStorage`. Код і твердження про індекс у дорученні 1.1 не змінювалися. Підтверджені падіння залишено в агрегаті.

## Самоперевірка читабельності

У `verifyHotfixCandidate` очищення відбувається після остаточної відмови, а причина перевірки зберігається навіть за помилки очищення. У `activateHotfix` і `recoverHotfixActivation` очищення запускається після завершення запису стану. Ті самі операції серіалізують запис і прибирання доказів через наявний механізм writer lock.

`pruneHotfixEvidence` спочатку читає всі файли стану, збирає посилання на каталоги в кожному з двох коренів і видаляє лише прямі дочірні каталоги поза цими множинами. Незавершений intent теж утримує потрібні докази. Помилка читання або розбору наявного стану зупиняє очищення до видалення. Застосовні перевірки й відомі падіння зафіксовано вище. `git diff --check` пройшов.

Точне доповнення спільної конфігурації міститься в `test-run-entries.json`. Реєстратор записав його на місці, а адресний `jq` підтвердив групу `fix-raf-hotfix-verification-retention-2026-12-06/retention`.
