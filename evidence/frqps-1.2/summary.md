# Перевірка перенесення quota probe в hotfix

Рішення main за `fix-raf-quota-probe-symlink-2026-12-07/tasks.md`, пункт 1.2. База `6ad7a750cddfdd8dfc7209fb293d2cca3bb8d6b2` збігалася з HEAD за поточним маршрутом `raf-main`. Patch ID перенесення до `1da2b1531ee72f3cb95ba46373d3150b7829c8b5` збігається з `913b46a3eaf3321c6bcacbeb489097a74d09f8d5`.

Обидва прогони використали групу `fix-raf-quota-probe-symlink-2026-12-07/quota-probe-workspace` і файл `test/runner-limits-production.test.ts` у постійному `raf-hotfix`.

- RED `a0d4dcd7-9554-44db-b21d-65d2453621e4` на базі з незакоміченим перенесеним тестом повернув `assertions-failed`. У `knownRed` один тест, який отримав `workspace_trust_required` для зареєстрованого symlink. Група `idle`, дія `implement`.
- GREEN `66a5aaa9-927d-4794-bfc3-6740f7aea3c0` на `1da2b1531ee72f3cb95ba46373d3150b7829c8b5` пройшов 7/7. Група й наступна дія `complete`. `knownRed`, `unexecuted` і `unknown` порожні.
- В обох прогонах cleanup завершився, залишкових PID і таймаутів немає. Інструмент обрізав об’єднаний вивід. Файли `*.TestRunResult.json` скопійовано без змін із фактичних шляхів raf. Файли `*.stderr.txt` містять доступний stderr із chunks, а `*.cli-exit.txt` фіксують код CLI окремо від дочірнього `exitCode`.

Перевірка читабельності `registeredBranchDirectory` та її виклику з `quotaProbeWorkspace` у `src/production-runtime.ts`. Функція перевіряє абсолютність входу, канонізує корінь і кандидата, зберігає окрему перевірку гілки кореневого Orchestrator і повертає збіг лише з канонічним шляхом зареєстрованої теки. Послідовний пошук робить момент прийняття явним. Стан функції не змінюється. Тест у `test/runner-limits-production.test.ts` перевіряє фактичну робочу теку symlink для `runner limits` і `runner reset`; прогін також охоплює відмову довіри для незареєстрованої теки.

Штатний `verifyHotfixCandidate` отримав `EROFS` на lock у `.git/modules/raf/worktrees/raf-hotfix` до build та smoke. Точний шлях, команда й код CLI збережені у `verification-command-chunks.json`. Для повтору з основної сесії слід використати цей самий постійний hotfix, ізольований HOME та regression з тією самою групою і файлом. Production не активовано.
