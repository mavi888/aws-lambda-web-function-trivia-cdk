import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { StackSettings } from '../lib/naming.ts';
export const ACCOUNT = '123456789012';
export const PLACEHOLDER_CODE = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  'placeholder-code',
);
export function settingsWith(overrides: Partial<StackSettings> = {}): StackSettings {
  return {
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
    apiCodeDir: PLACEHOLDER_CODE,
    webCodeDir: PLACEHOLDER_CODE,
    multiRegionEndpointName: 'global',
    ...overrides,
  };
}
