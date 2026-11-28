# Завершення за рішенням main

Джерело: повідомлення `[main]` у сесії `frcl-1-1-51` після передачі кандидата `8358cc47f757293e4db792a201bebfaba406b89a`.

Рішення main: «8358cc47 не активую — запис у відсутні .codex/.agents/.git під writable root дає агенту змогу підкласти конфіг/hooks наступним сесіям (послаблення sandbox). Причину усунуто інакше: trumpet-main був неініціалізованим submodule; тепер git submodule update --init (6209e073), маски більше не падають на порожню теку.»

Доручена дія main: «git revert 8358cc47 у raf-hotfix (докази RED/GREEN лиши в evidence), прибери свій запис реєстру (sandbox-mountpoints, codex-mountpoints.test.ts) in-place, звіт succeeded з цим рішенням.»

Виконано змістовний revert коду й тестів: точний reverse patch коміту `8358cc47` застосовано лише до `src/codex-sandbox.ts`, `test/codex-directory-permissions.test.ts`, `test/codex-mountpoints.test.ts`. Докази початкового коміту збережено, тому повний механічний revert усіх його файлів не застосовувався. Запис коміту виконується наданим довіреним hotfix-commit портом; прямий запис Git index недоступний у sandbox. Інші зміни не скасовувалися.

`revert-checks.json`: обидва production/existing-test файли побайтово збігаються з батьком відхиленого коміту; доданий regression test видалено; групу `fix-raf-cli-live-latency/sandbox-mountpoints` та `profiles.node.unitFiles` запис `test/codex-mountpoints.test.ts` прибрано in-place; усі історичні TestRunResult збережено. Нових тестових прогонів для точного повернення до попереднього коду не виконувалося; історичний GREEN не є підтвердженням безпеки відхиленого кандидата.

Окреме read-only спостереження: `git -C /srv/dev/work/orchestrator submodule status -- trumpet-main` завершилося CLI exit 0 і повернуло `6209e0733230c4e858caf7fa0d25ad78ed9640b5 trumpet-main (heads/main)` без маркера неініціалізованого submodule. Ініціалізацію виконав main, не ця сесія. Кандидат `8358cc47` не активовано.

Абзац перевірки 1.1.51 у tasks.md виправлено відповідно до фактичного рішення; checkbox не змінювався. Кореневі docs/config комітить main: попередній прямий commit отримав CLI exit 128, `Read-only file system` для `/srv/dev/work/orchestrator/.git/index.lock`. Точний tasks patch — `orchestrator-completion.patch`; остаточні доповнення реєстру для цієї сесії відсутні. `registry-additions.json` та `review.md` залишаються історичними доказами попереднього кандидата й замінені цим рішенням щодо остаточного стану.

Самоперевірка читабельності: нового production коду немає, власну реалізацію повністю скасовано; додані лише адресні докази й уточнення завершення. Прийняття попередньої реалізації не стверджується. Звіт succeeded означає виконання останнього рішення main щодо 1.1.51, а не активацію відхиленого виправлення.
