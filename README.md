# aws-lambda-web-function-trivia-cdk

ServerlessQ trivia on AWS Lambda Web Functions, with its supporting
infrastructure defined in the AWS CDK (TypeScript).

This project is based on
[aws-samples/sample-aws-lambda-web-functions-live-trivia](https://github.com/aws-samples/sample-aws-lambda-web-functions-live-trivia),
which defines the same infrastructure with Terraform. This version replaces
Terraform with a CDK stack in `infra/cdk`, and the deployment, seed, and
teardown scripts read that stack's CloudFormation outputs. The application code
is unchanged.


ServerlessQ is a multiplayer trivia sample built with Node.js 24, Express,
React, AWS Lambda Web Functions, Amazon DynamoDB, and Amazon Cognito. Players
join a game from a link or QR code, answer timed questions, and receive game
state and leaderboard updates through Server-Sent Events (SSE).

This is sample code for non-production usage. You should work with your
security and legal teams to meet your organizational security, regulatory, and
compliance requirements before deployment. Deploy it in a development AWS
account, use endpoint limits, and remove the resources when finished.

## Architecture

[![ServerlessQ architecture showing the browser, two Lambda Web Functions, Amazon
DynamoDB, Amazon Cognito, Amazon S3, and Amazon
CloudWatch](diagrams/serverlessq-architecture.png)](diagrams/serverlessq-architecture.png)

The diagram shows the default single-region data plane. Optional MultiRegion
endpoints can serve the same function revision from additional regions, while
the six DynamoDB tables remain in `primary_region`.

Two independently deployed Lambda Web Functions serve the application:

- `serverlessq-web` serves the built React application and `/config.json`.
- `serverlessq-api` serves public game routes, SSE streams, and authenticated
  administration routes.

Six DynamoDB tables hold question sets, questions, games, participants, answers,
and scores. A game snapshots its selected questions when created. One SSE
poller per game per execution environment reads shared state and broadcasts
updates to that environment's connected browsers. The browser reconnects
streams and falls back to polling after repeated failures. Public leaderboard
rows contain display names and scores, but not the player identifiers used by
the answer endpoint.

Cognito authenticates administrators with a public app client and authorizes
members of the `admins` group. Player routes remain anonymous. The frontend's
IAM role permits logging; the API role permits access to the application
tables and logging. A private, versioned S3 bucket stores the function code that CDK publishes.
CloudWatch receives application logs and metrics.

All persistent resources live in `primary_region`. Optional MultiRegion
endpoints run the same function revision in additional regions and access the
same regional DynamoDB tables. `replica_regions` selects additional function
regions; it does not create DynamoDB replicas.

Detailed diagrams cover:

- [Function revisions and endpoint traffic](diagrams/diagrams.md#function-revision-and-endpoint)
- [Runtime configuration and administrator authentication](diagrams/diagrams.md#runtime-configuration-and-authentication)
- [Shared SSE polling and browser reconnects](diagrams/diagrams.md#shared-sse-poller-and-reconnects)
- [Answer submission and round settlement](diagrams/diagrams.md#answers-and-round-settlement)

See the complete [architecture and request-flow
documentation](diagrams/diagrams.md), or download and edit the
[draw.io, PNG, and SVG architecture assets](diagrams/serverlessq-architecture.md).

## Prerequisites

- Node.js 24 and npm. `.nvmrc` selects the supported major version.
- The AWS CDK, installed by `npm ci` from the pinned `aws-cdk` and
  `aws-cdk-lib` versions in `package.json`. No global install is needed.
- The AWS CLI, `jq`, and Bash. `scripts/deploy.sh` and `scripts/teardown.sh`
  use read-only and stack-deletion CloudFormation calls. Only
  `scripts/per-region-ddb.sh` still needs the `aws lambda-web` commands (AWS CLI
  2.37.13 or later).
- AWS credentials for a development account with permission to create the
  resources declared in `infra/cdk` and deploy Lambda Web Functions through
  CloudFormation.
- Access to Lambda Web Functions in the selected region.

Use your own CLI profile and region:

```bash
export AWS_PROFILE=my-development-profile
export AWS_REGION=us-east-1
aws sts get-caller-identity
nvm use
npm ci
```

No account number, deployed URL, or administrator password is supplied by this
repository. Infrastructure state lives in CloudFormation in your account, so
there is no local state file to protect.

The CDK needs a one-time bootstrap per account and region, which you run
yourself. Check for it, and bootstrap only if the stack is missing:

```bash
aws cloudformation describe-stacks --stack-name CDKToolkit \
  --query 'Stacks[0].StackStatus' --output text \
  || scripts/cdk.sh bootstrap
```

Bootstrap every region that hosts a stack, including each region in
`REPLICA_REGIONS` when you use the optional MultiRegion endpoint.

Test the web application locally (see [Local development](#local-development))
before you deploy anything beyond the supporting stack.
## Quick start: deploy the Web Functions

Run these commands in order from this directory. Skip the bootstrap if the
`CDKToolkit` stack already exists in your account and region. Leave
`TRIVIA_ENV_NAME` unset to use the default stack names `serverlessq` and
`serverlessq-functions`. If you set it, use the same value in every command.

```bash
export AWS_PROFILE=my-development-profile   # omit if you use the default profile
export AWS_REGION=us-east-1
aws sts get-caller-identity                 # confirm the account
nvm use && npm ci

# One time per account and region
aws cloudformation describe-stacks --stack-name CDKToolkit \
  --query 'Stacks[0].StackStatus' --output text || scripts/cdk.sh bootstrap

# 1. Supporting stack: tables, Cognito, roles, code bucket
scripts/cdk.sh deploy serverlessq

# 2. Web Functions: api and web, then the exact web origin, then a health check
scripts/deploy.sh

# 3. Optional: sample questions and the first administrator
npm run build
ADMIN_EMAIL=you@example.com scripts/seed.sh
```

`scripts/deploy.sh` prints the `Web` and `Api` URLs when it finishes. Step 1
must come first: without it, `scripts/deploy.sh` stops with
`Stack 'serverlessq' has no outputs`. The sections below explain each step.

## Create the supporting infrastructure

The CDK app in `infra/cdk` defines several stacks that you deploy at
different times:

| Stack                           | Contents                                                              | Deployed by                       |
| ------------------------------- | --------------------------------------------------------------------- | --------------------------------- |
| `serverlessq[-env]`             | DynamoDB tables, Cognito pool, execution roles, code bucket           | `scripts/cdk.sh deploy <stack>`   |
| `serverlessq[-env]-functions`   | The `serverlessq-api` and `serverlessq-web` Web Functions, `home` endpoints, log groups | `scripts/deploy.sh` |
| `serverlessq[-env]-multi`       | Optional `global` MultiRegion endpoints; only when `REPLICA_REGIONS` is set | `scripts/deploy.sh multi-region` |
| `serverlessq[-env]-logs-<region>` | Pre-created log groups in each replica region                       | `scripts/deploy.sh multi-region`  |

Deploy the supporting stack first. The app has several stacks, so name it
explicitly; it needs no built function code:

```bash
export TRIVIA_ENV_NAME=dev
scripts/cdk.sh diff serverlessq-dev
scripts/cdk.sh deploy serverlessq-dev
npm run build
ADMIN_EMAIL=you@example.com scripts/seed.sh
```

Without `TRIVIA_ENV_NAME` the stack is named `serverlessq`. Review the diff
before deploying. `scripts/cdk.sh` passes its arguments to the CDK CLI for the
selected environment and never deploys by itself. For `synth`, `diff`, and
`deploy` it first runs `scripts/package-functions.sh`, which builds the
functions into `infra/cdk/build/{api,web}`, unless you name only the supporting
stack or set `TRIVIA_SKIP_PACKAGE=1`. These optional variables configure the
stacks:

| Variable          | Default     | Meaning                                                        |
| ----------------- | ----------- | -------------------------------------------------------------- |
| `PRIMARY_REGION`  | `us-east-1` | Region of the tables, Cognito pool, and bucket                 |
| `REPLICA_REGIONS` | empty       | Comma-separated extra regions for the MultiRegion endpoint     |
| `TABLE_PREFIX`    | empty       | Table prefix, honoured only when `TRIVIA_ENV_NAME` is unset    |
| `ENABLE_TTL`      | `true`      | Set to `false` to disable DynamoDB TTL on `expiresAt`          |

Set them the same way on every `scripts/cdk.sh` run, because a later deploy
without them reverts the stack to the defaults. When the stack is not in
`us-east-1`, also export `PRIMARY_REGION` (or `AWS_REGION`) for the other
scripts so they find it.

Environment names use 1–20 lowercase letters, digits, or hyphens, start with a
letter, and cannot contain consecutive or trailing hyphens. `default` is
reserved.

`TRIVIA_ENV_NAME=dev` produces the stack `serverlessq-dev` and names such as
`serverlessq-dev-api`, `serverlessq-dev-web`, and `dev-serverlessq-games`. Keep
the same environment, account, and region selected for deployment, seeding, and
cleanup. Unset `TRIVIA_ENV_NAME` to use the default stack, `serverlessq`, and
its configurable table prefix. Named environments derive their names and table
prefix automatically.

`scripts/infra-outputs.sh` prints the selected stack's outputs as JSON, for
example `scripts/infra-outputs.sh | jq -r .cognito_user_pool_id.value`. The
other scripts read their settings through it.

The seed creates the `AWS Trivia Sample` question set. It adopts an existing
set with that name, skips existing questions by text, and moves older matching
questions into the set. It uses AWS DynamoDB, including during local
development. `ADMIN_EMAIL` is optional; see the next section.

## Administrator bootstrap

The stack creates a Cognito user pool, a public SPA app client without a client
secret, and an `admins` group. The pool starts empty and self-registration is
disabled, so each administrator must be created by an operator with Cognito
administrator permissions. Players do not need an account.

The seed script does this when given `ADMIN_EMAIL`:

```bash
ADMIN_EMAIL=administrator@example.com scripts/seed.sh
```

It creates the user if absent, with the email address as the username, and adds
it to `admins`. Re-running is safe: an existing user is not recreated, and is
added to the group if it was missing. Cognito emails a temporary password valid
for 7 days; no password passes through the script.

If the invitation email does not arrive (check spam), set a permanent password
directly. This command puts the password in your shell history, so clear it
afterwards or prefer the email flow:

```bash
aws cognito-idp admin-set-user-password \
  --user-pool-id "$(scripts/infra-outputs.sh | jq -r .cognito_user_pool_id.value)" \
  --username administrator@example.com \
  --password 'replace-with-a-strong-password' --permanent
```

Passwords need at least 12 characters with uppercase and lowercase letters,
digits, and symbols.

Open `/admin`, sign in, and complete the required first-login password change.
The browser uses Cognito SRP authentication and stores its authenticated
session in session-scoped storage. Access tokens expire after 15 minutes and
refresh tokens after 8 hours. Admin API calls fetch a current access token.
Sign-out clears browser storage immediately and gives Cognito revocation up to
two seconds. After that deadline, the retired authentication worker is
terminated and its pending requests are denied.

The API validates the access token's signature, issuer, client, token type, and
expiry before checking `cognito:groups`. Missing or invalid identity returns
`401`; a valid user outside `admins` receives `403`. Public game routes do not
require a Cognito identity.

Verification uses the pool's public signing keys and does not query user status
on each request. Already issued access tokens can remain accepted until their
15-minute expiry after a user is disabled, removed from `admins`, or signed out.
Refresh-token revocation prevents further renewal but does not immediately
invalidate those offline-verified access tokens. Missing configuration or
unavailable signing keys returns `503 AUTH_UNAVAILABLE`.

The sample pool does not enable MFA because the included sign-in UI handles the
initial-password challenge but not Cognito MFA setup or TOTP challenges. For a
production adaptation, add those challenge flows and then require TOTP MFA in
the user pool; enabling MFA without the UI support will prevent administrators
from completing sign-in.

## Local development

You can run the API and web app locally after deploying only the stack; the
Lambda Web Functions are not needed. Locally the API uses your own AWS
credentials rather than the stack's execution role, so they need DynamoDB access
to the environment's tables. Deploy and seed first, as described in
[Create the supporting infrastructure](#create-the-supporting-infrastructure),
including an administrator if you want to use `/admin`.

In the first terminal, run the API against the environment's tables and pool:

```bash
export TRIVIA_ENV_NAME=dev
OUT="$(scripts/infra-outputs.sh)"
o() { jq -r ".$1.value" <<<"$OUT"; }
export DDB_REGION="$(o ddb_region)"
export SERVERLESSQ_TABLE_PREFIX="$(o table_prefix)"
export COGNITO_REGION="$(o cognito_region)"
export COGNITO_USER_POOL_ID="$(o cognito_user_pool_id)"
export COGNITO_APP_CLIENT_ID="$(o cognito_app_client_id)"
export WEB_ORIGIN=http://127.0.0.1:5173
make run-api
```

In a second terminal, run the Vite development frontend with the same Cognito
settings under `VITE_` names:

```bash
export TRIVIA_ENV_NAME=dev
OUT="$(scripts/infra-outputs.sh)"
o() { jq -r ".$1.value" <<<"$OUT"; }
export VITE_COGNITO_REGION="$(o cognito_region)"
export VITE_COGNITO_USER_POOL_ID="$(o cognito_user_pool_id)"
export VITE_COGNITO_APP_CLIENT_ID="$(o cognito_app_client_id)"
make dev-web
```

Open `http://127.0.0.1:5173`. For the built frontend, use
`WEB_ORIGIN=http://127.0.0.1:3001 make run-api` and `make run-web`, which reads
the unprefixed `COGNITO_*` names, then open `http://127.0.0.1:3001`. With
`NODE_ENV=development` and no `WEB_ORIGIN`, only `http://127.0.0.1:5173` is
allowed; explicit configuration replaces that default.

The API binds to `127.0.0.1:3000`, the built web host to `127.0.0.1:3001`, and
Vite to loopback port `5173`. `AWS_LAMBDA_HTTP_ENDPOINT` overrides the server
bind address in Lambda. `API_BASE_URL` configures the built web host;
`VITE_API_BASE_URL` configures the development frontend. `/config.json`
publishes the API URL and Cognito identifiers as public runtime settings.
These identifiers are configuration, not credentials.

## Deploy

Run the web application locally first (see [Local development](#local-development)).
Deploy to AWS only after it behaves as expected. With the supporting stack
deployed and the same environment selected:

```bash
scripts/deploy.sh
```

`scripts/deploy.sh` is a thin driver over the CDK. It packages the functions
with `scripts/package-functions.sh`, publishes the code to the private code
bucket through CDK, and deploys the `-functions` stack in two passes:

1. Pass 1 deploys both functions with `WEB_ORIGIN` unset, so browsers are
   denied. The web function receives the API URL as `API_BASE_URL`.
2. Pass 2 reads the `WebEndpointUrl` output and redeploys with
   `WEB_ORIGIN=<that URL>`, which creates only a new API revision. It is
   skipped when `ApiWebOrigin` already matches or when you set `WEB_ORIGIN`
   yourself (pass 1 then uses it).

The script then checks `/api/health` on the API endpoint, unless
`ENDPOINT_RATE_LIMIT=0`. CloudFormation waits for the endpoints. The `home`
endpoint follows the latest active revision.

`scripts/deploy.sh` accepts only no argument or `multi-region`. The former
`api` and `web` arguments are removed: CDK replaces only the revision whose
code or environment changed. Use the printed URLs, verify `/api/health`, and
open the web endpoint. Create a game in `/admin`, choose the seeded question
set, open its host view, and share the game-specific join URL.

To update code, edit it and run `scripts/deploy.sh` again. A changed code hash
or `REVISION_ID` (default: the short git commit, else `local`) creates a new
revision. If you use the MultiRegion endpoint, republish it afterwards with
`scripts/deploy.sh multi-region`.

| Variable                  | Default       | Meaning                                                      |
| ------------------------- | ------------- | ------------------------------------------------------------ |
| `TRIVIA_ENV_NAME`         | empty         | Environment name, which selects the stack and resource names |
| `WEB_ORIGIN`              | derived       | Exact browser origins allowed by the API                     |
| `API_BASE_URL`            | derived       | API URL used by the web function; defaults to the API endpoint |
| `ENDPOINT_RATE_LIMIT`     | `100`         | Requests per second per endpoint                             |
| `ENDPOINT_MAX_ENVIRONMENTS` | `10`        | Maximum execution environments per region                    |
| `LOG_RETENTION_DAYS`      | `14`          | CloudWatch Logs retention                                    |
| `REPLICA_REGIONS`         | empty         | Extra regions for the MultiRegion endpoint                   |
| `MULTI_REGION_ENDPOINT_NAME` | `global`   | Name of the MultiRegion endpoint                             |
| `REVISION_ID`             | git short SHA | Label for the function revision                              |
| `CANARY_WEIGHT`           | empty         | Percent (1-99) of API `home` traffic for the new revision    |
| `CANARY_API_STABLE_REVISION_ID` | empty   | Service revision ID that keeps the rest of the API traffic   |
| `CANARY_WEB_STABLE_REVISION_ID` | empty   | Same for the web function                                    |

Behavior changes from the earlier CLI-based script:

- Changing `ENDPOINT_RATE_LIMIT` or `ENDPOINT_MAX_ENVIRONMENTS` now updates
  existing endpoints on the next deploy. The old script ignored them for
  existing endpoints.
- Validation of these variables happens when the CDK app synthesizes.
- CloudFormation replaces the script's own wait loops. The `/api/health` check
  remains.
- Deployment targets the account of your credentials, so the old account-match
  guard is gone.

### Browser origins and endpoint controls

`WEB_ORIGIN` is a comma-separated list of exact HTTP or HTTPS origins, for
example `https://web.example.com`. Supply scheme, hostname, and port when
needed. Wildcards, credentials, paths, query strings, and fragments are not
accepted. Production browser access is denied until an origin is configured.
Requests without an `Origin` header remain usable by service clients.
Rejected origins receive no CORS allow headers; the HTTP response can still be
successful. This also applies to `/api/health`.

CORS is a browser policy, not authorization. A caller outside a browser can
still invoke anonymous player routes. Cognito independently protects
administration routes.

New endpoints use a rate limit of `100` requests/second and a maximum of `10`
execution environments per region. Override them explicitly when needed:

```bash
ENDPOINT_RATE_LIMIT=200 ENDPOINT_MAX_ENVIRONMENTS=5 scripts/deploy.sh
```

`ENDPOINT_RATE_LIMIT` accepts `0`, 100–1000 in steps of 100, or 2000–10000 in
steps of 1000. Zero blocks requests. `ENDPOINT_MAX_ENVIRONMENTS` accepts
integers from 2 to 10000. Increasing either value increases potential spend;
these controls do not guarantee a budget. Creation always includes both
controls, including the optional MultiRegion endpoints.
The API also caps SSE streams inside each execution environment at 50 per game
and 100 total, and closes streams after publishing a game's final snapshot.
These are per-environment safeguards rather than distributed global quotas.
For stricter production controls, put CloudFront and AWS WAF in front of the
endpoint or add a shared quota store.
The functions stack also creates the functions' exact CloudWatch log groups
with 14-day retention. Override it with a supported CloudWatch Logs value, for
example `LOG_RETENTION_DAYS=30 scripts/deploy.sh`. Structured API
request and unhandled-error logs include the Lambda Web Function request ID so a
client-visible failure can be correlated with its CloudWatch records.
### Optional MultiRegion endpoint

The MultiRegion endpoint lives in its own stack, so you can deploy it later
than the home functions. Bootstrap each replica region, set `REPLICA_REGIONS`
to supported additional regions, and deploy the home functions first:

```bash
REPLICA_REGIONS=eu-west-1 scripts/deploy.sh multi-region
```

The script reads the revision IDs that `home` serves from the functions stack
and passes them to the `-multi` stack as the `ApiRevisionId` and
`WebRevisionId` parameters. It also deploys the `-logs-<region>` stacks. The
parameters have no default, so a deploy without them fails. The command
publishes the revision already serving `home` to an additive `global`
endpoint and leaves the home endpoint unchanged. Data stays in the primary
region, so remote requests incur cross-region latency and transfer costs. Use
the same `REPLICA_REGIONS` on every run of `scripts/cdk.sh` and
`scripts/deploy.sh`.

`REPLICA_REGIONS` must not include `PRIMARY_REGION`; the app fails at synth
time if it does. The tables, Cognito pool, and bucket exist only in the primary
region. Functions serving from a replica region reach them through
`DDB_REGION` and `COGNITO_REGION`, which the functions stack sets to the
primary region. The IAM policies use wildcard-region ARNs so that access works
from any serving region. The `-multi` stack outputs `ApiGlobalUrl` and
`WebGlobalUrl`, the public URLs of the `global` endpoints.

### Canary on the home endpoint

The `home` endpoint normally sends 100% of its traffic to the newest revision.
The CDK `WebFunctionTraffic` class only offers `single(revisionId)`, so the
canary uses the L1 escape hatch: `FunctionsStack.applyCanary` overrides
`RevisionWeights` of the `AWS::Lambda::WebFunctionEndpoint` with two entries,
the revision this deploy creates (`CANARY_WEIGHT`%) and a previous revision
(the rest). The service accepts two weights on the default endpoint, verified
on a deployed stack.

The previous revision is a service revision ID such as `rev-abc12`, not the
`REVISION_ID` label. Read it from the `ApiRevisionId` or `WebRevisionId` output
of the functions stack **before** the canary deploy. A function with no stable
ID is not split. The split function's revision resource gets `DeletionPolicy:
Retain`, so CloudFormation does not delete a revision that still serves traffic
(`DELETE_SKIPPED` in the stack events). The canary applies to the API by
default; the web function is split only when `CANARY_WEB_STABLE_REVISION_ID` is
set.

```bash
STABLE=$(aws cloudformation describe-stacks --stack-name serverlessq-functions \
  --query "Stacks[0].Outputs[?OutputKey=='ApiRevisionId'].OutputValue" --output text)
CANARY_WEIGHT=10 CANARY_API_STABLE_REVISION_ID="$STABLE" REVISION_ID=v2 scripts/deploy.sh
```

`scripts/canary-test.sh` runs the whole experiment, using a change of the
`REVISION_ID` label as the new revision, so no code edit is needed:

```bash
scripts/canary-test.sh all        # baseline v1, canary v2 at CANARY_WEIGHT%, check
scripts/canary-test.sh baseline | canary | check | promote | status
```

It needs `TRIVIA_ENV_NAME`, or `CANARY_ALLOW_DEFAULT=1` to use the default
environment (`serverlessq`, `serverlessq-functions`), where it creates revisions
and changes traffic weights. `CANARY_WEIGHT` (default 10), `REQUESTS` (default
100), `V1_LABEL` and `V2_LABEL` are optional. Run `canary` once per baseline: a
second run takes the first canary revision as the stable one, and the service
rejects the deploy (`revisionWeights must contain unique revisionIds`). The script
refuses to start in that case; with `deploy.sh`, make sure the deploy creates a
new revision (new code or a new `REVISION_ID`) and that no canary is already active.

**Verify.** `check` calls `/api/health` `REQUESTS` times and counts the
`revision` field of the responses; with a 10% canary about 10 of 100 come from
the new label. In the console, open Lambda, Web Functions, the function,
Endpoints, `home`: *Revision routing* lists each revision with its weight. The
web function's endpoint keeps a single revision at 100% unless split too.

**Compare revisions.** The app emits CloudWatch EMF metrics in the `ServerlessQ`
namespace with `region, FunctionName, revision` as dimensions: `RequestLatencyMs`
(best for comparing), `AnswersSubmitted`, `PlayersJoined`, `RoundClosed`,
`AnswerLatencyMs`, `ActiveSSEConnections` and `LeaderboardStreamsOpened`. There
is no per-revision error metric: an HTTP failure emits none of them. Logs in
`/aws/lambda/web/<function>` carry a `revision` field, so Logs Insights can
group by it, for example `stats count() by revision`.

**Finish.**
- Promote: deploy again without `CANARY_*` (`scripts/canary-test.sh promote`).
  The new revision gets 100%.
- Roll back: there is no weight command. Deploy the previous code with its old
  label, for example `REVISION_ID=v1 scripts/deploy.sh`, which creates a new
  revision at 100%.
- The retained previous revision stays after the canary, outside the endpoint.
  It is harmless, and can be removed from the Lambda console (Web Functions,
  the function, Revisions). `scripts/teardown.sh` with retained revisions has not
  been verified.

Limitations: no automatic rollback or progressive steps, and the multi-region
`global` endpoint still serves one fixed revision.

## Security, cost, and sample limitations

Keep the endpoint controls finite and monitor AWS spending. Costs include
Lambda requests and execution, DynamoDB requests and storage, Cognito usage,
S3 deployment versions, CloudWatch logs and metrics, and data transfer. SSE
connections are long-lived requests, and polling continues while users are
connected. Additional serving regions add capacity and cross-region traffic.
Use AWS Budgets alerts and remove the sample after use.

Lambda Web Function endpoints use `ApplicationManaged` authentication. The
Lambda service therefore accepts the HTTP request without authenticating it:
anonymous player routes are intentionally public, while the application
validates Cognito access tokens and `admins` group membership for every
administrator route. Organizations that prohibit application-managed endpoint
authentication can enforce their policy with the
`lambda:Request/WebFunctionAuthType` condition key in an SCP or IAM policy.

Administrator tokens are held in `sessionStorage`, so browser script injection
would still be able to read them. The web host sends a Content Security Policy
that restricts scripts and workers to same-origin files, limits network
connections to the configured API and Cognito endpoint, blocks framing and
plugins, and sends additional browser security headers. Chakra/Emotion requires
inline styles, so `style-src` permits inline CSS; inline scripts and `eval`
remain disallowed. Treat third-party frontend changes as security-sensitive.

All six DynamoDB tables enable point-in-time recovery. It adds backup storage
costs and supports recovery into a new table; restoring and switching the
application to restored tables remain operator tasks. The tables retain
DynamoDB's default AWS-owned encryption rather than a customer-managed KMS
key. This keeps the educational sample's deployment and cleanup lifecycle
small, but does not provide customer-controlled key policy, revocation, or KMS
use auditing. Reassess that accepted tradeoff and design key retention and
recovery before storing sensitive or regulated production data. The private S3 artifact
bucket keeps versioning and public access blocks enabled and retains S3's
default encryption at rest. A lifecycle rule expires noncurrent ZIP versions
after 30 days and aborts incomplete multipart uploads after 7 days. Current
objects remain until cleanup. Keep any deployment versions you need for
longer-term rollback elsewhere; artifacts can be rebuilt from source.

The artifact bucket has no cross-region replication, upload-event consumer,
or S3 server access logging; deployment-artifact access is not recorded by S3
access logs. It uses S3-managed encryption rather than KMS-by-default and
stores no player records. Of these choices, only the missing access logging
raises a Checkov finding on the synthesized CloudFormation template
(`CKV_AWS_18`). Its skip is declared in `infra/cdk/lib/trivia-stack.ts` with
exact matching rationale in `scripts/scanners/checkov-exceptions.json`.
Versioning, encryption, and public access blocks pass without an exception.

The API accepts uncompressed JSON bodies up to 16 KiB. Larger bodies return
`413`, compressed request bodies return `415` without decompression, and
malformed JSON returns `400`. The root and deployment locks include patched
body-parser and qs releases, and the shipped API uses Zod 4.6.6 or newer.
The root development dependency graph may contain an older Zod release through
developer-only tooling; it is not part of the API deployment lock.
Size limits bound per-request parsing work but do not prevent anonymous callers
from spending the endpoint's allowed request rate or issuing many small
requests. Apply workload-specific abuse controls before production use.

This sample deliberately leaves production work to the deployer:

- Players are anonymous. Player identifiers stored by the browser are not
  authenticated identities. They are omitted from public leaderboard responses,
  but the sample does not provide full player authentication or comprehensive
  anti-cheat protection if an identifier is otherwise disclosed.
- Configure account controls, stronger administrator policies, MFA,
  audit requirements, and application-specific protection before any
  production use.
- Tables use on-demand capacity and point-in-time recovery. Disaster recovery
  procedures, a private data plane, and a production state backend require
  additional design.
- DynamoDB deletion protection is intentionally disabled so the confirmed
  sample teardown can remove the environment. Enable it for retained production
  data and require a reviewed process to disable it before an intentional
  deletion.
- DynamoDB TTL is enabled for an `expiresAt` attribute, but the application
  does not populate that field. Data is not automatically expired.
- Round scoring claims and per-player writes reduce duplicate settlement,
  but partial failures during scoring still require recovery design.
- Public game links and display names are visible to other players. Use
  sample data; do not collect sensitive information. Display names are
  compatibility-normalized and whitespace-normalized, and an illustrative
  blocklist rejects a few obvious test terms. Treat names as untrusted content
  and use a maintained moderation system for real audiences.
- Cleanup deletes game data and all code-bucket object versions. Export any
  data you want to retain before cleanup.

The repository has no measured production capacity or availability guarantee.

## Tests

```bash
npm run build
npm --workspace @serverlessq/web run build
npm run lint
npm test
npm run test:scripts
```

Unit and script tests use isolated fixtures and fake AWS commands. `npm test`
includes the CDK stack tests in `infra/cdk/test`, which synthesize the stacks
locally without AWS credentials. To synthesize everything by hand without
deploying, run `scripts/cdk.sh synth --all`. The
integration suite uses real DynamoDB and AWS credentials:

```bash
npm run test:integration
```

Run it only against isolated test tables. See
`packages/shared/src/repositories/repositories.integration.test.ts` for its
environment setup and table lifecycle.

### Publication checks

The GitHub workflow runs Node.js 24 build/lint/unit/script checks, the CDK
type check and stack tests, source scanners, and documentation links. It uses
read-only repository permissions and needs no AWS credentials. It never
deploys or runs the live integration suite.

`npm run check:cdk` type-checks `infra/cdk` and runs its stack tests, which
synthesize the template locally with a placeholder account.

Install scanner tools outside the repository using Node.js 24, Python 3.12,
`curl`, and `tar`:

```bash
node scripts/install-scanners.mjs \
  --destination /tmp/serverlessq-publication-tools --python python3.12
npm run check:cdk
npm run scan:local -- --tools /tmp/serverlessq-publication-tools
```

Choose an empty installation directory. The installer supports Linux x86-64
and macOS ARM64. Binary releases use
tracked SHA-256 checksums; each Python scanner has its own virtual environment
and a complete hash-locked dependency set. Tool versions are recorded in
`scripts/scanners/versions.json`. Downloads require network access.

Scanners operate on a snapshot of the Git index, including staged changes:
Gitleaks checks tracked source, Semgrep checks JavaScript/TypeScript with the
project's security rules, Bandit checks all tracked Python, and Checkov
evaluates the CloudFormation template synthesized from the tracked CDK app.
Synthesis uses the checkout's installed dependencies, so run `npm ci` first.
Missing tools/reports, findings,
parser errors, empty inputs, and undocumented Checkov skips fail the gate.
Reports are written to a temporary directory printed by the runner.
Semgrep's project rules cover common Node, Express, and browser hazards; they
do not establish comprehensive security coverage. Inline Semgrep suppressions
are disabled. Bandit's only suppressions are two exact, test-harness-only
dispositions recorded in `scripts/scanners/bandit-exceptions.json`; bare or
additional suppressions fail the gate. Link exclusions also fail the gate.

Checkov rule `CKV_AWS_119` requires customer-managed KMS keys. The six tables
use DynamoDB's AWS-owned default encryption, so their resource-local skips are
accepted policy deviations, not false positives. Each skip is declared as
template metadata in `infra/cdk/lib/trivia-stack.ts` and locked to its exact
resource (CDK logical ID) and rationale in
`scripts/scanners/checkov-exceptions.json`. Renaming one of these constructs
changes its logical ID, which the gate rejects until the policy is updated.
Use customer-managed keys, with deliberate key access, retention, restore, and
cleanup procedures, when production requirements need customer key control or
auditing.

The local link check validates files and fragments offline. CI also checks
external links and all retained publication history. Run the complete gate
only in a full checkout of the history that will actually be published:

```bash
node scripts/run-publication-scans.mjs all --online \
  --tools /tmp/serverlessq-publication-tools
```

An offline pass does not establish that external links work. A source-tree
scan does not establish that retained Git history is free of secrets.

## Contributing, security, and license

See [CONTRIBUTING.md](CONTRIBUTING.md) before opening an issue or pull request.
Report vulnerabilities using the private channels in [SECURITY.md](SECURITY.md),
not a public issue. Community participation is governed by
[CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md). The human maintainers are listed in
[MAINTAINERS.md](MAINTAINERS.md); a GitHub `CODEOWNERS` file requires the
destination repository's actual usernames or owning team.

This sample is licensed under the [MIT No Attribution license](LICENSE).

## Cleanup

Use the same environment and AWS credentials used during deployment:

```bash
export TRIVIA_ENV_NAME=dev
scripts/teardown.sh --dry-run
scripts/teardown.sh
```

Review the targets shown by the dry run. Cleanup deletes the CloudFormation
stacks in this order: `-multi`, each `-logs-<region>`, and `-functions` (the
functions, endpoints, and revisions). It then removes any leftover function log
groups, purges every object version from the code bucket, because
CloudFormation cannot delete a non-empty bucket, and deletes the supporting
stack with its tables, Cognito pool and users, roles, and bucket. Use
`scripts/teardown.sh` rather than `cdk destroy`, which does not empty the
bucket or clean up log groups. The interactive command requires
typing `destroy`. `--yes` is available for
intentional automation. Cleanup is destructive and cannot recover game data.
Check the account afterwards for any resources created outside these scripts.
