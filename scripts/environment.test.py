#!/usr/bin/env python3
"""Exercise deployment and cleanup boundaries using local CLI fakes only."""
import json
import os
from pathlib import Path
import shutil
# Controlled unittest harness runs fixed scripts against fake CLIs.
import subprocess  # nosec B404
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
BASH = shutil.which("bash")
if BASH is None:
    raise RuntimeError("Bash is required for script tests")

FAKE_CLI = r'''
import json, os, sys
from pathlib import Path

tool = Path(sys.argv[0]).name
args = sys.argv[1:]
name = os.environ.get("TRIVIA_ENV_NAME", "")
workspace = name or "default"
prefix = "serverlessq" + ("-" + name if name else "")
storage = Path(os.environ["TRIVIA_TEST_DIR"])
call = {"tool": tool, "args": args, "workspace": workspace, "cwd": str(Path.cwd()),
        "web_origin": os.environ.get("WEB_ORIGIN"),
        "placeholder": os.environ.get("TRIVIA_CODE_PLACEHOLDER")}
if tool == "npm" and args and args[0] in ["ci", "install"]:
    call.update({
        "manifest": Path("package.json").read_text(),
        "lock": Path("package-lock.json").read_text() if Path("package-lock.json").exists() else None,
        "shared_present": Path("node_modules/@serverlessq/shared").exists(),
    })
with (storage / "calls.jsonl").open("a") as log:
    log.write(json.dumps(call) + "\n")

def arg(key):
    return args[args.index(key) + 1]

def stack_values():
    table_prefix = name + "-" if name else "dev-"
    values = {
        "primary_region": "us-east-1",
        "ddb_region": os.environ.get("TRIVIA_TEST_DDB_REGION", "us-east-1"),
        "cognito_region": os.environ.get("TRIVIA_TEST_COGNITO_REGION", "us-east-1"),
        "cognito_user_pool_id": "us-east-1_" + (name or "default"),
        "cognito_app_client_id": "client-" + (name or "default"),
        "regions": ["us-east-1", "us-west-2"],
        "code_bucket": prefix + "-web-code-123456789012",
        "api_execution_role_arn": "arn:aws:iam::123456789012:role/" + prefix + "-api-web-role",
        "web_execution_role_arn": "arn:aws:iam::123456789012:role/" + prefix + "-web-web-role",
        "table_names": {entity: table_prefix + "serverlessq-" + entity for entity in
                        ["question-sets", "questions", "games", "participants", "answers", "scores"]}
    }
    # The default fake deliberately omits the names a default stack leaves implicit.
    if name:
        values.update(environment_name=name, api_function_name=prefix + "-api",
                      web_function_name=prefix + "-web", table_prefix=table_prefix)
    if os.environ.get("TRIVIA_TEST_WRONG_STATE"):
        values["environment_name"] = "demo2"
    return values
def stack_file(stack):
    return storage / ("stack." + stack)
def stack_missing(stack=None):
    stack = stack or arg("--stack-name")
    if stack == prefix:
        return (storage / (workspace + ".destroyed")).exists()
    return not stack_file(stack).exists()
def stack_not_found():
    print("An error occurred (ValidationError) when calling the operation: Stack with id "
          + arg("--stack-name") + " does not exist", file=sys.stderr)
    sys.exit(255)
if tool == "npm":
    if args[-2:] == ["run", "build"]:
        if os.environ.get("TRIVIA_TEST_BUILD_FAIL"):
            print("test compiler error")
            sys.exit(1)
        prefix_dir = Path(arg("--prefix"))
        build_dir = prefix_dir / "packages/shared" if "--workspace" in args else prefix_dir
        (build_dir / "dist").mkdir(parents=True, exist_ok=True)
        (build_dir / "dist/index.js").write_text("// explicit test build output\n")
    if args and args[0] == "install":
        print("deployment must use committed locks with npm ci", file=sys.stderr)
        sys.exit(1)
    if args and args[0] == "ci":
        if os.environ.get("TRIVIA_TEST_CI_FAIL"):
            print("test locked installation failed", file=sys.stderr)
            sys.exit(1)
        Path("node_modules").mkdir()
    if "pack" in args:
        print("shared.tgz")
elif tool == "npx":
    # Stands in for the CDK CLI: a deploy records the stacks it names.
    if args[:2] == ["--no-install", "cdk"] and "deploy" in args:
        params = {}
        for index, value in enumerate(args):
            if value == "--parameters":
                key, _, parameter = args[index + 1].partition("=")
                params[key.split(":", 1)[1]] = parameter
        for stack in [a for a in args[2:] if a.startswith(prefix)]:
            if stack.endswith("-functions"):
                outputs = {"ApiEndpointUrl": "https://" + prefix + "-api.example.test",
                           "WebEndpointUrl": "https://" + prefix + "-web.example.test",
                           "ApiRevisionId": os.environ.get("TRIVIA_TEST_API_REVISION", "api-rev-1"),
                           "WebRevisionId": os.environ.get("TRIVIA_TEST_WEB_REVISION", "web-rev-1")}
                if os.environ.get("WEB_ORIGIN"):
                    outputs["ApiWebOrigin"] = os.environ["WEB_ORIGIN"]
            else:
                outputs = {}
            if stack.endswith("-multi"):
                for key in ["ApiRevisionId", "WebRevisionId"]:
                    if key not in params:
                        print("Parameter " + key + " is required", file=sys.stderr)
                        sys.exit(1)
            stack_file(stack).write_text(json.dumps(
                [{"OutputKey": k, "OutputValue": v} for k, v in outputs.items()]))
elif tool == "curl":
    if os.environ.get("TRIVIA_TEST_SMOKE_FAIL"):
        print("test smoke failed", file=sys.stderr)
        sys.exit(22)
    print('{"status":"ok"}')
elif tool == "aws":
    operation = args[:2]
    if operation == ["sts", "get-caller-identity"]:
        print(os.environ.get("TRIVIA_TEST_ACCOUNT", "123456789012"))
    elif operation == ["cloudformation", "describe-stacks"]:
        stack = arg("--stack-name")
        if stack_missing():
            stack_not_found()
        if stack == prefix:
            outputs = [{"OutputKey": "".join(part.title() for part in key.split("_")),
                        "OutputValue": value if isinstance(value, str) else json.dumps(value)}
                       for key, value in stack_values().items()]
        else:
            outputs = json.loads(stack_file(stack).read_text())
        print(json.dumps({"Stacks": [{"StackName": stack, "Outputs": outputs}]}))
    elif operation == ["cloudformation", "list-stack-resources"]:
        if stack_missing():
            stack_not_found()
        print("2")
    elif operation == ["cloudformation", "delete-stack"] and arg("--stack-name") != prefix:
        stack_file(arg("--stack-name")).unlink()
    elif operation == ["cloudformation", "delete-stack"]:
        bucket = storage / "bucket.json"
        if bucket.exists():
            if json.loads(bucket.read_text())["Versions"] or json.loads(bucket.read_text())["DeleteMarkers"]:
                # CloudFormation cannot delete a non-empty bucket.
                (storage / "stack-delete-failed").touch()
                sys.exit(0)
            bucket.unlink()
        (storage / (workspace + ".destroyed")).touch()
    elif operation == ["cloudformation", "wait"]:
        if (storage / "stack-delete-failed").exists():
            print("Waiter StackDeleteComplete failed: DELETE_FAILED", file=sys.stderr)
            sys.exit(255)
    elif operation == ["cognito-idp", "admin-get-user"]:
        if not (storage / ("admin." + arg("--username"))).exists():
            print("An error occurred (UserNotFoundException) when calling the AdminGetUser "
                  "operation: User does not exist.", file=sys.stderr)
            sys.exit(254)
    elif operation == ["cognito-idp", "admin-create-user"]:
        (storage / ("admin." + arg("--username"))).touch()
    elif operation == ["cognito-idp", "admin-add-user-to-group"]:
        pass
    elif operation == ["configure", "get"]:
        sys.exit(1)
    elif operation == ["dynamodb", "describe-table"]:
        # No tables anywhere in the fake account, worded like the real error.
        print("An error occurred (ResourceNotFoundException) when calling the DescribeTable operation", file=sys.stderr)
        sys.exit(1)
    elif operation == ["s3api", "head-bucket"] and (storage / "bucket.json").exists():
        pass
    elif operation == ["s3api", "list-object-versions"]:
        contents = json.loads((storage / "bucket.json").read_text())
        kind = "Versions" if "(Versions[]" in arg("--query") else "DeleteMarkers"
        limit = int(arg("--max-items"))
        print(json.dumps({"Objects": contents[kind][:limit]}))
    elif operation == ["s3api", "delete-objects"]:
        contents = json.loads((storage / "bucket.json").read_text())
        batch = json.loads(Path(arg("--delete").removeprefix("file://")).read_text())["Objects"]
        if len(batch) > 1000:
            raise RuntimeError("DeleteObjects accepts at most 1000 keys")
        for kind in ["Versions", "DeleteMarkers"]:
            contents[kind] = [item for item in contents[kind] if item not in batch]
        (storage / "bucket.json").write_text(json.dumps(contents))
    elif operation == ["s3api", "delete-bucket"]:
        (storage / "bucket.json").unlink()
    elif operation in [["s3api", "head-bucket"], ["cognito-idp", "describe-user-pool"]]:
        sys.exit(1)
    elif operation == ["logs", "describe-log-groups"]:
        log_prefix = arg("--log-group-name-prefix")
        log_region = arg("--region")
        state_path = storage / ("logs-" + log_region + "-" + log_prefix.rsplit("/", 1)[-1] + ".json")
        if not state_path.exists():
            state_path.write_text(json.dumps([
                log_prefix,
                log_prefix + ".local",
                log_prefix + "/rev-1",
                log_prefix + "-foreign/rev-1",
                log_prefix + ".local-foreign",
            ]))
        print(json.dumps({"logGroups": [
            {"logGroupName": group} for group in json.loads(state_path.read_text())
        ]}))
    elif operation == ["logs", "create-log-group"]:
        group = arg("--log-group-name")
        log_region = arg("--region")
        state_path = storage / ("logs-" + log_region + "-" + group.rsplit("/", 1)[-1] + ".json")
        if not state_path.exists():
            state_path.write_text(json.dumps([
                group,
                group + ".local",
                group + "/rev-1",
                group + "-foreign/rev-1",
                group + ".local-foreign",
            ]))
        groups = json.loads(state_path.read_text())
        if group in groups:
            print("ResourceAlreadyExistsException: log group exists", file=sys.stderr)
            sys.exit(255)
        groups.append(group)
        state_path.write_text(json.dumps(groups))
    elif operation == ["logs", "put-retention-policy"]:
        pass
    elif operation == ["logs", "delete-log-group"]:
        if not os.environ.get("TRIVIA_TEST_LOG_DELETE_IGNORED"):
            group = arg("--log-group-name")
            for state_path in storage.glob("logs-*.json"):
                groups = json.loads(state_path.read_text())
                state_path.write_text(json.dumps([candidate for candidate in groups
                                                  if candidate != group]))
    else:
        raise RuntimeError("unexpected AWS command: " + str(args))
else:
    raise RuntimeError("unexpected tool: " + tool)
'''


