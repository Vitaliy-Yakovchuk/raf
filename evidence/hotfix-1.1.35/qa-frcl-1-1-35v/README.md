# QA 1.1.35 після активації d3abd131

Активний raf-main → raf-main-a, HEAD d3abd131e6c477b177d6a1dbd3de7483b32f1585. Main уточнив активацію: 12:29:30Z, коміт Orchestrator c47ff18c2f о 12:29:41Z. Попередній запис 12:55Z помилковий. Обидва незмінені timeline — після активації.

RAF-overhead за попередньою формулою: wall мінус readiness мінус delivery. d95f256b: 8933−3909−1938=3086 ms (FAIL); 934ff3f5: 7638−3667−1340=2631 ms (PASS). 3086 перевищує 3000; третій запуск ще не переданий. Пункт 1.1.35 і залежні 1.1.34/1.1 залишаються невиконаними.

Main надав reminder list: 310/349/398/314/352/386 ms, усі exit 0; перший — перший виклик після активації. Команда: node raf-main/bin/raf.ts reminder list. Agent ps: 850/784/707 ms. Сирий файл main збережено як main-cli-timings.txt. Межа доказу: це виміри main, OS cache flush не засвідчений.

Дефект саме робочої raf у main передається main за core/process/user-qa «Баг робочої raf у main» та projects/orchestrator/flow-approval «Баг реалізації flow виправляється через hotfix». Код develop/фікстури не змінено, новий unit-прогін не підмінює живий результат. Попередній RED/GREEN — raf-hotfix/evidence/hotfix-1.1.35/summary.json. Автоматичний доказ обмежений фікстурою; він не перекриває live FAIL.

Галочки tasks.md не змінено; archive не застосовується. Самоперевірка читабельності: лише докази, production-компонентів немає. Деталі сценаріїв, findings та followUps — audit.json.
