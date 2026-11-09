# Hotfix 1.1.25

Видалено передчасну заборону публікації з живою службою старого слота. За workspace-routing поточна операція служби має завершуватися на закріпленому поколінні, а передача виконується після switch. `writeIntent` записує журнал, зберігаючи reader lease; захист неактивного слота, publication lock, fingerprint, recovery і атомарний rename збережено.

Production `beginMainHandover` не підключений: знайдено engine з абстрактними портами та QA adapter. Main підтвердив у цій сесії: «Якщо штатного безперервного handover нема — прийнятний варіант: switch, потім перезапуск raf service з перевіркою ps (агенти й черга мають пережити рестарт)». Саме цей варіант реалізовано у `evidence/hotfix-1.1.24/activate.sh`: QA verify/switch у subshell, потім штатні service stop/start і agent ps з початковим HOME main. Це перезапуск служби, а не підтвердження безперервного handover.

Main після коміту запускає зі своєї tmux pane:

```bash
bash /srv/dev/work/orchestrator/raf-hotfix/evidence/hotfix-1.1.24/activate.sh > /tmp/raf-hotfix-1.1.25-activation.log 2>&1 < /dev/null &
```

Composer main має залишатися вільним для справжнього agent-message gate. QA HOME друкується у лог; build, attach, verification та activation докази лежать у ньому. Зміни кандидата після verify вимагають нової перевірки. Помилка switch не зупиняє робочу службу. Помилка stop не запускає наступні кроки; помилка start залишає switch виконаним, але випуск ще не підтверджений. Після виправлення причини main повторює штатний `service start` через опублікований raf-main і перевіряє `agent ps`. Живої активації чи рестарту виконавець не робив.

## Перевірки

`runs.json` містить точні команди, workspace HEAD і незакомічені зміни, CLI code окремо від child code, відбір, runId, outcome, cleanup/timeout, knownRed/unexecuted/unknown і groupState/nextAction. Повні незмінені TestRunResult — окремі `*.TestRunResult.json`; stderr доступний у збереженому об’єднаному виводі інструмента й обрізаний його бюджетом, це не обрізання TestRunResult.

- RED: `41f167e1-e408-40bc-abf4-a4c655d8be58`, 5 падінь на guard та відсутніх кроках скрипта; activation-failure сценарій уже проходив. Setup/import успішні.
- GREEN первинного файла: 6 passed. Повна стабільна група `fix-raf-cli-live-latency/service-switch`: `02cb7f7e-9239-4e8f-ae00-0a5b2b84852b`, 20 passed. Наявні реальні subprocess-тести перевіряють збереження агентного стану та очікувачів agent/test під час stop, swap і нового start; скриптові тести перевіряють switch → stop → start → ps, поширення помилок і відділення QA/live HOME.
- `fix-raf-cli-live-latency/activation-slot`: 62 passed, включно з утриманням зайнятого слота.
- `fix-raf-runner-model-selection/service-activation`: 7 passed. Старе очікування «відмовити до switch» було помилковим щодо чинного workspace-routing; його замінено перевіркою реального switch зі збереженням живого дочірнього процесу та lease старої служби. Це суміжна регресія, її пункти не виконувалися.
- Усі GREEN: CLI/child 0, cleanup complete, timeout=false, knownRed/unexecuted/unknown=[], complete/complete. Ізольований build: exit 0 (`build.json`, `build.log`); `bash -n` і `git diff --check` успішні.

## Приймання і передача

Самоперевірка за core/process/modularity-and-reuse: `writeIntent` має одну відповідальність — durable publication journal, без прихованого OS-пошуку служби. Скрипт має явний порядок QA verify/switch, вихід із QA subshell і live stop/start/ps. Різні HOME простежуються з області subshell; set -euo pipefail зупиняє потік на невдалому кроці. Тестові fixtures ізольовані й прибирають власні каталоги; fake CLI не торкається live state. Повторний перегляд усієї зміненої функції `writeIntent`, скрипта і тестів не виявив нових ресурсних обмежень, зайвих розгалужень або прихованої зміни стану. Предметне приймання підтверджено наведеними тестами; live запуск залишається main.

Реєстр уже внесений in-place; точна передача — `registry.json`, його комітить main. У tasks.md додано лише секцію перевірки, без checkbox. Root commit отримав exit 128 через read-only `.git/index.lock`; точний патч — `orchestrator-tasks.patch`, помилка — `root-commit.json`. Повідомлення main про цей блокер отримало MESSAGE_NOT_ACCEPTED, exit 1 (composer contains unrelated input); воно не доставлене, retry без перевіреного прийняття не виконувався. Раніші повідомлення про RED, registry і зміну старого тесту були прийняті, receipts: `3dd4259e-d2f7-4e27-ae38-8e25c1dfffc8`, `b80d6ae7-1a93-4736-973e-c529b0b0ef39`, `bec01690-af62-4d6f-80eb-3da77cfaf8d2`. Патч і блокер передаються JSON-звітом; це не підтвердження доставки повідомлення. Інші пункти зміни відкриті, archive не виконується.
