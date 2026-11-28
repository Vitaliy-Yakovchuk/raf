# audit-process-rules:1.33

Рішення main: openspec/changes/audit-process-rules/tasks.md#1.33.
Чинний контракт: projects/raf/health-monitoring «Підсумок стану для main»:
worker або runtime-команда записує фактичний період за summaryIntervalMs,
доставка використовує наявні claims і receipts поза службою.
Аудит актуальності: production-runtime досі викликає цей scheduler; вимога чинна,
суперечностей із дорученням не знайдено. Нових можливостей/таймаутів немає.

## Доведений дефект і зміна

База aa39ada44fe4936a6b45bd08a12ac434a5eea709. Початковий worker чекав
settleCommandState до встановлення таймера; кожний наступний таймер також чекав
повного settlement, включно з доставками. Незавершений settlement заважав
наступному запису. Прострочений початковий строк відкладався ще на інтервал.

scheduleWorkerHealthSummary тепер одразу записує належний факт без доставки,
планує наступний строк за SQLite boundary, а наявний settlement запускає окремо
з одним активним викликом. Stop скасовує таймер і чекає власні роботи.
production-runtime не чекає початковий settlement перед встановленням scheduler.
Claims, pending-факти, receipts і формат зведення залишилися чинними.
Фактичне прийняття main залежить від доступності адресата й завершення доставки;
фікс доводить щогодинний запис навіть за незавершеної доставки, а не гарантує
прийняття повідомлення недоступним адресатом.

## RED → GREEN

Стабільна група audit-process-rules/hourly-health-summary, profile node,
ізольований HOME, workspace /srv/dev/work/orchestrator/raf-hotfix.
Точні команди, CLI exit і stderr/chunks: *command.json; повні незмінені
TestRunResult: відповідні *result.json. Output інструмента міг бути обрізаний;
повні TestRunResult скопійовано з фактичних оголошених resultPath.
Child exitCode збережений окремо всередині TestRunResult.

Початковий RED 3128c5ab-34fc-4092-96ef-ed06cc35dca7: дві assertion failures,
CLI 1. Після посилення тестів callback використовує справжній runtime summary
із затриманою доставкою, перевіряє відновлення та stop. Ці самі остаточні тести
повторно перевірено на scheduler з бази (лише файл scheduler тимчасово відновлено;
копія власного фіксу зберігалася під TMPDIR та була повернута).
RED 1c64cb35-322b-4f35-8e6d-f9a9f41315f5: дві assertion failures, CLI 1.
Фінальний GREEN 24187f89-251f-446f-a8f8-a84bc02e1b74: 62 passed, CLI/child 0,
cleanup complete, remainingPids [], timedOut false, knownRed/unexecuted/unknown [],
groupState complete, nextAction complete. Проміжні GREEN теж збережені.
Відбір RED: test/health-summary-scheduler.test.ts; GREEN: вся група, включно
з test/health-summary.test.ts. Зафіксовані власні робочі зміни: scheduler,
одне видалення await у production-runtime та новий тест. Тести не запускалися
в production HOME. Наступна дія — приймання й активація main.

## Межі історичних доказів

За повідомленням main дозволено завершити з доведеним дефектом коду, якщо причину
конкретного інциденту не встановити. Read-only /home/dev/.raf/state.sqlite має
rafInstanceId 5375bb24-dc98-4753-ae04-728f39f9fcf2, а не 66ee991e з доручення.
live-projection.json містить лише безпечні timestamps/стани; вони не доводять
роботу таймера саме проблемного інстансу. Причина саме затримки 4 год 19 хв
не встановлена. Не заявляється блокування служби: контракт виконується worker.
queue unavailable явно формується readHealthSources, бо жива черга належить
координатору; CPU partial відображає неповноту профілю. Ці стани не приховані
й не підмінені вигаданими вимірами; новий канал телеметрії не доданий.

## Самоперевірка читабельності

Область: scheduleWorkerHealthSummary повністю, handshake runProductionWorker
у межах видалення await, новий regression test; база зазначена вище,
перевірювана ревізія — власні зміни цього коміту. У scheduler видно порядок:
запис → читання boundary → таймер → один settlement. Окремі work і delivery
показують, які операції очікує stop; guards stopped/dueAt збережено.
Видалення початкового await усуває дубльований виклик; scheduler виконує його
одразу. Додаткові абстракції чи числові межі не введено. Предметні перевірки
годинних меж, простроченого старту, single-flight, відновлення доставки,
shutdown і 60 чинних summary-тестів пройшли. git diff --check пройшов.

## Координація

health-group.json — точні додатки conf/test-runs.json, зареєстровані штатним
реєстратором in-place; main повідомив, що conf вже закомічено ним. Це не власний
коміт виконавця. Спершу реєстратор тимчасово був відсутній під час перемикання
raf-main; після доступності та сама реєстрація завершилася з кодом 0.
Перший agent message: CLI 1, hotfix activation busy, повідомлення не доставлене.
Наступні доставки підтверджені receipts 4076274b-1548-4753-9fcb-a1f0d7034506
та 00bc967e-cb06-408f-82cc-84e531ba42d9, CLI 0. Активація й push не виконувалися.
Інші пункти зміни відкриті; tasks.md не змінювався, archive не застосовується.
