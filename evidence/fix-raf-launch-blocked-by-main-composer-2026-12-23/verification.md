# Готовність воркера за зайнятого поля main

Рішення main: openspec/changes/fix-raf-launch-blocked-by-main-composer-2026-12-23/tasks.md#1.1.

## Висновок

У RED процес воркера 3313572 взяв `result:alpha:result-notice` о 20:06:44.496 UTC 23 грудня 2026 року. Його `handshake-start` з’явився о 20:06:46.164 після звільнення блокування стендом. Різниця становить 1,668 с. [Діагностика RED](worker-red-TestRunResult.json) зіставляє PID у SQLite з PID запису `worker-start` у launch-timeline.jsonl. На виправленому коді обидва запуски завершилися при зайнятому полі без жодної спроби доставки. [Вся група](group-TestRunResult.json) пройшла 132 перевірки в 9 файлах.

Для hotfix потрібен один коміт raf **751be26ce598d6939898768584a6ff895aefcd85**. Його патч пройшов `git apply --check` на розпакованих під TMPDIR двох файлах з raf-main 10a1332ae5d80e1526e3a7f3f59e244a4ae9ca9e. Перенесення, перевірка живої служби й закриття належать до 1.2. Коміт f1a52a51a15ef332a4b34e333d6b9039f8493181 містить лише перевірки.

## Причина і межі висновку

- У батьківській ревізії dfac1deb6e71da242a3516ea6099a8cb68067ae1 `src/launch-wrapper.ts:145–165` уже передав власний бриф і чекає `lifecycle.started` перед handshake. У `src/production-runtime.ts` після `confirmReady` та публікації `agent.started` воркер з `queued.eventHandle` чекав глобальний `settleCommandState` без `deliveryReady`. Аналогічна доставка була при невдалому запуску. `settleWorkerHealth` планується лише після відправлення handshake.
- `src/reminder-cli.ts` перевіряв готовність тільки за збереженої попередньої помилки поля. Свіжий звіт отримував claim відразу. У `src/message-delivery.ts:82–96` перевірка ідентичності й очікування lease передують читанню поля. Чернетка сама по собі не є lease. Попередження про іншого власника друкується раз на виклик, кількість рядків у журналі не визначає тривалість однієї спроби.
- Воркер тепер зберігає події черги і запуску в попередніх транзакціях. До handshake він не запускає загальну доставку, зокрема з фіналізації. `src/app-runtime.ts` виконує звичайну обробку після команди. Загальний прохід перевіряє поле до claim і для першої спроби. Пряме повідомлення зберігає першу предметну відмову для `agent ps`. Воркер вибирає протокол одержувача, включно з розпізнаванням runner main. Захист від чужого вводу й перевірка під lease залишилися без змін.
- Для воркера, який уже пройшов gate у `running`, шлях raf, що посилає SIGTERM, це `agent close` → `AgentControlService.closeSelected` → `transport.closeWorker` → `kill -TERM <wrapper.pid>` після звірки процесу (`src/agent-control.ts:320–382`, `src/production-runtime.ts:1006–1035`). Інший відправник `reconcileHandoffLaunches` може зупинити тільки `reserved` на стадії handoff із мертвим starter (`src/handoff-reconcile.ts:14–41`). Такий стан несумісний із цією точкою блокування. У `src/launch-wrapper.ts:239–245,284–305` таймер лише попереджає, скасування використовує SIGKILL, обробник exit повідомляє отриманий сигнал.
- У [журналі п’яти інцидентів](../../../openspec/changes/fix-raf-launch-blocked-by-main-composer-2026-12-23/evidence/observed/launch-failures.txt) є сигнал завершення та для чотирьох запусків PID і PPID воркера. PPID не ідентифікує відправника. Без трасування сигналу чи кореляції з журналом закриття неможливо встановити фактичний процес-відправник кожного історичного SIGTERM або виключити зовнішній сигнал. RED відтворює причину очікування, жодного SIGTERM для імітації інциденту тест не посилає.

## Відтворення

[Новий тест](../../test/worker-launch-busy-main.test.ts) використовує ізольовані HOME, SQLite й tmux та два запуски CLI із тестовим runner. У межах резервування стенд відтворює переходи waiting → rechecking → starting через штатне сховище черги. Реальне навантаження й служба не змінюються. Стенд утримує lease панелі з чернеткою до першого чужого claim або завершення запусків. Обидві часові шкали мають `handshake-received`, черга збігається з початковою, поле незмінне, вхідних повідомлень немає. Після очищення поля самим імітатором два одночасні й один наступний `agent ps` дають рівно два повних повідомлення, по одному для alpha і beta.

База всіх запусків — dfac1deb6e71da242a3516ea6099a8cb68067ae1 з незакоміченими змінами стенда. Початковий RED передував правці production. Для точного RED з eventHandle і PID у копіях стенда під TMPDIR перед запуском відновлено два початкові файли через `git archive` і розпакування з пам’яті. Спільне дерево при цьому зберігало виправлення. Додаткові рядки лише для RED після `prepareWorkerLaunches(f)` були такими

```ts
  const before = execFileSync('git', ['archive', 'dfac1deb6e71da242a3516ea6099a8cb68067ae1', 'src/production-runtime.ts', 'src/reminder-cli.ts']);
  for (const root of [main, f.cwd]) execFileSync('tar', ['-x', '-C', root], { input: before });
```

