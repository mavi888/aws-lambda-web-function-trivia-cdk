import {
  Aws,
  CfnOutput,
  CfnResource,
  Duration,
  RemovalPolicy,
  Stack,
  Tags,
  type StackProps,
} from 'aws-cdk-lib';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as s3 from 'aws-cdk-lib/aws-s3';
import type { Construct } from 'constructs';
import { resolveNames, type ResolvedNames, type StackSettings, type TableKey } from './naming.ts';

// Accepted Checkov deviations, written into the template as resource metadata.
// Each one must match scripts/scanners/checkov-exceptions.json exactly; the
// publication gate rejects undocumented, changed, or unused skips.
const CHECKOV_SKIPS = {
  tableEncryption: {
    id: 'CKV_AWS_119',
    comment:
      'Educational trivia sample retains DynamoDB AWS-owned encryption; customer-managed key control and auditing are outside its scope.',
  },
  bucketAccessLogging: {
    id: 'CKV_AWS_18',
    comment: 'Private rebuildable deployment ZIPs; S3 server access logging is not provisioned.',
  },
} as const;

function skipCheckov(construct: Construct, ...skips: { id: string; comment: string }[]): void {
  const resource = construct.node.defaultChild as CfnResource;
  resource.addMetadata('checkov', { skip: skips.map(({ id, comment }) => ({ id, comment })) });
}

export function cognitoExportName(
  names: ResolvedNames,
  what: 'UserPoolId' | 'AppClientId',
): string {
  return `${names.stackName}:Cognito${what}`;
}
export interface TriviaStackProps extends StackProps {
  readonly settings: StackSettings;
}

// Every resource lives in exactly one region (the stack's). Nothing is
// replicated. Functions serving from other regions reach back to these
// resources via DDB_REGION and COGNITO_REGION.
export class TriviaStack extends Stack {
  public readonly names: ResolvedNames;
  public readonly apiRole: iam.Role;
  public readonly webRole: iam.Role;
  public readonly userPool: cognito.UserPool;
  public readonly userPoolClient: cognito.UserPoolClient;
  public readonly codeBucket: s3.Bucket;

  constructor(scope: Construct, id: string, props: TriviaStackProps) {
    const { settings, ...stackProps } = props;
    super(scope, id, stackProps);
    this.names = resolveNames(settings, this.account, this.region);
    const names = this.names;
    for (const [key, value] of Object.entries(names.tags)) Tags.of(this).add(key, value);

    const tables = this.createTables(names, settings.enableTtl);
    const pool = this.createCognito(names);
    const bucket = this.createCodeBucket(names);
    const apiRole = (this.apiRole = this.createRole(names.apiFunctionName, [
      this.dataAccessStatement(names),
      ...this.logStatements(names.apiFunctionName),
    ]));
    const webRole = (this.webRole = this.createRole(
      names.webFunctionName,
      this.logStatements(names.webFunctionName),
    ));
    this.userPool = pool.userPool;
    this.userPoolClient = pool.client;
    this.codeBucket = bucket;

    // Consumed by scripts/infra-outputs.sh, which reshapes them into
    // {"snake_case_name": {"value": ...}} JSON for the deploy scripts. CloudFormation rejects
    // empty output values, so the default environment omits the two that are
    // empty for it (environment_name, table_prefix); the scripts treat a missing
    // value as empty.
    const out = (id: string, value: string, description?: string, exportName?: string) => {
      // The construct ID is prefixed to avoid clashing with resources such as
      // CodeBucket; the logical ID (the output key) stays the plain name.
      const output = new CfnOutput(this, `Output${id}`, { value, description, exportName });
      output.overrideLogicalId(id);
    };
    if (names.environmentName !== '') out('EnvironmentName', names.environmentName);
    out('ApiFunctionName', names.apiFunctionName);
    out('WebFunctionName', names.webFunctionName);
    if (names.tablePrefix !== '') out('TablePrefix', names.tablePrefix);
    out('PrimaryRegion', this.region);
    out('DdbRegion', this.region, 'Region holding the DynamoDB tables. Deployed as DDB_REGION.');
    out('CognitoRegion', this.region, 'Primary region holding the administrator User Pool.');
    out(
      'Regions',
      JSON.stringify([this.region, ...settings.replicaRegions]),
      'All regions the functions may serve from (primary + additional).',
    );
    out('ApiExecutionRoleArn', apiRole.roleArn);
    out('WebExecutionRoleArn', webRole.roleArn);
    out('CodeBucket', bucket.bucketName);
    // Exported by explicit name: the functions stack imports these with Fn::ImportValue.
    // Implicit cross-stack references are not resolved inside the custom resource that
    // copies the function code, so the functions stack cannot rely on them.
    out(
      'CognitoUserPoolId',
      pool.userPool.userPoolId,
      undefined,
      cognitoExportName(names, 'UserPoolId'),
    );
    out(
      'CognitoAppClientId',
      pool.client.userPoolClientId,
      undefined,
      cognitoExportName(names, 'AppClientId'),
    );
    out('TableNames', JSON.stringify(names.tableNames));
    void tables;
  }

