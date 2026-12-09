// Environment naming. TRIVIA_ENV_NAME selects an independent copy of the stack;
// the name owns both the CloudFormation stack and every resource name, so
// changing a name can never rename an existing environment's resources. The
// unnamed (default) environment keeps the original, unprefixed names.

export interface StackSettings {
  /** Region holding the tables, Cognito pool and bucket. Published as DDB_REGION and COGNITO_REGION. */
  readonly primaryRegion: string;
  /** Additional regions the FUNCTIONS may serve from (excludes primaryRegion). Nothing is replicated. */
  readonly replicaRegions: readonly string[];
  /** Named environment, or '' for the default one. */
  readonly environmentName: string;
  /** Table prefix; only honoured by the default environment. */
  readonly tablePrefix: string;
  readonly apiFunctionName: string;
  readonly webFunctionName: string;
  readonly enableTtl: boolean;
  readonly tags: Readonly<Record<string, string>>;
  /** Requests per second per endpoint; 0 disables the limit. Default 100. */
  readonly endpointRateLimit: number;
  /** Maximum concurrent execution environments per endpoint (2–10000). Default 10. */
  readonly endpointMaxEnvironments: number;
  /** Retention of the Web Function log groups, in days (a CloudWatch Logs value). Default 14. */
  readonly logRetentionDays: number;
  /** Exact browser origin the API accepts (WEB_ORIGIN); '' leaves browser access closed. */
  readonly webOrigin: string;
  /** Explicit API base URL for the web function; '' derives it from the API endpoint. */
  readonly apiBaseUrl: string;
  /** Value of EARLY_REVEAL for both functions; '' leaves it unset. */
  readonly earlyReveal: string;
  /** Revision label; a change publishes a new revision. */
  readonly revisionId: string;
  /** Directory holding the packaged API function code. */
  readonly apiCodeDir: string;
  /** Directory holding the packaged web function code. */
  readonly webCodeDir: string;
  /** Name of the multi-region endpoint. Default 'global'. */
  readonly multiRegionEndpointName: string;
  /** Canary on the home endpoints; absent means 100% of traffic goes to the new revision. */
  readonly canary?: CanarySettings;
}
/**
 * Splits home-endpoint traffic between the revision this deploy creates and a previous one.
 * The stable ids are service revision IDs (stack outputs ApiRevisionId / WebRevisionId of the
 * previous deploy), not the REVISION_ID label. A function with an empty id is not split.
 */
export interface CanarySettings {
  /** Percent of traffic to the new revision, 1 to 99. */
  readonly weight: number;
  readonly apiStableRevisionId: string;
  readonly webStableRevisionId: string;
}
export function validateCanary(canary: CanarySettings | undefined): void {
  if (canary === undefined) return;
  if (!Number.isInteger(canary.weight) || canary.weight < 1 || canary.weight > 99) {
    throw new Error(`CANARY_WEIGHT must be an integer from 1 to 99; got ${canary.weight}.`);
  }
  if (canary.apiStableRevisionId === '' && canary.webStableRevisionId === '') {
    throw new Error(
      'CANARY_WEIGHT needs CANARY_API_STABLE_REVISION_ID and/or CANARY_WEB_STABLE_REVISION_ID.',
    );
  }
}

export const DEFAULT_ENDPOINT_RATE_LIMIT = 100;
export const DEFAULT_ENDPOINT_MAX_ENVIRONMENTS = 10;
export const DEFAULT_LOG_RETENTION_DAYS = 14;
export const DEFAULT_MULTI_REGION_ENDPOINT_NAME = 'global';

const LOG_RETENTION_VALUES = [
  1, 3, 5, 7, 14, 30, 60, 90, 120, 150, 180, 365, 400, 545, 731, 1096, 1827, 2192, 2557, 2922, 3288,
  3653,
];

export function validateEndpointRateLimit(value: number): void {
  const ok =
    Number.isInteger(value) &&
    (value === 0 ||
      (value >= 100 && value <= 1000 && value % 100 === 0) ||
      (value >= 2000 && value <= 10000 && value % 1000 === 0));
  if (!ok) {
    throw new Error(
      `ENDPOINT_RATE_LIMIT must be 0, 100–1000 in steps of 100, or 2000–10000 in steps of 1000; got ${value}.`,
    );
  }
}

