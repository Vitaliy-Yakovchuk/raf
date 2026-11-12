# Hotfix 1.1.24

Виправлено дві витрати CPU в `runtimeEvidenceSelection`: повторні resolve/lookup однакових JSON-літералів і повний перебір усіх references для кожного evidence path. Літерали та черга тепер унікальні. Предки перевірюваного шляху шукаються у Set, а перший можливий нащадок — binary search у відсортованих references. Жодних production-таймаутів, нових валідацій чи обмежень відбору не додано. Незмінними залишаються транзитивні references, директорії, потрібні QA-дані та відмова небезпечним symlink-маршрутам.

## RED / GREEN

Стабільна група `fix-raf-cli-live-latency/quality-selection`. У `runs.json` записані точні команди, SHA та dirty workspace, CLI code окремо від child exitCode, відбір, runId, outcome, cleanup/timeout, залишки й стан групи. Кожен JSON результату скопійований незміненим із названого raf файла.

- `red.json`: assertion — один JSON value нормалізувався 3000 разів.
- `red-membership.json`: assertion — 161200 prefix comparisons для 200 references.
- `green-final.json`, runId `1bdc1d6a-2c27-4966-959c-3c0b1884d791`: 25 passed, CLI/child 0, 5048 мс, cleanup complete, timedOut=false, knownRed/unexecuted/unknown=[], complete/complete.

Проміжні GREEN також збережені; це не результати фінального алгоритму. Їхній stderr обрізаний інструментом і повністю не збережений: `stderr-truncation.txt`. Фінальні stderr і повний combined transport збережені окремо. Повторний фінальний прогін потрібен через зміну реалізації пошуку, а не для повторного отримання stderr. QA HOME групи залишався стабільним.

## Локалізація CPU

`selection-before.cpuprofile` — 15-секундна вибірка початкового discovery на поточному дереві Etchly; основний hotspot — resolve/lookup у runtimeEvidenceSelection. `selection-reads.jsonl` називає прочитані файли, без їхнього вмісту.

`selection-dedup-only.cpuprofile` та відповідний reads JSONL — 45-секундна вибірка після дедуплікації, до виправлення membership: discovery завершився за 16.886 с, filter не завершився до кінця вибірки (понад 28 с CPU-роботи після discovery). Найгарячіший anonymous frame — старий `.some` predicate.

`selection-final.cpuprofile` і `selection-final-reads.jsonl` — фінальна реалізація: 115462 tracked paths, discovery 16.307 с, discovery+filter 16.645 с; filter близько 0.339 с. Відібрано 25411 paths. Далі процес навмисно чекає inspector, тому idle в профілі не є тривалістю алгоритму. Повторення: `node evidence/hotfix-1.1.24/profile-selection.mjs <label>` з cwd raf-hotfix; дочірній процес має окремий QA HOME, який прибирає профайлер. Вікно 45 с — лише вимірювання, не production-обмеження.

Це read-only спостереження мінливого живого Etchly workspace, не повний quality-прогін та не історичний sealed snapshot завершеного PID 4124685. Між вибірками tracked inventory змінився з 115425 до 115462; точний speedup того історичного запуску не заявляється. Причину квадратичної роботи доведено кодом, профілем і незалежною від часу регресією. `final-inputs.json` містить SHA та hashes фінальних source/test, `workspace.patch` — фінальний production diff.

## Активація для main

Одна готова команда після коміту кандидата, **з власної tmux pane main**:

```sh
bash /srv/dev/work/orchestrator/raf-hotfix/evidence/hotfix-1.1.24/activate.sh
```

Скрипт створює приватний HOME через mktemp `/tmp/raf-hotfix-1.1.24-qa.XXXXXX`, задає HOME/RAF_QA_HOME і окремі config homes, виконує QA build, штатний `main attach` поточної main pane лише до свіжої QA-бази. Точна QA-адреса — `main`. Далі викликає `evidence/hotfix-1.1.23/verify-candidate.mjs` з цими значеннями, бере створений verified.json і передає його `scripts/activate-hotfix.ts`. Логи й activation result залишаються у виведеному QA HOME. Помилка зупиняє скрипт; штатна перевірка кандидата забезпечує build/regression/import/help/ps/message/service gates, seals і атомарний switch. Самостійних copy/symlink операцій у скрипті немає.

Виконавець активацію та доставку QA smoke не запускав: за дорученням це робить main. `bash -n activate.sh`, `node --check profile-selection.mjs` та `npm run build` з окремим QA HOME завершилися з 0 (`checks.json`, `build.log`). Чинні 91a5599e і bc01a3ed — предки робочого HEAD. Коміт і цей звіт не означають активації.

## Читабельність і завершення

Самоперевірено всі змінені компоненти. Scanner збирає унікальні літерали; pathAndParents явно перелічує один шлях і його батьків; hasReferencedDescendant виконує один lower-bound пошук; основна функція явно будує inventory, обходить унікальну чергу й повертає membership predicate. Побічні ефекти основної функції — читання runtime inputs; helpers не змінюють зовнішній стан. Немає прихованих таймерів або нового стану між викликами. Регресії перевіряють збереження потрібних/непотрібних даних і кількість зайвих операцій; наявні тести перевіряють snapshot/storage/symlink behavior. Самоперевірка виконана за core/process/modularity-and-reuse; спеціальні crapper/dryer/mutator перевірки цим пунктом не призначені.

Реєстр групи внесено in-place; він уже включений у чужий root commit `9944a0cd1704ad8d9b113e4f5871a92472c6e7a1`, який не є власним комітом виконавця. Галочки не змінено; інші пункти відкриті, archive не виконується.

Власний root commit tasks.md отримав exit 128: `.git/index.lock: Read-only file system` (`root-commit-refusal.json`). Точний патч для main — `orchestrator-tasks.patch`, шлях `openspec/changes/fix-raf-cli-live-latency/tasks.md`. Фінальна спроба повідомити main отримала MESSAGE_NOT_ACCEPTED, exit 1: composer contains unrelated input (`main-message-refusal.json`); це повідомлення не доставлене. Remediation — перевірити фактичне прийняття перед повтором; сліпого повтору немає. Попередні progress-повідомлення прийняті (receipts у checks.json). Патч і блокер передані атомарним JSON-звітом raf, який не є підтвердженням доставки agent message.
