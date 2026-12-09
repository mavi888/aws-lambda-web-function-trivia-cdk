import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { App } from 'aws-cdk-lib';
import { FunctionsStack } from '../lib/functions-stack.ts';
import { MultiRegionStack, ReplicaLogsStack } from '../lib/multi-region-stack.ts';
import {
  DEFAULT_ENDPOINT_MAX_ENVIRONMENTS,
  DEFAULT_ENDPOINT_RATE_LIMIT,
  DEFAULT_LOG_RETENTION_DAYS,
  DEFAULT_MULTI_REGION_ENDPOINT_NAME,
  functionsStackNameFor,
  logsStackNameFor,
  multiStackNameFor,
  stackNameFor,
  validateEnvironmentName,
  type StackSettings,
} from '../lib/naming.ts';
import { TriviaStack } from '../lib/trivia-stack.ts';

// Settings come from the environment so the same scripts drive every
// environment. scripts/cdk.sh maps TRIVIA_ENV_NAME to these.
//   TRIVIA_ENV_NAME   named environment; unset means the default environment
//   PRIMARY_REGION    region of the tables, Cognito pool and bucket (default us-east-1)
//   REPLICA_REGIONS   comma-separated extra regions the functions may serve from
//   TABLE_PREFIX      table prefix, default environment only
//   ENABLE_TTL        'false' disables DynamoDB TTL on expiresAt
//   ENDPOINT_RATE_LIMIT, ENDPOINT_MAX_ENVIRONMENTS, LOG_RETENTION_DAYS   endpoint and log settings
//   WEB_ORIGIN, API_BASE_URL, EARLY_REVEAL   function environment
//   REVISION_ID       revision label, default short git SHA
//   CANARY_WEIGHT     percent (1-99) of home traffic for the new revision; needs a stable id below
//   CANARY_API_STABLE_REVISION_ID, CANARY_WEB_STABLE_REVISION_ID   previous revision IDs (stack outputs)
//   MULTI_REGION_ENDPOINT_NAME   default 'global'
//   TRIVIA_CODE_PLACEHOLDER=1   synth without packaged code (never deploy)
const env = process.env;
const environmentName = env.TRIVIA_ENV_NAME ?? '';
validateEnvironmentName(environmentName);
const primaryRegion = env.PRIMARY_REGION || 'us-east-1';
const replicaRegions = (env.REPLICA_REGIONS ?? '')
  .split(',')
  .map((region) => region.trim())
  .filter((region) => region !== '');
if (replicaRegions.includes(primaryRegion)) {
  throw new Error('REPLICA_REGIONS must not include PRIMARY_REGION');
}
const account = env.CDK_DEFAULT_ACCOUNT;
if (!account) {
  throw new Error('No AWS account resolved: configure credentials, or set CDK_DEFAULT_ACCOUNT.');
}
const number = (value: string | undefined, fallback: number): number =>
  value === undefined || value === '' ? fallback : Number(value);
const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
function codeDir(name: 'api' | 'web'): string {
  const dir = join(root, 'build', name);
  if (existsSync(dir)) return dir;
  if (env.TRIVIA_CODE_PLACEHOLDER === '1') return join(root, 'placeholder-code');
  throw new Error(`Packaged ${name} code not found at ${dir}; run scripts/package-functions.sh.`);
}
function revisionId(): string {
  if (env.REVISION_ID) return env.REVISION_ID;
  try {
    const sha = execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return sha || 'local';
  } catch {
    return 'local';
  }
}
const settings: StackSettings = {
  primaryRegion,
  replicaRegions,
  environmentName,
  tablePrefix: env.TABLE_PREFIX ?? '',
  apiFunctionName: 'serverlessq-api',
  webFunctionName: 'serverlessq-web',
  enableTtl: env.ENABLE_TTL !== 'false',
  tags: { Project: 'aws-lambda-web-function-trivia-cdk' },
  endpointRateLimit: number(env.ENDPOINT_RATE_LIMIT, DEFAULT_ENDPOINT_RATE_LIMIT),
  endpointMaxEnvironments: number(env.ENDPOINT_MAX_ENVIRONMENTS, DEFAULT_ENDPOINT_MAX_ENVIRONMENTS),
  logRetentionDays: number(env.LOG_RETENTION_DAYS, DEFAULT_LOG_RETENTION_DAYS),
  webOrigin: env.WEB_ORIGIN ?? '',
  apiBaseUrl: env.API_BASE_URL ?? '',
  earlyReveal: env.EARLY_REVEAL ?? '',
  revisionId: revisionId(),
  apiCodeDir: codeDir('api'),
  webCodeDir: codeDir('web'),
  multiRegionEndpointName: env.MULTI_REGION_ENDPOINT_NAME || DEFAULT_MULTI_REGION_ENDPOINT_NAME,
  canary:
    env.CANARY_WEIGHT === undefined || env.CANARY_WEIGHT === ''
      ? undefined
      : {
          weight: Number(env.CANARY_WEIGHT),
          apiStableRevisionId: env.CANARY_API_STABLE_REVISION_ID ?? '',
          webStableRevisionId: env.CANARY_WEB_STABLE_REVISION_ID ?? '',
        },
};
const app = new App();
const stackEnv = { account, region: primaryRegion };
new TriviaStack(app, stackNameFor(environmentName), { env: stackEnv, settings });
const functions = new FunctionsStack(app, functionsStackNameFor(environmentName), {
  env: stackEnv,
  settings,
});
if (replicaRegions.length > 0) {
  const multi = new MultiRegionStack(app, multiStackNameFor(environmentName), {
    env: stackEnv,
    settings,
  });
  multi.addStackDependency(functions);
  for (const region of replicaRegions) {
    const logs = new ReplicaLogsStack(app, logsStackNameFor(environmentName, region), {
      env: { account, region },
      settings,
    });
    multi.addStackDependency(logs);
  }
}
