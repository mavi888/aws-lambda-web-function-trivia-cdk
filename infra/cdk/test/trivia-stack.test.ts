// Synthesizes the stack locally; no AWS credentials or API calls.
import { App } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { describe, expect, it } from 'vitest';
import { stackNameFor, validateEnvironmentName, type StackSettings } from '../lib/naming.ts';
import { TriviaStack } from '../lib/trivia-stack.ts';

const ACCOUNT = '123456789012';

function synth(overrides: Partial<StackSettings> = {}): Template {
  const settings: StackSettings = {
    primaryRegion: 'us-east-1',
    replicaRegions: [],
    environmentName: '',
    tablePrefix: '',
    apiFunctionName: 'serverlessq-api',
    webFunctionName: 'serverlessq-web',
    enableTtl: true,
    tags: { Project: 'aws-lambda-web-function-trivia-cdk' },
    endpointRateLimit: 100,
    endpointMaxEnvironments: 10,
    logRetentionDays: 14,
    webOrigin: '',
    apiBaseUrl: '',
    earlyReveal: '',
    revisionId: 'test',
    apiCodeDir: '',
    webCodeDir: '',
    multiRegionEndpointName: 'global',
    ...overrides,
  };
  const app = new App();
  const stack = new TriviaStack(app, stackNameFor(settings.environmentName), {
    env: { account: ACCOUNT, region: settings.primaryRegion },
    settings,
  });
  return Template.fromStack(stack);
}

function outputs(template: Template): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(template.toJSON().Outputs as Record<string, { Value: unknown }>).map(
      ([key, output]) => [key, output.Value],
    ),
  );
}

function tableNames(template: Template): string[] {
  return Object.values(template.findResources('AWS::DynamoDB::Table')).map(
    (table) => table.Properties.TableName as string,
  );
}

function rolePolicy(template: Template, roleName: string) {
  const role = Object.values(template.findResources('AWS::IAM::Role')).find(
    (candidate) => candidate.Properties.RoleName === roleName,
  );
  expect(role, roleName).toBeDefined();
  return role!.Properties.Policies as {
    PolicyName: string;
    PolicyDocument: { Statement: { Sid: string; Resource: unknown }[] };
  }[];
}

const TABLE_SUFFIXES = ['question-sets', 'questions', 'games', 'participants', 'answers', 'scores'];

describe('named environment', () => {
  // Default-environment naming overrides must be ignored by a named environment.
  const template = synth({
    environmentName: 'demo1',
    replicaRegions: ['eu-west-1', 'ap-southeast-1'],
    tablePrefix: 'legacy-',
    apiFunctionName: 'custom-api',
    webFunctionName: 'custom-web',
  });

  it('names every resource after the environment', () => {
    const values = outputs(template);
    expect(values.EnvironmentName).toBe('demo1');
    expect(values.ApiFunctionName).toBe('serverlessq-demo1-api');
    expect(values.WebFunctionName).toBe('serverlessq-demo1-web');
    expect(values.TablePrefix).toBe('demo1-');
    expect(JSON.parse(values.TableNames as string)).toEqual({
      question_sets: 'demo1-serverlessq-question-sets',
      questions: 'demo1-serverlessq-questions',
      games: 'demo1-serverlessq-games',
      participants: 'demo1-serverlessq-participants',
      answers: 'demo1-serverlessq-answers',
      scores: 'demo1-serverlessq-scores',
    });
    expect(tableNames(template).sort()).toEqual(
      TABLE_SUFFIXES.map((suffix) => `demo1-serverlessq-${suffix}`).sort(),
    );
    template.hasResourceProperties('AWS::S3::Bucket', {
      BucketName: 'serverlessq-demo1-web-code-123456789012-us-east-1',
    });
    template.hasResourceProperties('AWS::Cognito::UserPool', {
      UserPoolName: 'serverlessq-demo1-admins',
    });
    template.hasResourceProperties('AWS::IAM::Role', {
      RoleName: 'serverlessq-demo1-api-web-role',
    });
    template.hasResourceProperties('AWS::IAM::Role', {
      RoleName: 'serverlessq-demo1-web-web-role',
    });
    template.hasResourceProperties('AWS::DynamoDB::Table', {
      Tags: Match.arrayWith([{ Key: 'Environment', Value: 'demo1' }]),
    });
  });

  it('lists the primary region first among serving regions', () => {
    expect(JSON.parse(outputs(template).Regions as string)).toEqual([
      'us-east-1',
      'eu-west-1',
      'ap-southeast-1',
    ]);
  });
});

