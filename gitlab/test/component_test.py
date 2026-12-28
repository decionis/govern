"""Tests for the Govern for GitLab component, gitlab/templates/govern.yml.

The component is rendered the way GitLab includes it: the YAML is parsed, then
each `$[[ inputs.name ]]` in a string is replaced by the input's value, and
`| posix_escape` quotes it for a POSIX shell. The job's before_script and
script then run in a container of the component's default image, against the
real Govern release the component pins, with the shell options GitLab's runner
sets (`set -eo pipefail`).

Needs python3 with PyYAML and a Docker daemon. Run from the repository root:

    python3 gitlab/test/component_test.py
"""

import json
import os
import re
import shlex
import subprocess
import sys
import tempfile
import unittest

import yaml

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
COMPONENT = os.path.join(ROOT, "gitlab", "templates", "govern.yml")
PIN = os.path.join(ROOT, "govern.release.json")
REFERENCE = re.compile(r"\$\[\[\s*inputs\.([a-z0-9-]+)\s*(\|\s*posix_escape\s*)?\]\]")


def load():
    with open(COMPONENT, encoding="utf-8") as handle:
        spec, job = list(yaml.safe_load_all(handle))
    return spec, job


def interpolate(value, inputs):
    if isinstance(value, dict):
        return {interpolate(k, inputs): interpolate(v, inputs) for k, v in value.items()}
    if isinstance(value, list):
        return [interpolate(item, inputs) for item in value]
    if isinstance(value, str):

        def replace(match):
            text = inputs[match.group(1)]
            text = ("true" if text else "false") if isinstance(text, bool) else str(text)
            return shlex.quote(text) if match.group(2) else text

        return REFERENCE.sub(replace, value)
    return value


def render(**overrides):
    spec, job = load()
    declared = spec["spec"]["inputs"]
    inputs = {name: field.get("default") for name, field in declared.items()}
    for name, text in overrides.items():
        name = name.replace("_", "-")
        assert name in declared, f"no input {name}"
        inputs[name] = text
    for name, field in declared.items():
        if "options" in field:
            assert inputs[name] in field["options"], f"{name}={inputs[name]!r} is not an option"
    rendered = interpolate(job, inputs)
    (name, body), = rendered.items()
    return name, body


def run_job(body, env=None, tamper=False, prepare=None):
    variables = dict(body["variables"])
    if tamper:
        for key in ("GOVERN_SUM_LINUX_X64", "GOVERN_SUM_LINUX_ARM64"):
            variables[key] = "0" * 64
    lines = ["set -eo pipefail"]
    lines += [f"export {key}={shlex.quote(str(value))}" for key, value in variables.items()]
    lines += body["before_script"] + body["script"]
    project = tempfile.mkdtemp(prefix="govern-gitlab-")
    subprocess.run(["git", "init", "-q", project], check=True)
    subprocess.run(
        ["git", "-C", project, "-c", "user.name=t", "-c", "user.email=t@example.com",
         "commit", "-q", "--allow-empty", "-m", "first"],
        check=True,
    )
    if prepare:
        prepare(project)
    with open(os.path.join(project, "job.sh"), "w", encoding="utf-8") as handle:
        handle.write("\n".join(lines) + "\n")
    command = ["docker", "run", "--rm", "-v", f"{project}:/builds/p", "-w", "/builds/p",
               "-e", "GITLAB_CI=true", "-e", "CI=true", "-e", "CI_PROJECT_DIR=/builds/p",
               "-e", "CI_PROJECT_PATH=example/project", "-e", "CI_PIPELINE_ID=1",
               "-e", "CI_JOB_ID=1", "-e", "CI_SERVER_URL=https://gitlab.example.com"]
    for key, value in (env or {}).items():
        command += ["-e", f"{key}={value}"]
    command += ["--entrypoint", "", body["image"]["name"], "sh", "/builds/p/job.sh"]
    result = subprocess.run(command, capture_output=True, text=True)
    return result, project