class EnvironmentTest(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix="trivia-environment-test-")
        self.directory = Path(self.temporary.name).resolve()
        # Copy source inputs only. Fake builds produce dist explicitly, so
        # ignored output in a developer's checkout cannot make tests pass.
        self.root = self.directory / "project"
        shutil.copytree(ROOT / "scripts", self.root / "scripts",
                        ignore=shutil.ignore_patterns("__pycache__"))
        shutil.copytree(ROOT / "packages", self.root / "packages",
                        ignore=shutil.ignore_patterns("node_modules", "dist", "*.tsbuildinfo"))
        shutil.copy2(ROOT / "package.json", self.root / "package.json")
        (self.root / "infra/cdk").mkdir(parents=True)
        if (ROOT / "deploy/locks").exists():
            shutil.copytree(ROOT / "deploy/locks", self.root / "deploy/locks",
                            ignore=shutil.ignore_patterns("node_modules"))
        fake_bin = self.directory / "bin"
        fake_bin.mkdir()
        for tool in ["aws", "npm", "npx", "curl"]:
            path = fake_bin / tool
            path.write_text(f"#!{sys.executable}\n" + FAKE_CLI)
            path.chmod(0o755)
        self.environment = dict(os.environ)
        for key in ["TRIVIA_ENV_NAME", "API_FUNCTION", "WEB_FUNCTION", "TABLE_PREFIX",
                    "REPLICA_REGIONS", "TRIVIA_SKIP_PACKAGE", "TRIVIA_CODE_PLACEHOLDER",
                    "API_BASE_URL", "PRIMARY_REGION", "REGION", "REVISION_ID",
                    "WEB_ORIGIN", "EARLY_REVEAL", "ENDPOINT_RATE_LIMIT",
                    "ENDPOINT_MAX_ENVIRONMENTS", "LOG_RETENTION_DAYS", "ADMIN_EMAIL"]:
            self.environment.pop(key, None)
        self.environment.update(PATH=f"{fake_bin}:{os.environ['PATH']}",
                                TRIVIA_TEST_DIR=str(self.directory))

    def tearDown(self):
        self.temporary.cleanup()

    def run_script(self, script, *args, environment="demo1", extra=None, success=True):
        env = dict(self.environment, TRIVIA_ENV_NAME=environment)
        env.update(extra or {})
        # Fixed repository scripts and unittest arguments, with no command shell.
        result = subprocess.run([BASH, str(self.root / "scripts" / script), *args],
                                cwd=self.root, env=env, text=True, capture_output=True, shell=False)  # nosec B603
        if success:
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        else:
            self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
        return result

    def calls(self):
        path = self.directory / "calls.jsonl"
        return [json.loads(line) for line in path.read_text().splitlines()] if path.exists() else []
    def cdk_calls(self):
        return [c for c in self.calls() if c["tool"] == "npx"]
    def cdk_deploys(self):
        return [c for c in self.cdk_calls() if "deploy" in c["args"]]
    def option_values(self, args, option):
        return [args[i + 1] for i, value in enumerate(args) if value == option]
    def test_home_deployment_runs_two_passes_then_smokes_health(self):
        self.run_script("deploy.sh")
        deploys = self.cdk_deploys()
        self.assertEqual(len(deploys), 2)
        for call in deploys:
            self.assertIn("serverlessq-demo1-functions", call["args"])
            self.assertEqual(call["args"][:3], ["--no-install", "cdk", "deploy"])
            self.assertEqual(call["cwd"], str(self.root / "infra/cdk"))
        self.assertIsNone(deploys[0]["web_origin"])
        self.assertEqual(deploys[1]["web_origin"], "https://serverlessq-demo1-web.example.test")
        curls = [c["args"] for c in self.calls() if c["tool"] == "curl"]
        self.assertEqual(len(curls), 1)
        self.assertEqual(curls[0][-1], "https://serverlessq-demo1-api.example.test/api/health")
        # Packaging ran before the first deploy and never touched an upload API.
        calls = self.calls()
        first_deploy = calls.index(deploys[0])
        self.assertTrue(any(c["tool"] == "npm" and c["args"][:1] == ["ci"] for c in calls[:first_deploy]))
        self.assertTrue((self.root / "infra/cdk/build/api/index.js").exists())
        self.assertFalse(any(c["args"][:1] == ["s3api"] or c["args"][:1] == ["lambda-web"] for c in calls))
    def test_rerun_keeps_the_known_origin_and_skips_the_second_pass(self):
        self.run_script("deploy.sh")
        start = len(self.cdk_deploys())
        self.run_script("deploy.sh")
        deploys = self.cdk_deploys()[start:]
        self.assertEqual(len(deploys), 1)
        self.assertEqual(deploys[0]["web_origin"], "https://serverlessq-demo1-web.example.test")
    def test_explicit_web_origin_skips_the_second_pass(self):
        self.run_script("deploy.sh", extra={"WEB_ORIGIN": "https://app.example.test"})
        deploys = self.cdk_deploys()
        self.assertEqual(len(deploys), 1)
        self.assertEqual(deploys[0]["web_origin"], "https://app.example.test")
    def test_zero_rate_limit_skips_the_health_smoke(self):
        self.run_script("deploy.sh", extra={"ENDPOINT_RATE_LIMIT": "0"})
        self.assertFalse(any(c["tool"] == "curl" for c in self.calls()))
    def test_smoke_failure_fails_the_deployment(self):
        self.run_script("deploy.sh", extra={"TRIVIA_TEST_SMOKE_FAIL": "1"}, success=False)
    def test_multi_region_passes_both_revision_parameters(self):
        self.run_script("deploy.sh", extra={"TRIVIA_TEST_API_REVISION": "api-rev-9",
                                            "TRIVIA_TEST_WEB_REVISION": "web-rev-9"})
        start = len(self.cdk_deploys())
        self.run_script("deploy.sh", "multi-region", extra={"REPLICA_REGIONS": "us-west-2,eu-west-1"})
        deploys = self.cdk_deploys()[start:]
        self.assertEqual(len(deploys), 1)
        args = deploys[0]["args"]
        self.assertIn("--exclusively", args)
        for stack in ["serverlessq-demo1-multi", "serverlessq-demo1-logs-us-west-2",
                      "serverlessq-demo1-logs-eu-west-1"]:
            self.assertIn(stack, args)
        self.assertNotIn("serverlessq-demo1-functions", args)
        self.assertEqual(sorted(self.option_values(args, "--parameters")), [
            "serverlessq-demo1-multi:ApiRevisionId=api-rev-9",
            "serverlessq-demo1-multi:WebRevisionId=web-rev-9"])
    def test_multi_region_requires_replica_regions_and_a_home_deployment(self):
        self.run_script("deploy.sh", "multi-region", success=False)
        self.assertEqual(self.calls(), [])
        result = self.run_script("deploy.sh", "multi-region",
                                 extra={"REPLICA_REGIONS": "us-west-2"}, success=False)
        self.assertIn("scripts/deploy.sh", result.stderr)
        self.assertEqual(self.cdk_deploys(), [])
    def test_removed_arguments_are_rejected_before_calling_external_tools(self):
        for arguments in [("api",), ("web",), ("api", "multi-region"), ("prepare",),
                          ("multi-region", "extra")]:
            with self.subTest(arguments=arguments):
                start = len(self.calls())
                result = self.run_script("deploy.sh", *arguments, success=False)
                self.assertIn("Usage: scripts/deploy.sh [multi-region]", result.stderr)
                self.assertEqual(len(self.calls()), start)
    def test_each_environment_deploys_its_own_functions_stack(self):
        for name in ["", "demo1", "demo2"]:
            prefix = "serverlessq" + ("-" + name if name else "")
            start = len(self.cdk_deploys())
            self.run_script("deploy.sh", environment=name)
            for call in self.cdk_deploys()[start:]:
                stacks = [a for a in call["args"] if a.startswith("serverlessq")]
                self.assertEqual(stacks, [prefix + "-functions"])
    def test_cdk_wrapper_packages_before_functions_deploy_but_not_for_the_supporting_stack(self):
        self.run_script("cdk.sh", "deploy", "serverlessq-demo1-functions")
        calls = self.calls()
        deploy = next(c for c in calls if c["tool"] == "npx")
        self.assertTrue(any(c["tool"] == "npm" and c["args"][:1] == ["ci"]
                            for c in calls[:calls.index(deploy)]))
        self.assertIsNone(deploy["placeholder"])
        start = len(self.calls())
        self.run_script("cdk.sh", "deploy", "serverlessq-demo1")
        new_calls = self.calls()[start:]
        self.assertEqual([c["tool"] for c in new_calls], ["npx"])
        self.assertEqual(new_calls[0]["placeholder"], "1")
        start = len(self.calls())
        self.run_script("cdk.sh", "synth", "--all", "-o", "out", extra={"TRIVIA_SKIP_PACKAGE": "1"})
        self.assertEqual([c["tool"] for c in self.calls()[start:]], ["npx"])
        start = len(self.calls())
        self.run_script("cdk.sh", "synth", "--all", "-o", "out")
        self.assertTrue(any(c["tool"] == "npm" for c in self.calls()[start:]))
        start = len(self.calls())
        self.run_script("cdk.sh", "list")
        self.assertEqual([c["tool"] for c in self.calls()[start:]], ["npx"])
    def test_package_functions_stages_runtime_files_only(self):
        self.run_script("package-functions.sh")
        api = self.root / "infra/cdk/build/api"
        web = self.root / "infra/cdk/build/web"
        self.assertTrue((api / "node_modules/@serverlessq/shared/dist/index.js").exists())
        self.assertTrue((api / "package-lock.json").exists())
        self.assertTrue((web / "index.js").exists())
        self.assertTrue((web / "security-headers.js").exists())
        self.assertTrue((web / "dist/index.js").exists())
        for staged in [api, web]:
            self.assertEqual([p for p in staged.rglob("*.test.*")], [])
            self.assertIn("registry.npmjs.org", (staged / ".npmrc").read_text())
        self.run_script("package-functions.sh", "bogus", success=False)
    def test_invalid_and_mismatched_environments_stop_before_deployment(self):
        for name in ["../bad", "Demo1", "default", "demo--1", "demo1-", "1demo", "a" * 21]:
            self.run_script("infra-outputs.sh", environment=name, success=False)
            self.run_script("cdk.sh", "deploy", environment=name, success=False)
            self.run_script("deploy.sh", environment=name, success=False)
        self.assertEqual(self.calls(), [])
        for extra in [{"TABLE_PREFIX": "demo2-"}, {"TRIVIA_TEST_WRONG_STATE": "1"}]:
            self.run_script("deploy.sh", extra=extra, success=False)
        self.assertEqual(self.cdk_deploys(), [])
    def test_teardown_uses_selected_state_and_exact_log_and_table_names(self):
        self.run_script("deploy.sh", environment="demo2")
        self.run_script("deploy.sh", environment="demo1")
        self.run_script("deploy.sh", "multi-region", extra={"REPLICA_REGIONS": "us-west-2"})
        dry_run = self.run_script("teardown.sh", "--dry-run")
        self.assertIn("demo1", dry_run.stdout)
        self.assertFalse(any(c["args"][:2] == ["cloudformation", "delete-stack"] for c in self.calls()))
        self.run_script("teardown.sh", "--yes")
        self.assertTrue((self.directory / "stack.serverlessq-demo2-functions").exists())
        for stack in ["multi", "logs-us-west-2", "functions"]:
            self.assertFalse((self.directory / f"stack.serverlessq-demo1-{stack}").exists())
        self.assertTrue((self.directory / "demo1.destroyed").exists())
        self.assertFalse((self.directory / "demo2.destroyed").exists())
        destroys = [call for call in self.calls()
                    if call["args"][:2] == ["cloudformation", "delete-stack"]]
        self.assertEqual([c["args"][c["args"].index("--stack-name") + 1] for c in destroys], [
            "serverlessq-demo1-multi", "serverlessq-demo1-logs-us-west-2",
            "serverlessq-demo1-functions", "serverlessq-demo1"])
        self.assertEqual(destroys[1]["args"][destroys[1]["args"].index("--region") + 1], "us-west-2")
        self.assertEqual(destroys[0]["args"][destroys[0]["args"].index("--region") + 1], "us-east-1")
        deleted_log_groups = {
            (
                call["args"][call["args"].index("--log-group-name") + 1],
                call["args"][call["args"].index("--region") + 1],
            )
            for call in self.calls()
            if call["args"][:2] == ["logs", "delete-log-group"]
        }
        expected_log_groups = {
            (f"/aws/lambda/web/serverlessq-demo1-{function}{suffix}", "us-east-1")
            for function in ["api", "web"]
            for suffix in ["", ".local", "/rev-1"]
        }
        expected_log_groups.update({
            (f"/aws/lambda/web/serverlessq-demo1-{function}.local", "us-west-2")
            for function in ["api", "web"]
        })
        self.assertEqual(deleted_log_groups, expected_log_groups)
        for call in self.calls():
            if call["args"][:2] == ["logs", "delete-log-group"]:
                group = call["args"][call["args"].index("--log-group-name") + 1]
                self.assertNotIn("-foreign", group)
            if call["args"][:2] == ["dynamodb", "describe-table"]:
                self.assertTrue(call["args"][3].startswith("demo1-serverlessq-"))
        self.run_script("teardown.sh", "--yes", extra={"REGION": "us-east-1"})  # empty-state rerun
        rerun = self.run_script("teardown.sh", "--dry-run", extra={"REGION": "us-east-1"})
        self.assertIn("serverlessq-demo1-web-code-123456789012-us-east-1", rerun.stdout)

    def test_teardown_empties_the_versioned_code_bucket_before_deleting_the_stack(self):
        (self.directory / "bucket.json").write_text(json.dumps({
            "Versions": [{"Key": f"api/function.zip", "VersionId": f"v{i}"} for i in range(1500)],
            "DeleteMarkers": [{"Key": "web/function.zip", "VersionId": "m1"}],
        }))
        self.run_script("teardown.sh", "--yes")
        self.assertFalse((self.directory / "bucket.json").exists())
        self.assertTrue((self.directory / "demo1.destroyed").exists())
        operations = [c["args"][:2] for c in self.calls() if c["tool"] == "aws"]
        # The supporting stack, which owns the bucket, is the last one deleted.
        self.assertLess(operations.index(["s3api", "delete-objects"]),
                        len(operations) - 1 - operations[::-1].index(["cloudformation", "delete-stack"]))
        self.assertEqual(operations.count(["s3api", "delete-objects"]), 3)
    def test_seed_without_admin_email_does_not_touch_cognito(self):
        self.run_script("seed.sh")
        self.assertFalse(any(c["args"][:1] == ["cognito-idp"] for c in self.calls()))
    def test_seed_bootstraps_the_administrator_idempotently(self):
        email = "admin@example.com"
        for _ in range(2):
            self.run_script("seed.sh", extra={"ADMIN_EMAIL": email})
        cognito = [c["args"] for c in self.calls() if c["args"][:1] == ["cognito-idp"]]
        operations = [args[1] for args in cognito]
        self.assertEqual(operations, ["admin-get-user", "admin-create-user", "admin-add-user-to-group",
                                      "admin-get-user", "admin-add-user-to-group"])
        for args in cognito:
            self.assertEqual(args[args.index("--user-pool-id") + 1], "us-east-1_demo1")
            self.assertEqual(args[args.index("--username") + 1], email)
        group = cognito[2]
        self.assertEqual(group[group.index("--group-name") + 1], "admins")
        self.assertNotIn("--temporary-password", cognito[1])
    def test_seed_rejects_an_invalid_admin_email_before_seeding(self):
        self.run_script("seed.sh", extra={"ADMIN_EMAIL": "not-an-email"}, success=False)
        self.assertFalse(any(c["tool"] == "npm" for c in self.calls()))
        self.assertFalse(any(c["args"][:1] == ["cognito-idp"] for c in self.calls()))
    def test_teardown_fails_if_an_exact_log_group_survives_deletion(self):
        result = self.run_script(
            "teardown.sh", "--yes",
            extra={"TRIVIA_TEST_LOG_DELETE_IGNORED": "1"},
            success=False,
        )
        self.assertIn("log group(s) survived", result.stderr)
        self.assertIn("the stack was retained", result.stderr)
        self.assertIn("STILL PRESENT: log group", result.stdout)



if __name__ == "__main__":
    unittest.main()
