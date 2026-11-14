# Аудит fix-raf-cli-live-latency:1.1.47

Результат: failed — вимога змінити callerPhase на red суперечить чинному контракту; дефект підміни phase у наведених інцидентах не підтверджений. Код, тести, реєстр груп і tasks.md не змінено. RED→GREEN та активація не заявляються.

## Першоджерела

- openspec/specs/projects/raf/test-runs/spec.md:128–133: --phase вибирає підказку й мітку результату незалежно від фази caller.
- Той самий spec.md:321 відсилає callerPhase до integration-profile.md.
- openspec/changes/archive/2026-10-26-add-raf-test-run/integration-profile.md:67: «callerPhase з довіреного assignment або координувального контексту зберігає фактичну фазу caller, до її перевірки — null».
- Чинний Git-запис openspec/changes/fix-raf-cli-live-latency/tasks.md:36–37: «Закрито main 2026-11-10 за аудитом frcl-1-1-31: не дефект. Інцидент 0f43a1b6 має phase=red; callerPhase=implement — це фаза assignment викликача ... Пункт заведено помилково (рішення main)». Попередня відмова не є єдиною підставою: нові інциденти перевірено окремо.
- openspec/specs/projects/orchestrator/autonomous-development/spec.md:177–189 дозволяє обґрунтовану відмову з failed і передачею main для коригування changes.

## Фактичні результати інцидентів

| Збережений результат | runId | phase | callerPhase | outcome |
| --- | --- | --- | --- | --- |
| rkm-red.json | 7bf3db74-40b7-4251-acdb-adf4fb98c9d7 | red | implement | passed |
| rkm-implement.json | 5ba55d18-c0df-44d5-bb9b-3bb2818ee704 | implement | implement | passed |
| ramus-red.json | 85c192c1-c3e6-4d90-8a87-d909b0dc851b | red | implement | assertions-failed |

RKM: command chunks підтверджують окремі виклики --phase red та --phase implement, CLI exit 0 в обох випадках. Наведений у дорученні runId 5ba55d18 належить саме implement. RED-виклик завершився passed і не доводить первинного падіння; причина не в callerPhase. README виконавця також вказує, що parent-red виконаний напряму через Vitest, а raf тестував зареєстрований develop workspace. Підтвердження RED на батьківському дереві є окремим питанням маршрутизації/identity поза пунктом 1.1.47.

Ramus: CLI/child exit 1, phase=red, assertions-failed, knownRed=2, unexecuted=0, unknown=0, timeout=false, cleanup.complete=true, groupState=idle, nextAction=implement. Отже результат містить штатний початковий RED незалежно від callerPhase.

Повні незмінені TestRunResult скопійовано в цю теку. audit.json містить джерела, SHA-256 копій, ревізії аудиту, selection та підсумки. Оригінальні command chunks, CLI exit і retained stderr скопійовано окремо. Вивід попереднього RKM-інструмента був обрізаний; його chunks не відновлюють відкинуте, але окремі повні TestRunResult доступні. Нових запусків немає, новий SHA workspace виконання тестів не вигадується.

## Перевірка коду й читабельності

Область: read-only аудит на inspectedHotfixHead з audit.json, базова ревізія брифа 7987f6a335c13a7746b430811428991369d50440; власних правок production/test коду немає. Чужі зміни src/message-delivery.ts і src/reminder-cli.ts не включені до результату.

Потік явний: src/test-run-cli.ts:18–33 парсить args.phase і передає його в run; src/sandbox-test-run.ts:121–150 окремо передає requestArgs.phase та assignment.phase у context.callerPhase; src/test-run-runtime.ts:423 задає callerPhase з assignment, а :453–454 залишає явно передану args.phase; src/test-runs.ts:420 записує phase з request, callerPhase з context, :517 зберігає обидва окремо в inFlight. Наявний test/sandbox-test-run.test.ts:540–556 перевіряє callerPhase за assignment; test/sandbox-test-caller-z400.test.ts:210–217 захищає implement caller від історичного assignment.

Зміна callerPhase на args.phase стерла б походження викликача та порушила наявні перевірки. Немає необхідності додавати дубль тесту або запускати чергу для зміни поведінки, яка суперечить контракту. Самоперевірка читабельності нового/зміненого компонентного коду не застосовується: змінено лише докази аудиту.

Наступна дія main: перевірити аудит і скоригувати/вилучити 1.1.47 без фіктивного succeeded та активації. Якщо лишається проблема доказу RED на parent identity, сформулювати її окремо з фактичним workspace/selection.