  private createTables(names: ResolvedNames, enableTtl: boolean): Record<TableKey, dynamodb.Table> {
    const S = dynamodb.AttributeType.STRING;
    const N = dynamodb.AttributeType.NUMBER;
    // All PAY_PER_REQUEST: no capacity planning, instant scale for spiky live
    // audience traffic, $0 idle. No streams, no replicas.
    const make = (
      key: TableKey,
      id: string,
      partitionKey: dynamodb.Attribute,
      sortKey?: dynamodb.Attribute,
    ) => {
      const table = new dynamodb.Table(this, id, {
        tableName: names.tableNames[key],
        billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
        partitionKey,
        sortKey,
        pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
        timeToLiveAttribute: enableTtl ? 'expiresAt' : undefined,
        removalPolicy: RemovalPolicy.DESTROY,
      });
      skipCheckov(table, CHECKOV_SKIPS.tableEncryption);
      return table;
    };

    // QUESTION_SETS: PK questionSetId. A handful of admin-owned rows read whole,
    // so there is no index: listing is a scan and lookups are by id.
    const questionSets = make('question_sets', 'QuestionSets', {
      name: 'questionSetId',
      type: S,
    });

    // QUESTIONS: PK questionId; GSIs question-set-index, category-index. The
    // first is the read path for both the admin pool view and a game's random
    // draw: every question belongs to exactly one set.
    const questions = make('questions', 'Questions', { name: 'questionId', type: S });
    questions.addGlobalSecondaryIndex({
      indexName: 'question-set-index',
      partitionKey: { name: 'questionSetId', type: S },
      projectionType: dynamodb.ProjectionType.ALL,
    });
    questions.addGlobalSecondaryIndex({
      indexName: 'category-index',
      partitionKey: { name: 'category', type: S },
      projectionType: dynamodb.ProjectionType.ALL,
    });

    // GAMES: PK gameId; sparse GSI active-index. Only listed games carry
    // active='Y' (several at once: games run in parallel, activation is additive).
    const games = make('games', 'Games', { name: 'gameId', type: S });
    games.addGlobalSecondaryIndex({
      indexName: 'active-index',
      partitionKey: { name: 'active', type: S },
      projectionType: dynamodb.ProjectionType.ALL,
    });

    // PARTICIPANTS: composite key (gameId, playerId).
    const participants = make(
      'participants',
      'Participants',
      { name: 'gameId', type: S },
      { name: 'playerId', type: S },
    );

    // ANSWERS: composite key (gameId, sk = Q#<idx>#P#<playerId>).
    const answers = make(
      'answers',
      'Answers',
      { name: 'gameId', type: S },
      { name: 'sk', type: S },
    );

    // SCORES: composite key (gameId, playerId); GSI leaderboard-index (gameId,
    // cumulativePoints) for top-N via ScanIndexForward=false.
    // `lastCorrectAt` is load-bearing, not decorative: getLeaderboard reads its
    // rows from this index rather than the table, so an attribute missing from
    // the projection arrives as `undefined` and the points tie-break silently
    // loses its speed component, ranking tied players alphabetically. See
    // compareScoreRows.
    const scores = make(
      'scores',
      'Scores',
      { name: 'gameId', type: S },
      { name: 'playerId', type: S },
    );
    scores.addGlobalSecondaryIndex({
      indexName: 'leaderboard-index',
      partitionKey: { name: 'gameId', type: S },
      sortKey: { name: 'cumulativePoints', type: N },
      projectionType: dynamodb.ProjectionType.INCLUDE,
      nonKeyAttributes: ['name', 'currentStreak', 'lastCorrectAt'],
    });

    return {
      question_sets: questionSets,
      questions,
      games,
      participants,
      answers,
      scores,
    };
  }

  // Administrator identities are created by an operator, never by the stack.
  private createCognito(names: ResolvedNames) {
    const userPool = new cognito.UserPool(this, 'AdminUserPool', {
      userPoolName: `${names.resourcePrefix}-admins`,
      signInAliases: { email: true },
      autoVerify: { email: true },
      selfSignUpEnabled: false,
      signInCaseSensitive: true,
      accountRecovery: cognito.AccountRecovery.EMAIL_ONLY,
      passwordPolicy: {
        minLength: 12,
        requireLowercase: true,
        requireUppercase: true,
        requireDigits: true,
        requireSymbols: true,
        tempPasswordValidity: Duration.days(7),
      },
      removalPolicy: RemovalPolicy.DESTROY,
    });
    const client = userPool.addClient('AdminSpaClient', {
      userPoolClientName: `${names.resourcePrefix}-admin-spa`,
      generateSecret: false,
      authFlows: { userSrp: true },
      preventUserExistenceErrors: true,
      enableTokenRevocation: true,
      accessTokenValidity: Duration.minutes(15),
      idTokenValidity: Duration.minutes(15),
      refreshTokenValidity: Duration.hours(8),
    });
    new cognito.CfnUserPoolGroup(this, 'AdminsGroup', {
      groupName: 'admins',
      userPoolId: userPool.userPoolId,
      description: 'Administrators allowed to operate the trivia console',
    });
    return { userPool, client };
  }

