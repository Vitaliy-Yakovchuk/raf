# Перевірка реєстратора профілів

Рішення main щодо пункту `openspec/changes/fix-raf-registrar-integration-files-2026-12-06/tasks.md#1.1` відновлює вимогу «Явний локальний integration-профіль» (`openspec/specs/projects/raf/test-runs/spec.md`).

Обидва прогони виконано в `/srv/dev/work/orchestrator/raf-hotfix` на HEAD `d6a774020b92d55099a59f5b6e508d7f66994337` з незакоміченим регресійним тестом (Git blob `6b9c592318f4f63dbdb5762ae46f609b1dedbd36`). У RED реєстратор мав базовий blob `fa467dfa7fcaf0544f97d34b21f8c65ec8a4ebcd`. У GREEN перевірено робочу правку з blob `d3f172b09eea80448c0b1ce4812d8975dd5f8b81`.

| Фаза | Повний результат і команда | Стан |
| --- | --- | --- |
| RED | [TestRunResult](red-result.json), [команда](red-command-chunks.json), runId `4142bcd8-b816-47e7-aa57-5132bd8e6d20` | `assertions-failed`, CLI 1, child 1. Три тести пройшли. Цільовий `knownRed` виявив створений `unitFiles` в integration-профілі. Група `idle`, наступна дія `implement`. |
| GREEN | [TestRunResult](green-result.json), [команда](green-command-chunks.json), runId `f58aefae-ecb4-48c7-9a06-0897e20a9bec` | `passed`, CLI 0, child 0. Пройшли чотири тести, `knownRed` порожній. Група і наступна дія `complete`. |

Обидва прогони використали групу `fix-raf-registrar-integration-files-2026-12-06/registration` і файл `test/test-run-registration.test.ts`. Обидва завершили cleanup без решти PID і без таймаутів, `unexecuted` та `unknown` порожні. Інструмент обрізав вивід команд, тому окремі файли stderr містять доступну частину. Копії `TestRunResult` побайтово звірено з файлами, названими raf.

На тимчасовому конфігу тест перевіряє новий integration-профіль і повторну реєстрацію з успадкованим типом, а також unit-профіль без явного типу. Очікувані списки підтверджують накопичення файлів без дублікатів.

У `scripts/register-test-runs.py:21` функція `route_profile_files` бере тип із доповнення або чинного профілю, явно вибирає поле й переносить вхідний список через наявне злиття. У `main` той самий об’єкт доповнень передається перевірці належності файлів і подальшому запису під блокуванням. Регресійний тест і наявні тести тимчасового конфігу, блокування та паралельних доповнень пройшли разом. `git diff --check` для коду й тесту повернув 0.

Запис групи виконано in-place реєстратором. [Точні записи](registration.json), [патч OpenSpec](openspec.patch), [підтверджена доставка main](main-message.json). OpenSpec пройшов strict validation із `skip_specs: true`. Запис кореневого Git відмовив на `/srv/dev/work/orchestrator/.git/index.lock` з `Read-only file system` і кодом 128.
