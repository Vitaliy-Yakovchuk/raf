# Перенесення виправлення штатного верифікатора в raf-hotfix

Рішення main: `openspec/changes/fix-raf-hotfix-verify-2026-12-04/tasks.md#1.2`. На базу `8bbbeed1a361f51be22ed5be51b27e188712ab0f` перенесено рівно production-правки та регресійний тест із raf-develop `7fffaa0f36c04a4d457e9b4e39c2a37151851cd7`. Перед GREEN усі три файли містили перенесені незакомічені зміни. Зворотне застосування патча в режимі `--check` підтвердило відповідність вихідному коміту.

RED передано з пункту 1.1 (`4cc208e1-6fa5-4fed-aeb8-6cd2121148af`, група `fix-raf-hotfix-verify-2026-12-04/verify`, `assertions-failed`). У тому самому відборі `test/hotfix-verifier-regression.test.ts` GREEN у фазі `hotfix` повернув CLI 0 і child 0. Прогін `8c0e42aa-21b9-41da-99f9-4af629b60705` завершив cleanup, залишкових PID і таймаутів немає. `knownRed`, `unexecuted` і `unknown` порожні. Стан групи й наступна дія — `complete`. [Команда та доступний вивід](command-chunks.json), [повний TestRunResult](green-TestRunResult.json).

Інструмент обрізав об’єднаний вивід CLI. У журналі збережено отриманий рядок stderr `RAF test run result: …` і окремий код CLI. Повний `TestRunResult` скопійовано з названого файлу й звірено побайтово.

Предметна перевірка читабельності `src/hotfix-activation.ts` і `src/hotfix-host.ts` охопила `regressionGate`, `verifyHotfixSnapshot`, `mainRoute`, `command` і `runCommand`. `regressionGate` явно вибирає зареєстрований CLI main для `test run`. `verifyHotfixSnapshot` передає робочу теку кандидата й середовище вибраного gate у `runCommand`. Тест перевіряє походження викликача, ізоляцію HOME тесту та результат штатного верифікатора. Решта gates отримують ізольоване середовище через `environment(host)`.

З активної сесії зареєстрованого main, зі збереженим середовищем main, викликати штатний верифікатор так:

```sh
node /srv/dev/work/orchestrator/raf-hotfix/evidence/fix-raf-hotfix-verify-2026-12-04/1.2/verify-candidate.mjs "${qa_home:?потрібен абсолютний шлях до ізольованого QA HOME}"
```

`qa_home` — каталог ізольованого стану для gates. Скрипт викликає `describeHotfixWorktree` і `verifyHotfixCandidate` з постійного дерева hotfix. Після проходження gates він повертає SHA та шлях до `verified.json`. `node --check` пройшов. Виконання верифікатора й активація належать main.
