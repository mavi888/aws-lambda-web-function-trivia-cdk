// Synthesizes the multi-region and replica log stacks locally; no AWS calls.
import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { describe, expect, it } from 'vitest';
import { MultiRegionStack, ReplicaLogsStack } from '../lib/multi-region-stack.ts';
import type { StackSettings } from '../lib/naming.ts';
import { ACCOUNT, settingsWith } from './helpers.ts';
const REPLICAS = ['us-west-2', 'eu-west-1'];
function synthMulti(overrides: Partial<StackSettings> = {}): Template {
  const settings = settingsWith({ replicaRegions: REPLICAS, ...overrides });
  const stack = new MultiRegionStack(new App(), 'serverlessq-multi', {
    env: { account: ACCOUNT, region: settings.primaryRegion },
    settings,
  });
  return Template.fromStack(stack);
}
function synthLogs(region: string, overrides: Partial<StackSettings> = {}): Template {
  const settings = settingsWith({ replicaRegions: REPLICAS, ...overrides });
  const stack = new ReplicaLogsStack(new App(), 'serverlessq-logs', {
    env: { account: ACCOUNT, region },
    settings,
  });
  return Template.fromStack(stack);
}
describe('multi-region stack', () => {
  const template = synthMulti();
  it('contains only the two global endpoints', () => {
    template.resourceCountIs('AWS::Lambda::WebFunction', 0);
    template.resourceCountIs('AWS::Lambda::WebFunctionRevision', 0);
    template.resourceCountIs('AWS::Lambda::WebFunctionEndpoint', 2);
  });
  it('declares MultiRegion endpoints over the replica regions', () => {
    template.allResourcesProperties('AWS::Lambda::WebFunctionEndpoint', {
      EndpointName: 'global',
      EndpointType: 'MultiRegion',
      AuthType: 'ApplicationManaged',
      ThrottleConfig: { RateLimit: 100 },
      ScalingConfig: { MaxEnvironments: 10 },
    });
    for (const endpoint of Object.values(
      template.findResources('AWS::Lambda::WebFunctionEndpoint'),
    )) {
      expect([...endpoint.Properties.Regions].sort()).toEqual([...REPLICAS].sort());
    }
  });
  it('takes revision IDs from parameters without defaults, and imports nothing', () => {
    const parameters = template.toJSON().Parameters;
    for (const name of ['ApiRevisionId', 'WebRevisionId']) {
      expect(parameters[name].Type).toBe('String');
      expect(parameters[name]).not.toHaveProperty('Default');
    }
    const json = JSON.stringify(template.toJSON());
    expect(json).not.toContain('Fn::ImportValue');
    expect(json).toContain('"Ref":"ApiRevisionId"');
    expect(json).toContain('"Ref":"WebRevisionId"');
    expect(json).toContain('web-function/serverlessq-api');
    expect(json).toContain('web-function/serverlessq-web');
  });
  it('names the endpoint from settings and outputs the global URLs', () => {
    const custom = synthMulti({ multiRegionEndpointName: 'worldwide' });
    custom.allResourcesProperties('AWS::Lambda::WebFunctionEndpoint', {
      EndpointName: 'worldwide',
    });
    expect(Object.keys(template.toJSON().Outputs).sort()).toEqual(['ApiGlobalUrl', 'WebGlobalUrl']);
  });
  it('rejects an invalid rate limit', () => {
    expect(() => synthMulti({ endpointRateLimit: 150 })).toThrow(/ENDPOINT_RATE_LIMIT/);
  });
});
describe('replica logs stack', () => {
  it('creates the .local log groups for both functions in the replica region', () => {
    const template = synthLogs('us-west-2');
    template.resourceCountIs('AWS::Logs::LogGroup', 2);
    const groups = Object.values(template.findResources('AWS::Logs::LogGroup')).map((group) => [
      group.Properties.LogGroupName,
      group.Properties.RetentionInDays,
    ]);
    expect(groups.sort()).toEqual([
      ['/aws/lambda/web/serverlessq-api.local', 14],
      ['/aws/lambda/web/serverlessq-web.local', 14],
    ]);
  });
  it('applies the retention override and rejects invalid retention', () => {
    const template = synthLogs('eu-west-1', { logRetentionDays: 90 });
    template.allResourcesProperties('AWS::Logs::LogGroup', { RetentionInDays: 90 });
    expect(() => synthLogs('eu-west-1', { logRetentionDays: 10 })).toThrow(/LOG_RETENTION_DAYS/);
  });
});