describe('deployment outputs track the primary region', () => {
  const template = synth({ environmentName: 'demo1', primaryRegion: 'eu-central-1' });
  it('publishes the primary region as DDB_REGION and COGNITO_REGION', () => {
    const values = outputs(template);
    expect(values.PrimaryRegion).toBe('eu-central-1');
    expect(values.DdbRegion).toBe('eu-central-1');
    expect(values.CognitoRegion).toBe('eu-central-1');
    expect(JSON.parse(values.Regions as string)).toEqual(['eu-central-1']);
    template.hasResourceProperties('AWS::S3::Bucket', {
      BucketName: 'serverlessq-demo1-web-code-123456789012-eu-central-1',
    });
  });
});

describe('default environment', () => {
  const template = synth({ tablePrefix: 'dev-' });
  it('keeps the original names', () => {
    const values = outputs(template);
    expect(values.EnvironmentName).toBeUndefined();
    expect(values.ApiFunctionName).toBe('serverlessq-api');
    expect(values.WebFunctionName).toBe('serverlessq-web');
    expect(tableNames(template).sort()).toEqual(
      TABLE_SUFFIXES.map((suffix) => `dev-serverlessq-${suffix}`).sort(),
    );
    template.hasResourceProperties('AWS::S3::Bucket', {
      BucketName: 'serverlessq-web-code-123456789012-us-east-1',
    });
    template.hasResourceProperties('AWS::Cognito::UserPool', {
      UserPoolName: 'serverlessq-admins',
    });
    template.hasResourceProperties('AWS::IAM::Role', { RoleName: 'serverlessq-api-web-role' });
  });
  it('omits the empty table prefix output', () => {
    expect(outputs(synth()).TablePrefix).toBeUndefined();
  });
});

describe('long environment names', () => {
  it('drop the bucket label to stay within 63 characters', () => {
    const template = synth({
      environmentName: 'abcdefghijklmnopqrst',
      primaryRegion: 'ap-southeast-7',
    });
    const bucket = 'serverlessq-abcdefghijklmnopqrst-123456789012-ap-southeast-7';
    expect(bucket.length).toBeLessThanOrEqual(63);
    template.hasResourceProperties('AWS::S3::Bucket', { BucketName: bucket });
    // Deployment scripts receive the compact name through the bucket's own output.
    const [bucketId] = Object.keys(template.findResources('AWS::S3::Bucket'));
    expect(outputs(template).CodeBucket).toEqual({ Ref: bucketId });
  });
});

describe('environment name validation', () => {
  it.each(['../bad', 'Demo1', 'default', 'demo--1', 'demo1-', '1demo', 'a'.repeat(21)])(
    'rejects %s',
    (name) => {
      expect(() => validateEnvironmentName(name)).toThrow();
      expect(() => synth({ environmentName: name })).toThrow();
    },
  );
  it.each(['', 'demo1', 'a', 'abcdefghijklmnopqrst', 'my-env-2'])('accepts %s', (name) => {
    expect(() => validateEnvironmentName(name)).not.toThrow();
  });
});

