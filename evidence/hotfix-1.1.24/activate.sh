#!/usr/bin/env bash
# Main launches this in the background from its tmux pane after committing.
# Keep the main composer free to acknowledge the agent-message gate.
set -euo pipefail
raf_root=/srv/dev/work/orchestrator
raf_candidate="$raf_root/raf-hotfix"
raf_qa_home=$(mktemp -d /tmp/raf-hotfix-1.1.24-qa.XXXXXX)
raf_qa_main_address=main
(
export HOME="$raf_qa_home" RAF_QA_HOME="$raf_qa_home"
export XDG_CONFIG_HOME="$raf_qa_home/.config"
export CODEX_HOME="$raf_qa_home/.codex" CLAUDE_CONFIG_DIR="$raf_qa_home/.claude"
export RAF_ORCHESTRATOR_ROOT="$raf_root"
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES ALLOW_MIGRATIONS
printf 'QA HOME: %s\nQA main address: %s\n' "$raf_qa_home" "$raf_qa_main_address"
cd "$raf_candidate"
# A fresh QA database has no main recipient. Attach this live main pane to QA only.
npm run build >"$raf_qa_home/build.log" 2>&1
node --input-type=module - "$raf_root" "$raf_candidate" "$raf_qa_home" >"$raf_qa_home/main-attach.json" <<'JS'
import { runProductionCli } from './src/production-entry.ts';
const [orchestratorRoot, candidate, homeDirectory] = process.argv.slice(2);
const result = await runProductionCli(['main', 'attach'], {
  orchestratorRoot, homeDirectory, artifactPath: candidate + '/dist/catalog.json',
});
if (result.stdout) process.stdout.write(result.stdout + '\n');
if (result.stderr) process.stderr.write(result.stderr + '\n');
process.exitCode = result.exitCode;
JS
node "$raf_candidate/evidence/hotfix-1.1.23/verify-candidate.mjs" \
  "$raf_qa_home" "$raf_qa_main_address" >"$raf_qa_home/verification.stdout"
raf_verified=$(tail -n 1 "$raf_qa_home/verification.stdout")
node "$raf_candidate/scripts/activate-hotfix.ts" \
  "$raf_root" "$raf_qa_home" "$raf_verified" | tee "$raf_qa_home/activation.json"

)
# Main approved a service restart after switch, rather than continuous handover.
# The old service stays pinned to A until this verified shutdown; agents stay alive.
# Outside the QA subshell, these commands use main's original live HOME.
node "$raf_root/raf-main/bin/raf.ts" service stop
node "$raf_root/raf-main/bin/raf.ts" service start
node "$raf_root/raf-main/bin/raf.ts" agent ps
