# fix-raf-launch-source-read-race:1.1 — докази

Рішення main: openspec/changes/fix-raf-launch-source-read-race/tasks.md#1.1.

Причина: `src/assignment-identity.ts` `guarded().verify()` кидає транзієнтну `ConfirmationTransientError('source-read-race')`, коли tasks.md змінюється під час читання. `validateAssignment` (`src/assignment.ts`) перетворював цю помилку `readTasks` на остаточний `openspec-unavailable` → INVALID_ASSIGNMENT. `capture` так само давав TASK_SOURCE_UNKNOWN.

Фікс: `consistentRead` перечитує джерело, доки знімок не стане узгодженим (без таймаутів і лімітів). Він застосований у `readTasks` і `capture`. Capture перечитує лише той самий екземпляр каталогу зміни: підмінений каталог, як і раніше, відхиляється (тест «capture also rejects mutation during source read»). `resolveTasks` не змінено, бо там transient уже передається викликачу.

Група: `fix-raf-launch-source-read-race/assignment` (profile node; файли: assignment-identity, assignment-identity-qa, assignment-openspec-transient, assignment, assignment-task-ids).

- RED: `raf test run --project raf --phase red --group fix-raf-launch-source-read-race/assignment --files test/assignment-identity.test.ts`. Запущено на базі 7dc594ef1b55d41cd24c6ee1d53abfdbaeb1c9fd, де src тимчасово повернуто до HEAD, а нові тести вже додано. CLI exit 1, outcome assertions-failed, runId e5e95ecb-d2a3-4b2d-a6e7-13792af055f7, cleanup complete. Упали рівно 2 нові тести, обидва з «Source read race … tasks.md», 72 пройшли. → red.TestRunResult.json
- GREEN: `raf test run --project raf --phase implement --group fix-raf-launch-source-read-race/assignment`. Перед комітом у workspace були незакомічені зміни src/assignment-identity.ts і test/assignment-identity.test.ts. CLI exit 0, outcome passed, runId 907596b0-030d-4267-991d-dfbf49d1d6cb, усі 158 тестів пройшли; knownRed/unexecuted/unknown порожні, timedOut false, cleanup complete, groupState complete. → green.TestRunResult.json
- stderr обох прогонів містить лише попередження інвентаря інших проєктів і рядок шляху результату; повний stderr не зберігався, обрізання позначено.

Залишок: штатну активацію hotfix у raf-main за raf-governance/workspace-routing «Перевірений hotfix активується цілісно» виконує main. raf-main поза write_boundaries цього запуску.
