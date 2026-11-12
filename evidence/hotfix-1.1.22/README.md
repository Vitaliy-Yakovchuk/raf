# fix-raf-cli-live-latency 1.1.22

Scope: production slot preparation refusal in `src/main-symlink-storage.ts:99`, regression `test/main-slot-busy.test.ts`.

Final RED run 0b69d9b9-d14d-4afa-ac46-d8717dafe805: 2 assertion failures (missing concrete busy/recovery identity), stale-reader test passed. Production fix was removed for this RED. Final GREEN ac54e175-5ea5-40a6-8cc4-4640950e9abf: 62 passed in the same activation-slot group. Exact commands and distinct CLI/child exit codes are in red.cli.json and green.cli.json. Full unmodified TestRunResult files are authoritative. Tool stderr was truncated; available excerpts and tool outputs are preserved, without rerunning solely for stderr.

Earlier fixture attempts were invalid: develop overlapped a main slot; the pending-intent fixture also lacked required fields. Those results are preserved and do not constitute the final RED. Corrected fixture uses separate develop metadata and valid intent. Assertions retain the required behavior.

Live observation: main initially identified three old agents retaining raf-main-b, completed their already closed assignments, and confirmed PIDs 1825036 and 2720317 dead. Reader leases themselves were subsequently absent (inactive-leases.json); no pending main-symlink intent was present. This agent did not terminate any process or delete any lease. Host process identity was not independently observable inside sandbox PID namespace. Main reported continued old observe-lease retry notices; those notices are not evidence of activation. The production defect addressed here is loss of the exact blocking identity behind a generic busy refusal. A real live reader still prevents slot overwrite, as required.

Readability self-review: prepareTree obtains context/state, identifies pending recovery first, then collects only named blocking lease identity before refusing, then follows the existing tree preparation. Both refusal paths return before Git or slot mutations. No new polling loop, timeout, limit, module copies, or process termination. Test verifies repeated refusal preserves slot, symlink, lease and intent; stale PID identity remains ignored. The affected component has explicit inputs and state changes; no unrelated components changed.

Main explicitly instructed committing GREEN and ending this run; candidate build, smoke gates and live activation are main responsibility after commit. No activation success is claimed. Other change items remain open, so this executor does not archive.
