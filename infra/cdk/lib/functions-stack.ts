import { CfnOutput, Duration, Fn, RemovalPolicy, Stack, Tags, type StackProps } from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as s3 from 'aws-cdk-lib/aws-s3';
import type { Construct } from 'constructs';
import {
  resolveNames,
  validateCanary,
  validateEndpointMaxEnvironments,
  validateEndpointRateLimit,
  validateLogRetentionDays,
  type CanarySettings,
  type ResolvedNames,
  type StackSettings,
} from './naming.ts';
import { cognitoExportName } from './trivia-stack.ts';
export interface FunctionsStackProps extends StackProps {
  readonly settings: StackSettings;
}
// Log group of a Web Function in the region the function runs in.
export function webLogGroupName(functionName: string, local = false): string {
  return `/aws/lambda/web/${functionName}${local ? '.local' : ''}`;
}
// Web Functions with their home-region endpoint. Roles, Cognito and the code bucket belong to the
// supporting stack and are addressed by name or export, never by cross-stack token. Deployed separately from the
// supporting stack and from the multi-region endpoints.
export class FunctionsStack extends Stack {
  public readonly names: ResolvedNames;
  public readonly api: lambda.WebFunction;
  public readonly web: lambda.WebFunction;
  private readonly canarySettings: CanarySettings | undefined;
  constructor(scope: Construct, id: string, props: FunctionsStackProps) {
    const { settings, ...stackProps } = props;
    super(scope, id, stackProps);
    validateEndpointRateLimit(settings.endpointRateLimit);
    validateEndpointMaxEnvironments(settings.endpointMaxEnvironments);
    validateLogRetentionDays(settings.logRetentionDays);
    validateCanary(settings.canary);
    this.canarySettings = settings.canary;
    this.names = resolveNames(settings, this.account, this.region);
    const names = this.names;
    for (const [key, value] of Object.entries(names.tags)) Tags.of(this).add(key, value);
    const retention = settings.logRetentionDays as logs.RetentionDays;
    const bucket = s3.Bucket.fromBucketName(this, 'CodeBucket', names.codeBucketName);
    const environment = (): Record<string, string> => ({
      ...(names.tablePrefix === '' ? {} : { SERVERLESSQ_TABLE_PREFIX: names.tablePrefix }),
      DDB_REGION: this.region,
      COGNITO_REGION: this.region,
      COGNITO_USER_POOL_ID: Fn.importValue(cognitoExportName(names, 'UserPoolId')),
      COGNITO_APP_CLIENT_ID: Fn.importValue(cognitoExportName(names, 'AppClientId')),
      REVISION_ID: settings.revisionId,
      TRIVIA_FUNCTION_NAME: names.apiFunctionName,
      NODE_ENV: 'production',
      ...(names.environmentName === '' ? {} : { TRIVIA_ENV_NAME: names.environmentName }),
      ...(settings.earlyReveal === '' ? {} : { EARLY_REVEAL: settings.earlyReveal }),
    });
    const canary = settings.canary;
    const create = (
      key: 'Api' | 'Web',
      functionName: string,
      roleName: string,
      codeDir: string,
      extraEnvironment: Record<string, string>,
    ) => {
      // Both log groups are created here so retention applies and teardown removes them.
      new logs.LogGroup(this, `${key}LocalLogGroup`, {
        logGroupName: webLogGroupName(functionName, true),
        retention,
        removalPolicy: RemovalPolicy.DESTROY,
      });
      const webFunction = new lambda.WebFunction(this, key, {
        webFunctionName: functionName,
        runtime: lambda.WebFunctionRuntime.NODEJS_24_X,
        role: iam.Role.fromRoleArn(
          this,
          `${key}Role`,
          `arn:${this.partition}:iam::${this.account}:role/${roleName}`,
          { mutable: false },
        ),
        code: lambda.WebFunctionCode.fromAssetToProvidedBucket(bucket, codeDir, {
          keyPrefix: functionName,
        }),
        timeout: Duration.seconds(300),
        maxConcurrencyPerEnvironment: 128,
        revisionDescription: `Revision ${settings.revisionId}`,
        tags: { ...names.tags },
        environment: { ...environment(), ...extraEnvironment },
        logGroup: new logs.LogGroup(this, `${key}LogGroup`, {
          logGroupName: webLogGroupName(functionName),
          retention,
          removalPolicy: RemovalPolicy.DESTROY,
        }),
        defaultEndpointAuth: lambda.WebFunctionAuthType.APPLICATION_MANAGED,
        defaultEndpoint: {
          endpointName: 'home',
          endpointDescription: `ServerlessQ ${key.toLowerCase()} home-region endpoint`,
          rateLimit: settings.endpointRateLimit,
          maxEnvironments: settings.endpointMaxEnvironments,
        },
      });
      this.applyCanary(
        webFunction,
        key === 'Api' ? canary?.apiStableRevisionId : canary?.webStableRevisionId,
      );
      return webFunction;
    };
    this.api = create(
      'Api',
      names.apiFunctionName,
      `${names.apiFunctionName}-web-role`,
      settings.apiCodeDir,
      settings.webOrigin === '' ? {} : { WEB_ORIGIN: settings.webOrigin },
    );
    this.web = create(
      'Web',
      names.webFunctionName,
      `${names.webFunctionName}-web-role`,
      settings.webCodeDir,
      {
        API_BASE_URL:
          settings.apiBaseUrl === ''
            ? `https://${this.api.endpoint.domainName}`
            : settings.apiBaseUrl,
      },
    );
    // CloudFormation rejects empty output values, so ApiWebOrigin is conditional.
    // The construct ID is prefixed to avoid clashing with resources.
    const out = (id: string, value: string, description?: string) => {
      new CfnOutput(this, `Output${id}`, { value, description }).overrideLogicalId(id);
    };
    out('ApiEndpointUrl', `https://${this.api.endpoint.domainName}`);
    out('WebEndpointUrl', `https://${this.web.endpoint.domainName}`);
    out('ApiRevisionId', this.api.revisionId);
    out('WebRevisionId', this.web.revisionId);
    if (settings.webOrigin !== '') out('ApiWebOrigin', settings.webOrigin);
  }
  // Canary through the L1 escape hatch: the high-level endpoint only offers a single revision at
  // 100%. The home endpoint is rewritten to weight the new revision and a previous one. The
  // previous revision is retained so CloudFormation does not delete it while it serves traffic.
  private applyCanary(webFunction: lambda.WebFunction, stableRevisionId: string | undefined): void {
    const canary = this.canarySettings;
    if (canary === undefined || stableRevisionId === undefined || stableRevisionId === '') return;
    webFunction.resourceRevision.applyRemovalPolicy(RemovalPolicy.RETAIN);
    webFunction.endpoint.resource.addPropertyOverride('RevisionWeights', [
      { RevisionId: webFunction.revisionId, Weight: canary.weight },
      { RevisionId: stableRevisionId, Weight: 100 - canary.weight },
    ]);
  }
}