  // Versioned bucket holding the function ZIPs. Shared across both functions
  // with key-prefix isolation (<function>/function.zip). Lambda reads the code
  // by object version at revision-create time.
  private createCodeBucket(names: ResolvedNames): s3.Bucket {
    const bucket = new s3.Bucket(this, 'CodeBucket', {
      bucketName: names.codeBucketName,
      versioned: true,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      lifecycleRules: [
        {
          id: 'rebuildable-deployment-artifacts',
          enabled: true,
          noncurrentVersionExpiration: Duration.days(30),
          abortIncompleteMultipartUploadAfter: Duration.days(7),
        },
      ],
      // Deliberate: this bucket holds nothing but rebuildable function ZIPs, so
      // it is deleted with the stack. CloudFormation cannot delete a non-empty
      // bucket, so scripts/teardown.sh (where a human confirms) purges every
      // object version first. This avoids autoDeleteObjects, which would add a
      // helper Lambda function and role to the stack.
      removalPolicy: RemovalPolicy.DESTROY,
    });
    skipCheckov(bucket, CHECKOV_SKIPS.bucketAccessLogging);
    bucket.addToResourcePolicy(
      new iam.PolicyStatement({
        sid: 'DenyInsecureTransport',
        effect: iam.Effect.DENY,
        actions: ['s3:*'],
        resources: [bucket.bucketArn, bucket.arnForObjects('*')],
        principals: [new iam.AnyPrincipal()],
        conditions: { Bool: { 'aws:SecureTransport': 'false' } },
      }),
    );
    // Lets the Lambda service pull code objects, scoped to this account. The
    // bucket is never public.
    bucket.addToResourcePolicy(
      new iam.PolicyStatement({
        sid: 'LambdaReadCode',
        actions: ['s3:GetObject', 's3:GetObjectVersion'],
        resources: [bucket.arnForObjects('*')],
        principals: [new iam.ServicePrincipal('lambda.amazonaws.com')],
        conditions: { StringEquals: { 'aws:SourceAccount': this.account } },
      }),
    );
    return bucket;
  }

  // Execution role named `<function>-web-role` with one inline policy named
  // `<function>-policy`.
  private createRole(functionName: string, statements: iam.PolicyStatement[]): iam.Role {
    return new iam.Role(this, `${functionName}-role`, {
      roleName: `${functionName}-web-role`,
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
      inlinePolicies: { [`${functionName}-policy`]: new iam.PolicyDocument({ statements }) },
    });
  }

  // Wildcard-region ARNs. The tables are regional (one region, named by
  // DDB_REGION), so the wildcard is what lets a function serving from another
  // region still reach them, and it keeps the policy stable if the table region
  // ever moves.
  private dataAccessStatement(names: ResolvedNames): iam.PolicyStatement {
    const tableArns = Object.values(names.tableNames).flatMap((name) => {
      const arn = `arn:${Aws.PARTITION}:dynamodb:*:${this.account}:table/${name}`;
      return [arn, `${arn}/index/*`];
    });
    return new iam.PolicyStatement({
      sid: 'DynamoDataAccess',
      actions: [
        'dynamodb:GetItem',
        'dynamodb:BatchGetItem',
        'dynamodb:Query',
        'dynamodb:Scan',
        'dynamodb:PutItem',
        'dynamodb:UpdateItem',
        'dynamodb:DeleteItem',
        'dynamodb:BatchWriteItem',
        'dynamodb:ConditionCheckItem',
      ],
      resources: tableArns,
    });
  }

  private logStatements(functionName: string): iam.PolicyStatement[] {
    const group = `arn:${Aws.PARTITION}:logs:*:${this.account}:log-group:/aws/lambda/web/${functionName}`;
    return [
      new iam.PolicyStatement({
        sid: 'CreateLogGroups',
        actions: ['logs:CreateLogGroup'],
        resources: [group, `${group}.local`],
      }),
      new iam.PolicyStatement({
        sid: 'WriteFunctionLogs',
        actions: ['logs:CreateLogStream', 'logs:PutLogEvents'],
        resources: [`${group}:*`, `${group}.local:*`],
      }),
    ];
  }
}
