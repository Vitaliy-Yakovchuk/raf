# fix-raf-claude-multi-dir-trust:1.2 — перевірка кандидата hotfix

Рішення main 2026-11-21: перевірити raf-hotfix 92ee5a8 (cherry-pick 5c273b7f на raf-main a8492ae) і активувати за «Перевірений hotfix активується цілісно».

- Workspace: /srv/dev/work/orchestrator/raf-hotfix, HEAD 92ee5a8; незакомічені зміни коду відсутні (лише чужі evidence-файли).
- Група: `node /srv/dev/work/orchestrator/raf-main/bin/raf.ts test run --project raf --phase hotfix --group fix-raf-claude-multi-dir-trust/workspace-trust`
  - CLI exit 0; runId a86c7302-6fa3-4ac9-92fd-c5e6f7209d91; selection test/workspace-trust.test.ts; outcome passed, 55 passed, knownRed/unexecuted/unknown порожні; cleanup complete, timedOut false; groupState complete, nextAction complete.
  - Повний TestRunResult: `test-run-workspace-trust.json`. Регресія 1.1: «claude: a new trust screen for the next --add-dir directory gets its own navigation answer» — passed. Очікуваний knownRed фікстури production QA у цьому прогоні не проявився.
  - stderr: попередження про дублікат інвентаря trumpet у conf/test-runs.json (не стосується raf).
- Ізольований HOME ($TMPDIR/qa-home): `npm run build` exit 0 (`build.log`); імпорт src/production-entry.ts і src/production-runtime.ts exit 0; `bin/raf.ts help` exit 0.
- Активація: verifyHotfixCandidate/activateHotfix (gates agent ps, agent message, service start/status/stop, A/B перемикання raf-main, gitlink) пишуть у raf-main, control-каталог і Git-метадані поза межами запису виконавця; за брифом «push і активацію виконує лише main». Передано main.