export function validateEndpointMaxEnvironments(value: number): void {
  if (!Number.isInteger(value) || value < 2 || value > 10000) {
    throw new Error(`ENDPOINT_MAX_ENVIRONMENTS must be an integer from 2 to 10000; got ${value}.`);
  }
}

export function validateLogRetentionDays(value: number): void {
  if (!LOG_RETENTION_VALUES.includes(value)) {
    throw new Error(
      `LOG_RETENTION_DAYS must be a CloudWatch Logs retention value (${LOG_RETENTION_VALUES.join(', ')}); got ${value}.`,
    );
  }
}

export const ENVIRONMENT_NAME_PATTERN = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;

export function validateEnvironmentName(name: string): void {
  if (name === '') return;
  if (name === 'default' || name.length > 20 || !ENVIRONMENT_NAME_PATTERN.test(name)) {
    throw new Error(
      'Environment names must be 1–20 lowercase letters, digits or hyphens, start with a letter, ' +
        "and have no leading, trailing or consecutive hyphens; 'default' is reserved.",
    );
  }
}

export function functionsStackNameFor(environmentName: string): string {
  return `${stackNameFor(environmentName)}-functions`;
}
export function multiStackNameFor(environmentName: string): string {
  return `${stackNameFor(environmentName)}-multi`;
}
export function logsStackNameFor(environmentName: string, region: string): string {
  return `${stackNameFor(environmentName)}-logs-${region}`;
}
export interface ResolvedNames {
  readonly environmentName: string;
  readonly stackName: string;
  readonly resourcePrefix: string;
  readonly apiFunctionName: string;
  readonly webFunctionName: string;
  readonly tablePrefix: string;
  readonly tableNames: Readonly<Record<TableKey, string>>;
  readonly codeBucketName: string;
  readonly tags: Readonly<Record<string, string>>;
}

export const TABLE_KEYS = [
  'question_sets',
  'questions',
  'games',
  'participants',
  'answers',
  'scores',
] as const;
export type TableKey = (typeof TABLE_KEYS)[number];

const TABLE_SUFFIX: Record<TableKey, string> = {
  question_sets: 'serverlessq-question-sets',
  questions: 'serverlessq-questions',
  games: 'serverlessq-games',
  participants: 'serverlessq-participants',
  answers: 'serverlessq-answers',
  scores: 'serverlessq-scores',
};

export function stackNameFor(environmentName: string): string {
  return environmentName === '' ? 'serverlessq' : `serverlessq-${environmentName}`;
}

export function resolveNames(
  settings: StackSettings,
  account: string,
  region: string,
): ResolvedNames {
  validateEnvironmentName(settings.environmentName);
  const env = settings.environmentName;
  const resourcePrefix = stackNameFor(env);
  const tablePrefix = env === '' ? settings.tablePrefix : `${env}-`;
  // Keep the full environment, account and region even for long names. Dropping
  // only the descriptive label avoids S3's 63-character limit without truncating
  // environment names that distinguish otherwise independent environments.
  const fullBucket = `${resourcePrefix}-web-code-${account}-${region}`;
  const codeBucketName =
    fullBucket.length <= 63 ? fullBucket : `${resourcePrefix}-${account}-${region}`;
  return {
    environmentName: env,
    stackName: resourcePrefix,
    resourcePrefix,
    apiFunctionName: env === '' ? settings.apiFunctionName : `${resourcePrefix}-api`,
    webFunctionName: env === '' ? settings.webFunctionName : `${resourcePrefix}-web`,
    tablePrefix,
    tableNames: Object.fromEntries(
      TABLE_KEYS.map((key) => [key, `${tablePrefix}${TABLE_SUFFIX[key]}`]),
    ) as Record<TableKey, string>,
    codeBucketName,
    tags: { ...settings.tags, ...(env === '' ? {} : { Environment: env }) },
  };
}