Фінальні target та group виконані з незакоміченими змінами у двох файлах src і трьох test, які потім закомічені як 751be26ce598d6939898768584a6ff895aefcd85 і f1a52a51a15ef332a4b34e333d6b9039f8493181. Група `fix-raf-launch-blocked-by-main-composer-2026-12-23/worker-launch` профілю node незмінна. Команда для повного прогону

```sh
node /srv/dev/work/orchestrator/raf-main/bin/raf.ts test run --project raf --phase implement --group fix-raf-launch-blocked-by-main-composer-2026-12-23/worker-launch
```

Для цільового GREEN додано `--files test/worker-launch-busy-main.test.ts`. Для RED з тим самим файлом фаза `red`. Точні команди і коди CLI містяться у відповідних журналах нижче. Усі десять TestRunResult збігаються побайтово з файлами за адресами з stderr (cmp). Вивід інструмента обрізано в усіх десяти запусках, збережено всі отримані chunks, відкинута частина stdout/stderr не відновлена. Усюди cleanup.complete=true, remainingPids=[], timedOut=false, unexecuted=[] та unknown=[].

| Прогін і повний JSON | Команда й вивід | runId | CLI / child | passed / knownRed | groupState → nextAction |
|---|---|---|---|---|---|
| [red](red-TestRunResult.json) | [CLI](red-command-chunks.json) | a080af1f-e1b6-47b3-9516-c7a698a967b3 | 1 / 1 | 0 / 1 | idle → implement |
| [red2](red2-TestRunResult.json) | [CLI](red2-command-chunks.json) | 58df6d22-21d0-4174-b3db-ddd036802d5d | 1 / 1 | 0 / 1 | idle → implement |
| [green](green-TestRunResult.json) | [CLI](green-command-chunks.json) | 8daf1514-86f6-4e79-9638-ac025e319432 | 1 / 1 | 129 / 3 | idle → fix-implementation |
| [green2](green2-TestRunResult.json) | [CLI](green2-command-chunks.json) | 4b5e32f7-e712-4bc5-b219-47ff522bc3ec | 1 / 1 | 5 / 1 | idle → fix-implementation |
| [green3](green3-TestRunResult.json) | [CLI](green3-command-chunks.json) | 6504281b-7d48-4d8f-b598-6841a129eb13 | 1 / 1 | 0 / 1 | idle → fix-implementation |
| [queued-red](queued-red-TestRunResult.json) | [CLI](queued-red-command-chunks.json) | 3850e4a7-9c3a-4658-b416-db3adfdfe0c8 | 1 / 1 | 0 / 1 | idle → implement |
| [worker-red](worker-red-TestRunResult.json) | [CLI](worker-red-command-chunks.json) | d44d7c3f-2009-4d24-a49e-7a60ff4fa4dc | 1 / 1 | 0 / 1 | idle → implement |
| [worker-green](worker-green-TestRunResult.json) | [CLI](worker-green-command-chunks.json) | 2314018c-8c7f-46b8-9e65-e3e7cddb7ea8 | 1 / 1 | 131 / 1 | idle → fix-implementation |
| [target](target-TestRunResult.json) | [CLI](target-command-chunks.json) | 8a1f2ea2-8847-4812-95e2-36108582a949 | 0 / 0 | 1 / 0 | complete → complete |
| [group](group-TestRunResult.json) | [CLI](group-command-chunks.json) | a14027b0-801e-44a4-8c0b-8809a6e3c3ec | 0 / 0 | 132 / 0 | complete → complete |

Усі ненульові результати — assertions-failed. Перший red виявив неповний каталог resourceWaitLevels у стенді, red2 — передчасний claim. green виявив три помилки. Відновлено першу діагностику прямої доставки. У Z.354 чужа галочка помилково слугувала причиною відхилення, хоча [agent-report](../../../openspec/specs/projects/raf/agent-report/spec.md) вимагає прийняти валідний звіт навіть за конфлікту. Для перевірки відмови використано невалідний статус пункту, збережено чужу галочку, перевірки адресата, одноразовості, відсутності успіху і коміту. Додано явні перевірки події та поля помилки.

Гіпотеза після green2 та green3 — джерелом нестабільної кількості рядків є видалення завершених сесій під час `agent ps`. У green2 імітатор main мав порожній runnerSessionId, тому перевірка власності повертала inactive. Відтворено штатний ID панелі. Після цього у worker-green лишився один delivered з attempts=1. `src/session-state.ts:287–306` видаляє за один прохід одну придатну сесію, `src/state-store.ts:750` одночасно видаляє її доставлений звіт. Через паралельні команди немає гарантії кількості вже прибраних рядків. Одноразовість перевірено за точним вмістом скриньки одержувача, кожен збережений рядок має delivered та attempts=1.

## Самоперевірка

Перевірено окремо умову передачі керування, вибір протоколу і місце перевірки поля. Вилучено два дублікати глобальної обробки. Збережені спільні компоненти доставки, кеш готовності, транзакційні claim/complete та спільна підготовка стенда. Не додано таймаутів, повторів, лімітів або валідацій у production. `git diff --check` пройшов. Реєстрація доповнень у conf/test-runs.json in-place є в окремому автоматичному коміті Orchestrator 1d159c7fbcd871cd37fb7ed6fdd722f4aa9426f3. Спроба передати запис main повернула CLI 1, MESSAGE_NOT_ACCEPTED через ненадісланий текст main. Підтвердження доставки немає. Повний запис і remediation наведено в JSON-звіті.