describe('administrator authentication', () => {
  const template = synth();
  it('allows only operator-created users and an admins group', () => {
    template.hasResourceProperties('AWS::Cognito::UserPool', {
      AdminCreateUserConfig: { AllowAdminCreateUserOnly: true },
      UsernameAttributes: ['email'],
      AutoVerifiedAttributes: ['email'],
      Policies: {
        PasswordPolicy: {
          MinimumLength: 12,
          RequireLowercase: true,
          RequireUppercase: true,
          RequireNumbers: true,
          RequireSymbols: true,
          TemporaryPasswordValidityDays: 7,
        },
      },
      AccountRecoverySetting: {
        RecoveryMechanisms: [{ Name: 'verified_email', Priority: 1 }],
      },
    });
    template.hasResourceProperties('AWS::Cognito::UserPoolGroup', { GroupName: 'admins' });
  });
  it('configures the public SPA client', () => {
    template.hasResourceProperties('AWS::Cognito::UserPoolClient', {
      ClientName: 'serverlessq-admin-spa',
      GenerateSecret: false,
      ExplicitAuthFlows: Match.arrayEquals(['ALLOW_USER_SRP_AUTH', 'ALLOW_REFRESH_TOKEN_AUTH']),
      PreventUserExistenceErrors: 'ENABLED',
      EnableTokenRevocation: true,
      AccessTokenValidity: 15,
      IdTokenValidity: 15,
      RefreshTokenValidity: 480,
      TokenValidityUnits: { AccessToken: 'minutes', IdToken: 'minutes', RefreshToken: 'minutes' },
    });
  });
});

describe('data and artifact protection', () => {
  const template = synth();
  it('enables PITR, on-demand billing and TTL on all six tables', () => {
    const tables = Object.values(template.findResources('AWS::DynamoDB::Table'));
    expect(tables).toHaveLength(6);
    for (const table of tables) {
      expect(table.Properties.BillingMode).toBe('PAY_PER_REQUEST');
      expect(table.Properties.PointInTimeRecoverySpecification.PointInTimeRecoveryEnabled).toBe(
        true,
      );
      expect(table.Properties.TimeToLiveSpecification).toEqual({
        AttributeName: 'expiresAt',
        Enabled: true,
      });
      expect(table.Properties.StreamSpecification).toBeUndefined();
    }
  });
  it('omits TTL when disabled', () => {
    for (const table of Object.values(
      synth({ enableTtl: false }).findResources('AWS::DynamoDB::Table'),
    )) {
      expect(table.Properties.TimeToLiveSpecification).toBeUndefined();
    }
  });
  it('versions the code bucket, blocks public access and expires old artifacts', () => {
    template.hasResourceProperties('AWS::S3::Bucket', {
      VersioningConfiguration: { Status: 'Enabled' },
      PublicAccessBlockConfiguration: {
        BlockPublicAcls: true,
        BlockPublicPolicy: true,
        IgnorePublicAcls: true,
        RestrictPublicBuckets: true,
      },
      LifecycleConfiguration: {
        Rules: [
          {
            Id: 'rebuildable-deployment-artifacts',
            Status: 'Enabled',
            NoncurrentVersionExpiration: { NoncurrentDays: 30 },
            AbortIncompleteMultipartUpload: { DaysAfterInitiation: 7 },
          },
        ],
      },
    });
  });
  it('denies insecure transport and lets only this account’s Lambda read code', () => {
    template.hasResourceProperties('AWS::S3::BucketPolicy', {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Sid: 'DenyInsecureTransport',
            Effect: 'Deny',
            Action: 's3:*',
            Principal: { AWS: '*' },
            Condition: { Bool: { 'aws:SecureTransport': 'false' } },
          }),
          Match.objectLike({
            Sid: 'LambdaReadCode',
            Effect: 'Allow',
            Action: ['s3:GetObject', 's3:GetObjectVersion'],
            Principal: { Service: 'lambda.amazonaws.com' },
            Condition: { StringEquals: { 'aws:SourceAccount': ACCOUNT } },
          }),
        ]),
      },
    });
  });
});

