import argparse
import fcntl
import json
import os
from pathlib import Path
import subprocess


def merge_registration(current, additions):
    for key, value in additions.items():
        if key in current and isinstance(current[key], dict) and isinstance(value, dict):
            merge_registration(current[key], value)
        elif key in ("files", "unitFiles", "integrationFiles") and key in current:
            for item in value:
                if item not in current[key]:
                    current[key].append(item)
        else:
            current[key] = value


def route_profile_files(current_profiles, profile_additions):
    for profile_id, addition in profile_additions.items():
        test_kind = addition.get("testKind")
        if test_kind is None:
            test_kind = current_profiles.get(profile_id, {}).get("testKind")

        if test_kind == "integration":
            file_field, other_file_field = "integrationFiles", "unitFiles"
        else:
            file_field, other_file_field = "unitFiles", "integrationFiles"

        if other_file_field in addition:
            files = addition.pop(other_file_field)
            merge_registration(addition, {file_field: files})


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--config", required=True)
    parser.add_argument("--project", required=True)
    parser.add_argument("--entries", required=True)
    args = parser.parse_args()
    with open(args.entries) as entries:
        additions = json.load(entries)
    # Agents may write only the config itself, so an existing lock is opened read-only; flock works on it.
    lock_path = args.config + ".lock"
    with open(lock_path, "r" if os.path.exists(lock_path) else "a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        with open(args.config, "r+") as configuration:
            current = json.load(configuration)
            project = current["projects"][args.project]
            route_profile_files(project.get("profiles", {}), additions.get("profiles", {}))
            validation = subprocess.run(
                ["node", str(Path(__file__).with_name("check-test-run-registration.ts"))],
                input=json.dumps({"project": project, "additions": additions}),
                text=True,
            )
            if validation.returncode:
                raise SystemExit(validation.returncode)
            merge_registration(project, additions)
            text = json.dumps(current, ensure_ascii=False, indent=2) + "\n"
            configuration.seek(0)
            configuration.write(text)
            configuration.truncate()
            configuration.flush()
            os.fsync(configuration.fileno())


if __name__ == "__main__":
    main()
