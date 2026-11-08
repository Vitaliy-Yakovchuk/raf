# raf-coordinator-project-change-scope:1.1

База: `99bb1b9f00400e0bb54b4e0a09a23e99c43f1190`. Перевірювана ревізія: ця база плюс власні `src/task-context.ts`, `src/assignment.ts` та `test/coordinator-project-change-scope.test.ts`; production diff збережено в `implementation.patch`. Початкову реалізацію завершено до читання тестів. Зареєстрований підготовлений тест був відсутній, тому регресію написано самостійно за дорученням main.

Рішення main у цій сесії: «Рішення main (KISS): так, для type=coordinator допустимий parent scope openspec/changes/ (writable), а обмеження “лише зміни свого проєкту” — у брифі координатора. Без нового prefix-механізму в sandbox.» Native scope тому охоплює батьківський каталог; належність проєкту є інструкцією координатора, а не перевіркою файлової системи.

Для RED main погодив: «Простіший варіант (KISS): тимчасово віднови лише свої 2 production-файли з бази, RED через raf, поверни свій patch, GREEN. Без symlink-harness.» Відновлено лише власні два файли; регресія між RED і GREEN незмінна. Чужі робочі правки не змінювалися.

## Перевірка поведінки

Команди виконано без shell-обгорток, зі стабільним QA HOME та групою:

```text
node /srv/dev/work/orchestrator/raf-main/bin/raf.ts test run --project raf --phase red --group raf-coordinator-project-change-scope/coordinator-scope --files test/coordinator-project-change-scope.test.ts
node /srv/dev/work/orchestrator/raf-main/bin/raf.ts test run --project raf --phase implement --group raf-coordinator-project-change-scope/coordinator-scope --files test/coordinator-project-change-scope.test.ts
```

- RED `red.json`: runId `d5f22fa2-efe0-460c-9a03-0f060a557cfa`, assertions-failed, 4 knownRed / 6 passed; groupState=idle. Падають coordinator scope для raf, ramus-enterprise, trumpet та project-only текст брифа. CLI code=1, child exitCode=1.
- GREEN `green.json`: runId `04f4796e-e876-418f-a69a-94eab9a3ac59`, passed, 10 passed / 0 knownRed; groupState=complete. CLI code=0, child exitCode=0.
- Обидва: unexecuted=[], unknown=[], timedOut=false, cleanup.complete=true, remainingPids=[]. Наступна дія групи — відсутня; повторний прогін не потрібний.
- Повні незмінені TestRunResult скопійовано з приватного tmp запуску. `*.tool-output.txt` містять доступний combined stdout/stderr; `*.stderr.txt` — виділений stderr, `*.cli.json` — окремі коди CLI. RED tool output і stderr урізані інструментом; це не стосується повного `red.json`. GREEN output збережений без урізання.
- Реєстр уже містив `projects.raf.profiles.node.unitFiles += ["test/coordinator-project-change-scope.test.ts"]` і `groups["raf-coordinator-project-change-scope/coordinator-scope"] = {"profileId":"node","files":["test/coordinator-project-change-scope.test.ts"]}`. Реєстр не змінювався цим виконавцем; main отримав повну передачу й receipt `94e641f4-8874-45de-ab2f-b35a95d23055`.

## Самоперевірка читабельності

Область: цілі змінені `deriveTaskContext` (`src/task-context.ts:386`) і `composeAssignmentBrief` (`src/assignment.ts:160`) від наведеної бази до власних робочих правок у patch.

У `deriveTaskContext` вхідний тип явно вибирає документні межі: spec зберігає свій контракт, coordinator отримує каталог changes з directory marker, решта проходить наявне обчислення archive scope. Route, questions, sources, report schema та estimate мають попередній потік. Нових операцій резервування немає: зміна лише повертає writeBoundaries, не розширює assignment/tasks і не звертається до state-store.

У `composeAssignmentBrief` іменований `coordinatorScope` утворює текст лише для stage=coordinator, використовує project із контексту і включається окремим блоком у вже наявну послідовність брифа. Умови та результат видно в одному місці; прихованих змін стану чи нового механізму конфігурації немає. Код інших stage повертає той самий склад брифа. Виявлених порушень читабельності немає.

Збереження поведінки перевірено регресіями implement, test-scaffold, qa, hotfix, design, main та coordinator на трьох проєктах. `git diff --check` пройшов. Аудит актуальності: зміна відповідає proposal/delta й рішенню main, попередній код не давав coordinator доступу до іншої активної чи нової зміни. Пункт 2.1 лишається відкритим, sync/archive і перезапуски координаторів не виконувалися.
