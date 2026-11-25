# fallback-refused-codex-to-claude:1.3 — кандидат hotfix

Рішення main: openspec/changes/fallback-refused-codex-to-claude/tasks.md#1.3 — перенести raf-develop 7dc594ef1 у raf-main штатним шляхом verify → verified.json → scripts/activate-hotfix.ts.

- База: raf-hotfix HEAD 6289f4738d396c8255eb55f91a25f381872c96f0 (= чинний raf-main). Перенесення: `git diff 7dc594ef1^ 7dc594ef1` застосовано без конфліктів (лише зсуви рядків у launch-wrapper.ts і production-runtime.ts); вміст ідентичний 7dc594ef1.
- Група: `node /srv/dev/work/orchestrator/raf-main/bin/raf.ts test run --project raf --phase hotfix --group fallback-refused-codex-to-claude/runner-transition` (без `--files`, 10 файлів групи).
  - CLI exit 1; runId 8776849a-2931-4010-9453-fde187c4c699; outcome assertions-failed; 272 passed; cleanup complete, timedOut false; unexecuted/unknown порожні; groupState idle, nextAction fix-implementation.
  - knownRed: лише `test/launch-queue-lifecycle.test.ts::10.1 force close of falsely exited session stops its verified live native process before finalization` — базовий: на чистому 6289f47 без патча той самий тест падає тією ж асерцією (line 131, deepStrictEqual) — `baseline-10.1-on-6289f47.log`. Регресії переносу немає; усі тести `test/runner-transition.test.ts` passed.
  - Повний TestRunResult: `test-run-runner-transition.json` (незмінна копія файла, названого raf у stderr). Дерево під час прогону: 6289f47 + незакомічений перенос 7dc594ef1 (той самий вміст, що в коміті кандидата).
- Ізольований HOME ($TMPDIR/qa-home): `npm run build` exit 0 (`build.log`); імпорт src/production-entry.ts і src/production-runtime.ts exit 0; `bin/raf.ts help` exit 0.
- verified.json не створено виконавцем: `verifyHotfixCandidate` пише докази й writer lock у `/srv/dev/work/orchestrator/.git/modules/raf/raf-hotfix/verification/…`, а цей шлях у sandbox виконавця `Read-only file system`. Verify (build, regression, runtime-import, help, agent-ps, agent-message, service-*) і активацію виконує main.
- Для gate regression не використовувати всю групу з launch-queue-lifecycle.test.ts: базовий RED 10.1 зробить gate failed. Запропонована регресія — node --test по 9 файлах групи без launch-queue-lifecycle.test.ts.
  - Перевірка цієї команди в sandbox виконавця (`regression-9-files-sandbox.log`): 263/264 pass; єдине падіння `launch-wrapper.test.ts` «persistent wrapper outlives…» — `EROFS mkdtemp /tmp/raf-ipc-1000` (sandbox виконавця має read-only /tmp); у `raf test run` вище цей тест passed. На хості main очікується 264/264.
