# Приймання 1.1 на активованому кандидатові, 2026-11-11

Результат: failed. Main підтвердив активований raf-main → raf-main-a, HEAD 8a1424c78e4bb27d1ee6ae97baa6022fa29721c8. Поточне дерево hotfix має той самий HEAD. Власні правки — лише ця тека доказів; production, тести, конфіг групи й tasks.md не змінено.

Живий agent ps: точна команда `node /srv/dev/work/orchestrator/raf-main/bin/raf.ts agent ps`, CLI exit 0, зовнішній wall інструмента 165.601 мс <1000. Повний отриманий результат і метадані — audit.json. Зовнішній elapsedMs orchestration не прирівнюється до command wall.

Main передав reminder list exit 0: холодний 560 мс, наступні 350/420/400 мс; command_timings.average_ms=428.7. Три теплі проходять <500, холодний перевищує. Сирих файлів цього заміру main не надав, джерело — повідомлення в цій сесії. Власна спроба reminder list через sandbox завершилась CLI 1, TIMING_FAILED/SQLite 8 readonly при recordCommandDuration; це не latency GREEN. Повний отриманий stderr/JSON і код — audit.json, sandboxReminderAttempt. Не повторено retrySafe=false. Agent run повторно не запускався.

## Read-only розділення запусків

З ~/.raf/state.sqlite через sqlite mode=ro адресно прочитано лише runId, process.startedAt та шлях тимчасового каталогу sessions frcl-1-1/cbabs-1-1/erb-3-2-5-20. У agent_launch_queue_entries вже 0 рядків. Точні часові мітки збережені raf у launch-timeline.jsonl цих запусків; скопійовано три файли без змін. SQLite і session payload не копіювалися. Розділення доступне без зміни видимого agent run output.

Формула з попереднього приймання 1.1.9: wall(cli-start→cli-response-flushed) мінус readiness-start→readiness-end і delivery-start→delivery-end. Виключені runner intervals не перетинаються; решта часу залишається RAF overhead. launch-summary.json містить вихідні адреси, формулу й арифметику.

| Запуск | Wall, мс | Runner readiness, мс | Runner delivery, мс | RAF overhead, мс | command-access, мс |
| --- | ---: | ---: | ---: | ---: | ---: |
| frcl-1-1, 07:25 | 8033 | 3369 | 1329 | 3335 | 660 |
| cbabs-1-1, 07:26 | 9837 | 4688 | 1874 | 3275 | 798 |
| erb-3-2-5-20, 06:24 | 11692 | 4983 | 2040 | 4669 | 2173 |

Два свіжі запуски перевищують бюджет RAF <3000 мс на 335 і 275 мс. Старіший erb наведено лише діагностично: його SHA окремо не встановлено. cli-start→worker-start займає 1475/1501 мс у свіжих запусках. Середнє command_timings для agent run 9836.8 мс не є RAF overhead.

## Попередні перевірки й межі аудиту

Предметні джерела: чинні proposal.md (живі бюджети), tasks.md (відкритий 1.1, уточнення overhead у 1.1.9, стабільна група fix-raf-cli-live-latency/live-latency), попередні ../final-20261109/README.md та ../continuation-18/README.md. Доручення актуальне; причина failed — встановлений незакритий критерій, не скасування вимоги й не рішення власника відкласти роботу.

Історичний RED: ../continuation-18/occupancy-red.TestRunResult.json, run 562d1c65-66ad-47bb-8c60-8d23cfa528b4, assertions-failed, agent ps 2078.26 мс на 20 агентах. Попередній фікстурний GREEN: ../final-20261109/budget.TestRunResult.json і budget.transport.json, run 6a0fea64-1f4e-4507-b3b8-525c18453312, SHA 2399db3a482669524f7fe50812beb607f4b8b8bb, CLI/child 0, 11 passed, cleanup.complete=true, timedOut=false, knownRed/unexecuted/unknown=[], groupState=complete. Точний відбір і команда збережені там. Це історичні результати; нових test run у цій сесії немає. Вони не підтверджують поточний HEAD чи живі бюджети. Нового коду немає, тому RED/GREEN без реалізації повторно не запускався; агрегат і QA HOME не змінено.

Самоперевірка читабельності: база й перевірений production HEAD однакові — 8a1424c78e4bb27d1ee6ae97baa6022fa29721c8; область змінених функцій порожня. Додано лише доказові файли. Нових вимог, таймаутів, лімітів чи користувацького виводу немає.

Точні повідомлення та receipts у audit.json. Початковий запит доставлено. Проміжне повідомлення про sandbox-блокер не доставлено: CLI 1, MESSAGE_NOT_ACCEPTED, composer містив інший текст; remediation — перевірити фактичне прийняття перед повтором. Остаточний висновок із живими overhead доставлено, receipt 2914d8c8-62d0-4d94-9318-080a722fe37b.

Наступна дія: test-first оптимізувати встановлені RAF-етапи, окремо дослідити холодний reminder list; стабільну групу не перейменовувати. Після активації main повторює живі бюджети. За вказівкою main «закрий 1.1, якщо в межах; інакше — точний блокер» передано failed. Галочки, інші пункти й архів не змінювалися.