class ComponentTest(unittest.TestCase):
    def test_every_reference_names_a_declared_input_and_every_input_is_used(self):
        spec, job = load()
        declared = set(spec["spec"]["inputs"])
        with open(COMPONENT, encoding="utf-8") as handle:
            used = {m.group(1) for m in REFERENCE.finditer(handle.read().split("\n---\n", 1)[1])}
        self.assertEqual(used, declared)

    def test_pins_the_release_govern_release_json_names(self):
        with open(PIN, encoding="utf-8") as handle:
            pin = json.load(handle)
        _, body = render()
        variables = body["variables"]
        self.assertEqual(variables["GOVERN_PIN_VERSION"], pin["version"])
        self.assertEqual(variables["GOVERN_PIN_TAG"], pin["tag"])
        self.assertEqual(variables["GOVERN_PIN_BASE"], pin["base"])
        self.assertEqual(variables["GOVERN_SUM_LINUX_X64"], pin["sha256"]["linux-x64"])
        self.assertEqual(variables["GOVERN_SUM_LINUX_ARM64"], pin["sha256"]["linux-arm64"])

    def test_names_the_job_and_stage_it_is_given(self):
        name, body = render(job_name="deploy-gate", stage="deploy")
        self.assertEqual(name, "deploy-gate")
        self.assertEqual(body["stage"], "deploy")
        self.assertEqual(body["artifacts"]["reports"]["dotenv"], "govern.env")
        self.assertEqual(body["image"], {"name": "alpine:3.21", "entrypoint": [""]})

    def test_shadow_runs_the_command_as_written_and_records_the_verdict(self):
        # Quotes, a colon and a dollar sign reach the shell as the pipeline wrote them.
        _, body = render(mode="shadow", run="printf '%s\\n' \"it's: $((1 + 1)) ran\" > ran.txt")
        result, project = run_job(body)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        with open(os.path.join(project, "ran.txt"), encoding="utf-8") as handle:
            self.assertEqual(handle.read(), "it's: 2 ran\n")
        self.assertIn("Verified SHA-256", result.stderr)
        self.assertIn("DECIONIS_API_KEY", result.stdout + result.stderr)
        with open(os.path.join(project, "govern.env"), encoding="utf-8") as handle:
            outputs = handle.read()
        self.assertIn("GOVERN_MODE=SHADOW", outputs)
        self.assertIn("GOVERN_EXECUTED=true", outputs)

    def test_enforce_without_a_key_fails_and_never_starts_the_command(self):
        _, body = render(run="touch ran.txt")
        result, project = run_job(body)
        self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertFalse(os.path.exists(os.path.join(project, "ran.txt")))

    def test_refuses_an_archive_the_pin_does_not_name(self):
        _, body = render(mode="shadow", run="touch ran.txt")
        result, project = run_job(body, tamper=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("refusing to run it", result.stderr)
        self.assertFalse(os.path.exists(os.path.join(project, "ran.txt")))

    def test_terraform_applies_the_saved_plan_in_a_terraform_image(self):
        image = "hashicorp/terraform:1.10"

        def saved_plan(project):
            # An empty configuration: a plan with no changes, saved the way an
            # earlier job would save it.
            with open(os.path.join(project, "main.tf"), "w", encoding="utf-8") as handle:
                handle.write("")
            subprocess.run(
                ["docker", "run", "--rm", "-v", f"{project}:/w", "-w", "/w", image,
                 "plan", "-input=false", "-out=tfplan"],
                check=True, capture_output=True,
            )

        _, body = render(image=image, command="terraform", plan="tfplan", mode="shadow")
        result, _ = run_job(body, prepare=saved_plan)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn("Apply complete", result.stdout + result.stderr)

    def test_an_empty_input_leaves_govern_s_own_default(self):
        _, body = render(policy_file="")
        script = "\n".join(body["script"])
        self.assertIn("governed GOVERN_POLICY_FILE ''", script)
        self.assertIn('if [ -n "$2" ]', script)


if __name__ == "__main__":
    unittest.main(verbosity=2)
