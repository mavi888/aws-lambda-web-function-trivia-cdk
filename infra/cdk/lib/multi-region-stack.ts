import { CfnOutput, CfnParameter, RemovalPolicy, Stack, Tags, type StackProps } from 'aws-cdk-lib';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import type { Construct } from 'constructs';
import { webLogGroupName } from './functions-stack.ts';
import {
  resolveNames,
  validateEndpointMaxEnvironments,
  validateEndpointRateLimit,
  validateLogRetentionDays,
  type StackSettings,
} from './naming.ts';
export interface MultiRegionStackProps extends StackProps {
  readonly settings: StackSettings;
}
// Public multi-region endpoints for the two functions. The function ARNs are
// built from names and the revision IDs arrive as parameters, so this stack
// imports nothing from the functions stack: an imported export would block
// every code update there. Publishing a revision globally is an explicit
// deploy that passes the revision IDs the home endpoint serves.
export class MultiRegionStack extends Stack {
  constructor(scope: Construct, id: string, props: MultiRegionStackProps) {
    const { settings, ...stackProps } = props;
    super(scope, id, stackProps);
    validateEndpointRateLimit(settings.endpointRateLimit);
    validateEndpointMaxEnvironments(settings.endpointMaxEnvironments);
    const names = resolveNames(settings, this.account, this.region);
    for (const [key, value] of Object.entries(names.tags)) Tags.of(this).add(key, value);
    const add = (key: 'Api' | 'Web', functionName: string) => {
      const revision = new CfnParameter(this, `${key}RevisionId`, {
        type: 'String',
        description: `Revision ID of ${functionName} to serve globally (output ${key}RevisionId of the functions stack).`,
      });
      const webFunction = lambda.WebFunction.fromWebFunctionArn(
        this,
        `${key}Function`,
        `arn:${this.partition}:lambda:${this.region}:${this.account}:web-function/${functionName}`,
      );
      const endpoint = new lambda.WebFunctionEndpoint(this, `${key}GlobalEndpoint`, {
        webFunction,
        traffic: lambda.WebFunctionTraffic.single(revision.valueAsString),
        authType: lambda.WebFunctionAuthType.APPLICATION_MANAGED,
        endpointName: settings.multiRegionEndpointName,
        endpointLocation: lambda.WebFunctionEndpointLocation.multiRegion([
          ...settings.replicaRegions,
        ]),
        endpointDescription: 'ServerlessQ public multi-region endpoint',
        rateLimit: settings.endpointRateLimit,
        maxEnvironments: settings.endpointMaxEnvironments,
      });
      new CfnOutput(this, `Output${key}GlobalUrl`, {
        value: `https://${endpoint.domainName}`,
      }).overrideLogicalId(`${key}GlobalUrl`);
    };
    add('Api', names.apiFunctionName);
    add('Web', names.webFunctionName);
  }
}
// Pre-creates the replica-region log groups of both functions so retention
// applies before the first request in that region.
export class ReplicaLogsStack extends Stack {
  constructor(scope: Construct, id: string, props: MultiRegionStackProps) {
    const { settings, ...stackProps } = props;
    super(scope, id, stackProps);
    validateLogRetentionDays(settings.logRetentionDays);
    const names = resolveNames(settings, this.account, this.region);
    for (const [key, value] of Object.entries(names.tags)) Tags.of(this).add(key, value);
    for (const [key, functionName] of [
      ['Api', names.apiFunctionName],
      ['Web', names.webFunctionName],
    ] as const) {
      new logs.LogGroup(this, `${key}LocalLogGroup`, {
        logGroupName: webLogGroupName(functionName, true),
        retention: settings.logRetentionDays as logs.RetentionDays,
        removalPolicy: RemovalPolicy.DESTROY,
      });
    }
  }
}
