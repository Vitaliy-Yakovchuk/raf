# Hotfix 1.1.27

Область: scripts/activate-hotfix.ts та оцінки чотирьох звичайних профілів черги; жодних змін A/B, reader lease, floor, RAM чи live claims.
База перевірки: e8d6b7367826102864c18a032704ab7d5c54634f; тести запускали незакомічені власні файли (перелік у *.invocation.json). Остаточний commit — у JSON-звіті raf.

## Рішення та причина

Main у цій сесії уточнив (a): «так, додай повтор MAIN_SLOT_BUSY у activate script із повторною validate — коротко, без перезапису reader». Скрипт зберігає той самий proof, повторює повний activateHotfix після чинного service.hostTickIntervalMs (15000 ms), ловить лише MAIN_SLOT_BUSY. checkCandidate повторно звіряє workspace, snapshot, fingerprint та gates. Зміна кандидата під час очікування завершується помилкою. Публікація до звільнення reader не відбувається; це очікування, а не дострокове звільнення pin. Ручного повтору скрипта більше не потрібно. activate.sh 1.1.24 вже викликає цей скрипт.

(b) За переданим main live snapshot від 2026-11-09T16:51:26Z, PID 54970/run bece9ddf був живим queued holder без child і без admission claim. Єдиний active claim 7aaaddc3-e5f5-46e0-96f3-aee7a7b7b13f належав clone-тесту etchly adopt-ub-mode-quality-gates/library-boot-contract, owner 52620/child 60360, reservation 10GiB. Шість черг охоплювали etchly/dash worker/native. Це чесне очікування admission, а не новий orphan claim.

На data-dev total=185687328*1024, available=36049292*1024 bytes. Floor normal 10% total = 19014382387.2 bytes. Дві резервації по 10GiB залишали 15439638528 bytes: нижче floor. З active clone 10GiB тепер можуть поміститися три звичайні резервації по 2GiB; floor продовжує відхиляти надмірну заявку.

Main: «конфігураційна оцінка 2GiB для звичайних vitest/native профілів (позначити як estimate, не measured); профілі з quality scan/source clone (adopt-ub-mode-quality-gates, library-boot-contract — фактично ~11GB clone) лишаються 10GiB+. Floor/RAM не змінюй». Точно змінені чотири профілі — disk-estimate-changes.json. etchly vitest-app/library-boot-contract та vitest-worker-integration не знижені. Інші профілі поза чергою не змінені. Registry-additions.json описує власний unit inventory/group. Main комітить спільний conf.

peakDiskBytes у всіх переданих записах resource_usage — null/missing, не виміряний нуль (telemetry-summary.json). 2GiB є погодженою estimate з запасом відносно переданого main розміру dash cwd ~526MB, а не measured peak. Відсутність вимірювання — дефект для наступного пункту, тут telemetry runtime не змінено.

Джерела main (read-only): scratchpad/frcl-1-1-27-{snapshot.txt,queue-full.json,usage2.jsonl} під /tmp/claude-1000/-srv-dev-work-orchestrator/66ae6b45-d042-4411-b940-fa110545b724/. Повний snapshot/DB з delivery tokens не копіювався. Усі діагностичні висновки стосуються цього знімка, не поточного live стану після зміни конфігурації.

## Test-first і перевірка

Стабільна група fix-raf-cli-live-latency/runner-admission; той самий ізольований QA HOME в обох повних TestRunResult. Команди та selection у red.invocation.json і green.invocation.json.

RED run cd13d437-801e-439e-a47d-bd3f6acc8fdf: 6 assertion failures (2 retry/revalidation + 4 disk admission), не setup/import failure, CLI/child=1. validation-failure і збереження clone-оцінки вже проходили.
GREEN run 03856710-0a14-45f5-9f00-b18700d16708: 20 passed, CLI/child=0, groupState=complete, cleanup complete, timedOut=false, knownRed/unexecuted/unknown=[]. Додатково перевірено існуючі main-slot-busy і test-run-admission-z465 без підміни агрегату.

Повні незмінені auto TestRunResult скопійовані як red.TestRunResult.json та green.TestRunResult.json. CLI stderr був об’єднаний із stdout і обрізаний інструментом; це явно зазначено в invocation metadata, не маскується як повний stderr. Збережено доступний green.cli-tool-result.json. TestRunResult повні. git diff --check для власних шляхів — exit 0.

## Самоперевірка читабельності

Переглянуто diff від зазначеної бази: scripts/activate-hotfix.ts top-level activation flow та обидва нові regression-файли. Основний flow читається послідовно: recover або proof → activate → тільки busy → чинний інтервал → повтор. Немає додаткового runtime/daemon, дублювання валідації, нових лімітів чи timeout. Відповідальність повтору належить launcher script; валідація і публікація лишаються в activateHotfix. Тести називають конкретні сценарії; існуючі slot-тести доводять незмінність reader/lease. Для admission використано реальний resolver та evaluator з чинним floor, а не копію алгоритму. Предметне приймання: GREEN усіх чотирьох файлів. Область crapper/dryer/mutator не призначена джерелами цього пункту, їх не запускали.

## Передача

Live activation/push та спостереження admission після конфігурації виконує main. Цей результат не стверджує live активацію чи виміряну concurrency. tasks.md містить лише власну секцію доказів без галочок. Коміт root docs відмовлено exit128, Read-only file system для .git/index.lock; точний patch tasks.patch передано main, accepted receipt b1a96f68-9876-4778-935e-f73afcfae9a4. Conf handoff accepted receipt 7a3ccf15-df9e-4ade-a35e-3239743e3c4e. Коміти main не є власними комітами виконавця. Інші пункти зміни відкриті; archive не виконувався.