describe('least-privilege execution roles', () => {
  const template = synth();
  const logArn = (fn: string, suffix = '') => ({
    'Fn::Join': [
      '',
      [
        'arn:',
        { Ref: 'AWS::Partition' },
        `:logs:*:${ACCOUNT}:log-group:/aws/lambda/web/${fn}${suffix}`,
      ],
    ],
  });
  const statement = (roleName: string, sid: string) => {
    const policies = rolePolicy(template, roleName);
    expect(policies).toHaveLength(1);
    return policies[0]!.PolicyDocument.Statement.find((candidate) => candidate.Sid === sid);
  };

  it('names one inline policy per role', () => {
    expect(rolePolicy(template, 'serverlessq-api-web-role')[0]!.PolicyName).toBe(
      'serverlessq-api-policy',
    );
    expect(rolePolicy(template, 'serverlessq-web-web-role')[0]!.PolicyName).toBe(
      'serverlessq-web-policy',
    );
  });
  it('lets the API create only its exact log groups', () => {
    expect(statement('serverlessq-api-web-role', 'CreateLogGroups')?.Resource).toEqual([
      logArn('serverlessq-api'),
      logArn('serverlessq-api', '.local'),
    ]);
  });
  it('lets the web role write only beneath its exact log groups', () => {
    expect(statement('serverlessq-web-web-role', 'WriteFunctionLogs')?.Resource).toEqual([
      logArn('serverlessq-web', ':*'),
      logArn('serverlessq-web', '.local:*'),
    ]);
  });
  it('gives only the API role data access, to its own tables and indexes in any region', () => {
    expect(statement('serverlessq-web-web-role', 'DynamoDataAccess')).toBeUndefined();
    const resources = statement('serverlessq-api-web-role', 'DynamoDataAccess')
      ?.Resource as unknown[];
    expect(resources).toHaveLength(12);
    expect(JSON.stringify(resources)).toContain(
      `:dynamodb:*:${ACCOUNT}:table/serverlessq-games/index/*`,
    );
  });
  it('trusts only the Lambda service', () => {
    template.allResourcesProperties('AWS::IAM::Role', {
      AssumeRolePolicyDocument: {
        Statement: [
          Match.objectLike({
            Action: 'sts:AssumeRole',
            Principal: { Service: 'lambda.amazonaws.com' },
          }),
        ],
      },
    });
  });
});

describe('global secondary indexes', () => {
  const template = synth();
  const index = (tableSuffix: string, name: string) => {
    const table = Object.values(template.findResources('AWS::DynamoDB::Table')).find(
      (candidate) => candidate.Properties.TableName === `serverlessq-${tableSuffix}`,
    );
    return (table!.Properties.GlobalSecondaryIndexes as { IndexName: string }[]).find(
      (candidate) => candidate.IndexName === name,
    );
  };
  it('keeps the leaderboard key schema and projection', () => {
    expect(index('scores', 'leaderboard-index')).toEqual({
      IndexName: 'leaderboard-index',
      KeySchema: [
        { AttributeName: 'gameId', KeyType: 'HASH' },
        { AttributeName: 'cumulativePoints', KeyType: 'RANGE' },
      ],
      Projection: {
        ProjectionType: 'INCLUDE',
        NonKeyAttributes: ['name', 'currentStreak', 'lastCorrectAt'],
      },
    });
  });
  it.each([
    ['questions', 'question-set-index', 'questionSetId'],
    ['questions', 'category-index', 'category'],
    ['games', 'active-index', 'active'],
  ])('%s %s is keyed on %s', (table, name, key) => {
    expect(index(table, name)).toEqual({
      IndexName: name,
      KeySchema: [{ AttributeName: key, KeyType: 'HASH' }],
      Projection: { ProjectionType: 'ALL' },
    });
  });
});

describe('stack shape', () => {
  const template = synth();
  it('contains no helper Lambda functions; the Web Functions live in the functions stack', () => {
    template.resourceCountIs('AWS::Lambda::Function', 0);
    template.resourceCountIs('Custom::S3AutoDeleteObjects', 0);
  });
  it('declares the reviewed Checkov skips as resource metadata', () => {
    const skips = (type: string) =>
      Object.values(template.findResources(type)).map((resource) =>
        resource.Metadata?.checkov?.skip?.map((skip: { id: string }) => skip.id),
      );
    expect(skips('AWS::DynamoDB::Table')).toEqual(Array(6).fill(['CKV_AWS_119']));
    expect(skips('AWS::S3::Bucket')).toEqual([['CKV_AWS_18']]);
  });
});
