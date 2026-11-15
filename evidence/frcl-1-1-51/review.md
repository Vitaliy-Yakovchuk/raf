# Рішення main: fix-raf-cli-live-latency:1.1.51

Чинна задача: `openspec/changes/fix-raf-cli-live-latency/tasks.md#1.1.51`.
Аудит: дефект актуальний, суперечності з proposal та чинним workspace-routing не виявлені. Активацію виконує лише main після перевірок кандидата.

## Причина та виправлення

`prepareCodexSandbox` передає Codex writable roots без явного доступу до відсутніх metadata subpaths. Codex Linux sandbox додає read-only tmpfs masks для metadata; bwrap створює відсутні точки монтування всередині writable host bind. Порожній `trumpet-main/.git` робить gitlink непридатним для Git. Чинне післясесійне очищення прибирало лише наслідок і не захищало робоче дерево під час команди.

Для відсутніх `.git/.codex/.agents/.aws` профіль тепер явно успадковує дозволений write батьківського writable root. Це усуває синтетичні маски. Наявні metadata та явні read-only/hidden boundaries обробляються чинним механізмом. Післясесійне видалення порожніх host metadata прибране, щоб не видаляти каталоги, створені командою.

## Перевірки

Стабільна група: `fix-raf-cli-live-latency/sandbox-mountpoints`, profile `node`; реєстр внесено in-place, точні доповнення — `registry-additions.json`, коміт спільного реєстру виконує main.

- Первинний RED: `red-TestRunResult.json`, runId `039bae92-63f7-4093-b1bc-e5c991f2c5ee`, CLI/child exit 1/1, assertion на створений host `.agents`.
- Уточнений RED на незміненому production-файлі HEAD: `red-gitlink-TestRunResult.json`, runId `7fc1c424-861b-4a1a-b409-490523ea0f71`, CLI/child exit 1/1, assertion саме на `orchestrator/trumpet-main/.git`.
- Фінальний GREEN: `green-TestRunResult.json`, runId `c39cd1fe-19fd-4d8b-a736-8a5b7b5771ed`, CLI/child exit 0/0, 5 passed у 3 файлах; groupState complete, nextAction complete, knownRed/unexecuted/unknown порожні, timedOut false, cleanup complete без remainingPids.

Справжній Codex sandbox працює під ізольованим QA HOME через raf test run. Регресія утримує дочірню команду активною, перевіряє відсутність host mountpoints, успішність `git status`, дозволений запис звичайного файла та блокування зміни наявного `.codex/config.toml`. Модель і effort не задаються та не змінюються.

Повні незмінені TestRunResult скопійовано із фактичних шляхів CLI. `*-command-chunks.json` зберігають команду, CLI exit та весь отриманий інструментом merged stdout/stderr; `*-stderr-marker.txt` окремо містять отриманий stderr result-path marker. Інструмент міг обрізати merged output (позначено у `*-cli-exit.json`); повні TestRunResult не обрізані. Канали stdout/stderr інструмент не розділяє. Child exitCode міститься у TestRunResult окремо від CLI exit. `workspace-head.txt` і `workspace.patch` фіксують HEAD та незакомічений production diff під час перевірки; новий тест комітиться поруч із доказами.

## Читабельність та приймання

Самоперевірка за core/process/modularity-and-reuse: зачеплено лише підготовку metadata permissions і cleanup у `src/codex-sandbox.ts`, відповідну перевірку збереження каталогів у `test/codex-directory-permissions.test.ts` та поведінкову регресію `test/codex-mountpoints.test.ts`. Потік явний: визначити writable directory → перевірити metadata lstat → додати успадкований доступ лише для відсутнього шляху → застосувати чинний read-only protection. Нових режимів, таймаутів чи ресурсних обмежень немає. Видалено облік inode та cleanup mountpoints, що більше не потрібні. Тест перевіряє наслідок на host під час активної команди, а не форму реалізації.

Предметне приймання і build/smoke/атомарна активація — наступна дія main за workspace-routing. Коміт сам по собі не означає активації. Галочку задачі не змінено; інші пункти залишаються поза дорученням.
