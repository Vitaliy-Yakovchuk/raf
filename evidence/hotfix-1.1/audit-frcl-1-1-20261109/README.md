# Аудит залишку 1.1 — frcl-1-1, 2026-11-09

Перевірена ревізія: 6855c3543d08734025bb6941c59dd83e76df0107. Власні правки — лише ця тека доказів; production і тести не змінювалися. Пункт 1.1 залишається failed: немає підтвердження живих бюджетів після останнього кандидата. Це неповнота доказу приймання, а не встановлений новий дефект коду. Галочки й архів не змінено.

## Зіставлення критеріїв

Джерела: openspec/changes/fix-raf-cli-live-latency/{proposal,tasks}.md у корені Orchestrator, усі відмічені продовження 1.1.1–1.1.21, ../final-20261109/README.md, ../continuation-18/README.md.

- RED на живому обсязі вже доведений: ../continuation-18/occupancy-red.TestRunResult.json, run 562d1c65-66ad-47bb-8c60-8d23cfa528b4, assertion ps 2078.26 мс на 20 агентах. Це історичний RED; нового прогону в цій сесії немає.
- Фікстурні бюджети, відсутність зайвих writer-транзакцій і спільний snapshot підтверджені попереднім GREEN на 2399db3a482669524f7fe50812beb607f4b8b8bb: ../final-20261109/budget.TestRunResult.json, run 6a0fea64-1f4e-4507-b3b8-525c18453312, 11 passed. ps 755.897 мс <1000, reminder list 21.249 мс <500, overhead запуску raf 2391.738 мс <3000. Зовнішній runner 7449 мс врахований окремо відповідно до уточнення контракту в proposal, секція 1.1.8. Точна команда, SHA, CLI/child 0 і workspace — ../final-20261109/budget.transport.json. Cleanup complete, timeout=false, knownRed/unexecuted/unknown=[], groupState=complete; попереднє обмеження збереження stderr вказане в budget.stderr.txt.
- Копія живої SQLite вже виміряна: ../final-20261109/state-inventory.json та copy-profile.{json,transport.json}. 256 сесій, 17 running; адаптація профайлера завершує вихідні sessions і використовує synthetic runner. ps 477.175 мс, reminder list 851.978 мс, launch wall 3849.976 мс. Ця адаптація не доводить живий бюджет; reminder перевищує 500 мс, launch wall не можна ототожнювати з raf-overhead. Сирі SQLite/payload/секрети не копіювалися.
- Живий GREEN після кандидата не доведений. Останній переданий main замір перед continuation-18: ps 1214 мс (>1000), reminder list 387 мс (<500), близько 20 агентів. Окремий ранніший live-after-1.1.14/main-wall.txt у OpenSpec також має ps 868–1306 мс. Нових живих замірів main у цій сесії немає (дослівне повідомлення в audit.json).

Єдина конкретна невиконана частина 1.1: повторний живий вимір після активації кандидата для agent ps <1000 мс, reminder list <500 мс і дозволеного agent run з raf-overhead <3000 мс, із відокремленням зовнішніх runner-етапів. Якщо повтор виявить перевищення — профілювати саме його. Активація належить main; inactive main slot busy — поточний зовнішній стан, не доручена тут операція.

## Межі висновку й читабельність

Від 2399db3 до перевіреного HEAD змінено сім production-файлів (app-runtime, cli-output, cli, flow-brief, main-symlink-storage, production-agent-queue, production-entry); власних правок коду немає. Попередній GREEN не видається за перевірку поточного HEAD. Повтор unit не усуне відсутність живого виміру, тому без нового дефекту або правки його не дубльовано. Нових вимог, таймаутів, лімітів чи видимого виводу не додано. Область самоперевірки змінених функцій порожня; предметна самоперевірка попередньої реалізації з адресами функцій залишається в ../continuation-18/README.md. Цей аудит не підміняє приймання чужого коду.
