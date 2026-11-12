# Пункт 1.1.26 — orphan test claim блокує admission

Аудит: доручення актуальне. Чинний projects/raf/test-runs вимагає атомарного допуску, повторної перевірки після permit і збереження невідомих/незавершених резервів. Новий timeout очікування не потрібний: waiting не є виконанням unit-тесту.

## Причина та живий доказ

`live-orphan-and-df.txt` — незмінений read-only доказ, наданий main: data-dev available=45,898,240 KiB; claim e384c745-9c62-427d-95a8-adc2e9669225 резервує 10 GiB, committed=true, processIdentity=null, spawning відсутній. Owner PID 4124685/start 157743424/boot b1029120-f5ec-44e5-9a19-868ab046f59c мертвий. Main підтвердив kill -9 приблизно 14:58Z. Файл-джерело: `/tmp/claude-1000/-srv-dev-work-orchestrator/66ae6b45-d042-4411-b940-fa110545b724/scratchpad/frcl-1-1-26-e384.txt`.

`evaluateLaunchAdmissionInTransaction` перед зміною віднімав повний резерв testRun навіть без child та з мертвим owner. Service host tick перечитує ресурси, але це щоразу повторювало хибний облік. Epoch switch цього durable claim не прибирає. GROUP_IN_FLIGHT живих queued wrappers є окремим захистом; placeholder deadline до фактичного старту не доводить timeout. Збережені requests.admission самі по собі не є свіжими OS-вимірами.

## Виправлення та межі

Admission ігнорує резерв, якщо немає незавершеного spawn і перевірене дерево child мертве, або child ще не створено та перевірене дерево owner мертве. Живі й невідомі дерева та spawning продовжують утримувати резерв. Нових таймаутів, режимів чи CLI-полів немає. Рядок claim не видаляється: його ledger/fence лишається для штатного reconciliation. Коли service працюватиме з виправленим кодом, наявний host tick може допустити queued запит без повторного подання, якщо решта ресурсів достатня.

Активацію/push не виконано; перевірки на фікстурі не видаються за завершення всіх живих очікувачів. Перевірка живої черги після активації належить main.

## RED/GREEN та build

Повні незмінені TestRunResult: `red.TestRunResult.json`, `green.TestRunResult.json`; команди, SHA, відбір, dirty paths, CLI/child exitCode, cleanup, timeout, knownRed/unexecuted/unknown і groupState/nextAction — `runs.json`.

RED d71d219a-f858-4fea-995d-ba08fe278f92: assertions-failed, три цільові падіння (dead owner, dead child, host tick). GREEN 5509a80d-c882-4650-bfdd-7463164f77c1: 12 passed, CLI/child=0, cleanup complete, timeout=false, knownRed/unexecuted/unknown=[], complete/complete. stderr збережений окремо; RED stderr обрізаний інструментом, збережено позначений уривок, повний TestRunResult доступний. Не робили повторного прогону заради stderr. GREEN stderr повний. Build: `HOME=/tmp/raf-unit-1000/1ee10007bf6d5e71b39d6a2873064a767eeb928e7910599b166a0d60270ff685 npm run build`, exit 0 (`build.txt`).

## Перевірка читабельності та приймання

База dd338efb3c41e4cb225ad018ba98c574ffa9c22a; перевірена ревізія — власний наступний commit цього каталогу, включно з source.diff та новим тестом. Область: вся evaluateLaunchAdmissionInTransaction у src/launch-state.ts та fixture admission/табличні сценарії/host tick у test/queued-test-orphan-admission.test.ts. Вхід — вимір, запит і список резервів; результат — admission; побічний ефект доданого коду — лише читання OS identity. Перевірки spawning, child та owner явні; early continue відокремлює відомо мертвий резерв від незмінного розрахунку споживання. Немає прихованого запису state, нової абстракції чи дублювання cleanup. GREEN покриває альтернативні гілки й збереження disk accounting та FIFO/host tick. Предметних зауважень до читабельності немає; build pass.

## Передача документів

`registry-additions.json` містить точні доповнення unitFiles/groups, внесені in-place і вже присутні в HEAD Orchestrator (не власний коміт). `orchestrator-tasks.patch` — лише власна секція перевірки; checkbox не змінено. Коміт документа заблокований read-only .git/index.lock (exit 128), main має прийняти патч. Деталі та одна попередня недоставлена agent message — `handoff.json`. Інші пункти зміни відкриті, archive не виконується.
