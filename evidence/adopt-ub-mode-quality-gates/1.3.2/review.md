# 1.3.2 — product-relative shared libraries

Audit: task remains applicable. The existing product-level link supports package imports; the missing parent-level link breaks ../../../../shared-libs imports from worker/src/database. No product source changes are required.

Change: createPrivateCopy creates a second relative symlink in its private container to the same configured branch library. It neither reads the ambient Orchestrator shared-libs alias nor adds unsealed dependency bytes. Existing branch routing and dependency capture are retained.

Regression: fixture adds a committed module with the exact relative traversal. The test imports the private module and checks value 7 after changing the original library to 0, proving import resolution and dependency isolation. Initial run produced an assertion failure, not setup failure. The same configured quality-package-topology group then passed. See review.json and complete TestRunResult files for commands, runs, CLI and child exits, cleanup, group state and remaining test IDs. Tool command output may be truncated; complete result files were copied unchanged from the reported paths.

Readability self-review: base 3d609f1fff5488b3c6d510fd635ef75f6bb96081 plus the two listed working files. Reviewed createQualityRuntime/createPrivateCopy, fixture and the new regression. The added production step follows libraryRoot creation explicitly and uses named configured paths; it has no new branch or hidden state. Fixture creates the committed importer before revision capture; the test prepares, changes the original dependency and imports the snapshot in that order. Existing package topology and route rejection tests passed in the same group. No unrelated functions were changed.

Native retry: exact original Etchly command was executed. It still reports setup-failed because raf-main is the active transport and this candidate has not been activated. Main must activate the candidate under its separate authority and rerun that same RED route. This is not a successful native verification.

Task checkboxes were not modified. Other open items prevent archive.
