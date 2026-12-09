// Synthesizes the functions stack locally; no AWS credentials or API calls.
import { App } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { describe, expect, it } from 'vitest';
import { FunctionsStack } from '../lib/functions-stack.ts';
import { functionsStackNameFor, type StackSettings } from '../lib/naming.ts';
import { ACCOUNT, settingsWith } from './helpers.ts';
function synth(overrides: Partial<StackSettings> = {}): Template {
  const settings = settingsWith(overrides);
  const stack = new FunctionsStack(new App(), functionsStackNameFor(settings.environmentName), {
    env: { account: ACCOUNT, region: settings.primaryRegion },
    settings,
  });
  return Template.fromStack(stack);
}
function environmentOf(template: Template, name: string): Record<string, unknown> {
  const revision = Object.values(template.findResources('AWS::Lambda::WebFunctionRevision')).find(
    (resource) => resource.Properties.FunctionName.Ref === name,
  );
  expect(revision, name).toBeDefined();
  return revision!.Properties.ServiceConfig.EnvironmentVariables;
}
function logGroups(template: Template): Record<string, number> {
  return Object.fromEntries(
    Object.values(template.findResources('AWS::Logs::LogGroup'))
      .filter((group) => String(group.Properties.LogGroupName).startsWith('/aws/lambda/web/'))
      .map((group) => [group.Properties.LogGroupName, group.Properties.RetentionInDays]),
  );
}
describe('functions stack', () => {
  const template = synth();
  it('creates two Web Functions with one revision and one home endpoint each', () => {
    template.resourceCountIs('AWS::Lambda::WebFunction', 2);
    template.resourceCountIs('AWS::Lambda::WebFunctionRevision', 2);
    template.resourceCountIs('AWS::Lambda::WebFunctionEndpoint', 2);
    const names = Object.values(template.findResources('AWS::Lambda::WebFunction')).map(
      (resource) => resource.Properties.FunctionName,
    );
    expect(names.sort()).toEqual(['serverlessq-api', 'serverlessq-web']);
  });
  it('configures the home endpoint with application-managed auth and limits', () => {
    template.allResourcesProperties('AWS::Lambda::WebFunctionEndpoint', {
      EndpointName: 'home',
      EndpointType: 'HomeRegion',
      AuthType: 'ApplicationManaged',
      ThrottleConfig: { RateLimit: 100 },
      ScalingConfig: { MaxEnvironments: 10 },
    });
  });
  it('sets the function environment, without WEB_ORIGIN by default', () => {
    const api = environmentOf(template, 'ApiFunctionCE5E3118');
    expect(api).toMatchObject({
      DDB_REGION: 'us-east-1',
      COGNITO_REGION: 'us-east-1',
      REVISION_ID: 'test',
      TRIVIA_FUNCTION_NAME: 'serverlessq-api',
      NODE_ENV: 'production',
    });
    expect(api).not.toHaveProperty('SERVERLESSQ_TABLE_PREFIX');
    expect(api).toHaveProperty('COGNITO_USER_POOL_ID');
    expect(api).toHaveProperty('COGNITO_APP_CLIENT_ID');
    for (const key of ['WEB_ORIGIN', 'TRIVIA_ENV_NAME', 'EARLY_REVEAL', 'API_BASE_URL']) {
      expect(api).not.toHaveProperty(key);
    }
    const web = environmentOf(template, 'WebFunction9C86A85B');
    expect(web).toHaveProperty('API_BASE_URL');
    expect(web).not.toHaveProperty('WEB_ORIGIN');
    expect(web.TRIVIA_FUNCTION_NAME).toBe('serverlessq-api');
  });
  it('imports Cognito values by export name, not by implicit cross-stack reference', () => {
    const api = environmentOf(template, 'ApiFunctionCE5E3118');
    expect(api.COGNITO_USER_POOL_ID).toEqual({
      'Fn::ImportValue': 'serverlessq:CognitoUserPoolId',
    });
    expect(api.COGNITO_APP_CLIENT_ID).toEqual({
      'Fn::ImportValue': 'serverlessq:CognitoAppClientId',
    });
  });
  it('derives the web API_BASE_URL from the API endpoint', () => {
    const web = environmentOf(template, 'WebFunction9C86A85B');
    expect(JSON.stringify(web.API_BASE_URL)).toContain('ApiEndpoint');
  });
  it('creates log groups with the default 14-day retention', () => {
    expect(logGroups(template)).toEqual({
      '/aws/lambda/web/serverlessq-api': 14,
      '/aws/lambda/web/serverlessq-api.local': 14,
      '/aws/lambda/web/serverlessq-web': 14,
      '/aws/lambda/web/serverlessq-web.local': 14,
    });
  });
  it('declares the endpoint URLs and revision IDs as outputs, and omits ApiWebOrigin', () => {
    const outputs = Object.keys(template.toJSON().Outputs);
    expect(outputs.sort()).toEqual(
      ['ApiEndpointUrl', 'ApiRevisionId', 'WebEndpointUrl', 'WebRevisionId'].sort(),
    );
  });
  it('applies WEB_ORIGIN, EARLY_REVEAL and an explicit API_BASE_URL when provided', () => {
    const custom = synth({
      webOrigin: 'https://web.example.com',
      earlyReveal: 'true',
      apiBaseUrl: 'https://api.example.com',
    });
    expect(environmentOf(custom, 'ApiFunctionCE5E3118')).toMatchObject({
      WEB_ORIGIN: 'https://web.example.com',
      EARLY_REVEAL: 'true',
    });
    expect(environmentOf(custom, 'WebFunction9C86A85B')).toMatchObject({
      API_BASE_URL: 'https://api.example.com',
      EARLY_REVEAL: 'true',
    });
    custom.hasOutput('ApiWebOrigin', { Value: 'https://web.example.com' });
  });
  it('uses per-environment names, TRIVIA_ENV_NAME and tags', () => {
    const demo = synth({ environmentName: 'demo1' });
    const names = Object.values(demo.findResources('AWS::Lambda::WebFunction')).map(
      (resource) => resource.Properties.FunctionName,
    );
    expect(names.sort()).toEqual(['serverlessq-demo1-api', 'serverlessq-demo1-web']);
    expect(environmentOf(demo, 'ApiFunctionCE5E3118')).toMatchObject({
      TRIVIA_ENV_NAME: 'demo1',
      SERVERLESSQ_TABLE_PREFIX: 'demo1-',
      TRIVIA_FUNCTION_NAME: 'serverlessq-demo1-api',
    });
    expect(Object.keys(logGroups(demo))).toContain('/aws/lambda/web/serverlessq-demo1-api');
    demo.hasResourceProperties('AWS::Lambda::WebFunction', {
      Tags: Match.arrayWith([Match.objectLike({ Key: 'Environment', Value: 'demo1' })]),
    });
  });
  it('applies endpoint and retention overrides', () => {
    const custom = synth({
      endpointRateLimit: 500,
      endpointMaxEnvironments: 50,
      logRetentionDays: 30,
    });
    custom.allResourcesProperties('AWS::Lambda::WebFunctionEndpoint', {
      ThrottleConfig: { RateLimit: 500 },
      ScalingConfig: { MaxEnvironments: 50 },
    });
    expect(Object.values(logGroups(custom))).toEqual([30, 30, 30, 30]);
  });
  it('rejects invalid rate limits, environment counts and retention', () => {
    expect(() => synth({ endpointRateLimit: 150 })).toThrow(/ENDPOINT_RATE_LIMIT/);
    expect(() => synth({ endpointRateLimit: 1500 })).toThrow(/ENDPOINT_RATE_LIMIT/);
    expect(() => synth({ endpointRateLimit: Number.NaN })).toThrow(/ENDPOINT_RATE_LIMIT/);
    expect(() => synth({ endpointMaxEnvironments: 1 })).toThrow(/ENDPOINT_MAX_ENVIRONMENTS/);
    expect(() => synth({ endpointMaxEnvironments: 10001 })).toThrow(/ENDPOINT_MAX_ENVIRONMENTS/);
    expect(() => synth({ logRetentionDays: 10 })).toThrow(/LOG_RETENTION_DAYS/);
  });
  it('accepts the boundary rate limits', () => {
    for (const value of [0, 100, 1000, 2000, 10000]) {
      expect(() => synth({ endpointRateLimit: value })).not.toThrow();
    }
  });
});
describe('canary on the home endpoint', () => {
  const canary = synth({
    canary: { weight: 10, apiStableRevisionId: 'rev-old-api', webStableRevisionId: '' },
  });
  const weightsOf = (template: Template, logicalId: string) =>
    template.toJSON().Resources[logicalId].Properties.RevisionWeights;
  it('splits the API endpoint between the new and the stable revision', () => {
    const weights = weightsOf(canary, 'ApiEndpoint4F160690');
    expect(weights).toHaveLength(2);
    expect(weights[0].Weight).toBe(10);
    expect(JSON.stringify(weights[0].RevisionId)).toContain('ApiRevision');
    expect(weights[1]).toEqual({ RevisionId: 'rev-old-api', Weight: 90 });
  });
  it('retains the revision of a split function and leaves the other at 100%', () => {
    expect(canary.toJSON().Resources.ApiRevision2114960A.DeletionPolicy).toBe('Retain');
    const web = Object.entries(canary.findResources('AWS::Lambda::WebFunctionEndpoint')).find(
      ([id]) => id.startsWith('Web'),
    )!;
    expect(web[1].Properties.RevisionWeights).toHaveLength(1);
  });
  it('keeps 100% to the new revision without a canary', () => {
    expect(weightsOf(synth(), 'ApiEndpoint4F160690')).toHaveLength(1);
  });
  it('rejects an invalid weight or a canary without a stable revision', () => {
    expect(() =>
      synth({ canary: { weight: 0, apiStableRevisionId: 'x', webStableRevisionId: '' } }),
    ).toThrow(/CANARY_WEIGHT/);
    expect(() =>
      synth({ canary: { weight: 10, apiStableRevisionId: '', webStableRevisionId: '' } }),
    ).toThrow(/STABLE_REVISION_ID/);
  });
});
