import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { CONTENT_SECURITY_POLICY } from '../src/dev/server';

/* eslint-disable @typescript-eslint/no-explicit-any */
const text = readFileSync('template.yaml', 'utf8');
const template = parse(text) as any;
const resources = template.Resources as Record<string, any>;
const ofType = (type: string) => Object.entries(resources).filter(([, r]) => r.Type === type);
const only = (type: string) => {
  const found = ofType(type);
  expect(found, type).toHaveLength(1);
  return found[0]![1];
};
const statements = (policyDocument: any): any[] => [policyDocument.Statement].flat();
const actions = (statement: any): string[] => [statement.Action].flat();

describe('parameters', () => {
  it('has every install setting, with the plan defaults', () => {
    expect(Object.keys(template.Parameters).sort()).toEqual(
      [
        'CollegeName',
        'FiscalYearStartMonth',
        'TimeZone',
        'SignInMode',
        'ManagerEmails',
        'ManagerRecovery',
        'SenderEmail',
        'EarliestYearFloor',
        'MaxFileGb',
        'MaxDepositGb',
        'MaxFiles',
        'MaxRetrievalFiles',
        'MaxRetrievalGb',
        'IdpType',
        'IdpClientId',
        'IdpClientSecret',
        'IdpMetadataUrl',
        'AllowedEmailDomain',
        'DepositorEmails',
        'SelfRegistration',
        'MaxRegistrationsPerDay',
        'ObjectLock',
      ].sort(),
    );
    expect(template.Parameters.SelfRegistration.AllowedValues).toEqual(['off', 'on']);
    // Off unless chosen, so an install updated to this version behaves as it did.
    expect(template.Parameters.SelfRegistration.Default).toBe('off');
    expect(template.Parameters.MaxRegistrationsPerDay.Default).toBe(50);
    // Below the 200 emails a day the email service sends while it is in its sandbox.
    expect(template.Parameters.MaxRegistrationsPerDay.MaxValue).toBeLessThan(200);
    const p = template.Parameters;
    expect(p.FiscalYearStartMonth.Default).toBe(7);
    expect(p.TimeZone.Default).toBe('America/New_York');
    expect(p.EarliestYearFloor.Default).toBe(10);
    expect(p.MaxFileGb.Default).toBe(5);
    expect(p.MaxDepositGb.Default).toBe(20);
    expect(p.MaxFiles.Default).toBe(500);
    expect(p.MaxRetrievalFiles.Default).toBe(2000);
    expect(p.MaxRetrievalGb.Default).toBe(200);
    expect(p.SignInMode.AllowedValues).toEqual(['passcode', 'college']);
    expect(p.IdpType.AllowedValues).toEqual(['google', 'oidc', 'saml']);
    expect(p.ObjectLock.AllowedValues).toEqual(['off', 'on']);
    expect(p.ObjectLock.Default).toBe('off');
    expect(p.IdpClientSecret.NoEcho).toBe(true);
    expect(p.ManagerRecovery.Default).toBe('');
  });
});

describe('the records bucket', () => {
  const bucket = resources.RecordsBucket.Properties;

  it('blocks public access, encrypts, keeps versions and reports to EventBridge', () => {
    expect(bucket.PublicAccessBlockConfiguration).toEqual({
      BlockPublicAcls: true,
      BlockPublicPolicy: true,
      IgnorePublicAcls: true,
      RestrictPublicBuckets: true,
    });
    expect(bucket.BucketEncryption.ServerSideEncryptionConfiguration[0].ServerSideEncryptionByDefault.SSEAlgorithm).toBeTruthy();
    expect(bucket.VersioningConfiguration.Status).toBe('Enabled');
    expect(bucket.NotificationConfiguration.EventBridgeConfiguration.EventBridgeEnabled).toBe(true);
    expect(resources.RecordsBucket.DeletionPolicy).toBe('Retain');
    expect(resources.RecordsBucket.UpdateReplacePolicy).toBe('Retain');
  });

  it('clears unfinished uploads after 7 days and nothing else', () => {
    const rules = bucket.LifecycleConfiguration.Rules;
    expect(rules).toHaveLength(1);
    expect(rules[0].Status).toBe('Enabled');
    expect(rules[0].AbortIncompleteMultipartUpload.DaysAfterInitiation).toBe(7);
    expect(Object.keys(rules[0]).some((k) => /Expiration|Transition/.test(k))).toBe(false);
  });

  it('makes Object Lock an install choice', () => {
    expect(bucket.ObjectLockEnabled).toEqual({ 'Fn::If': ['ObjectLockOn', true, false] });
    expect(template.Conditions.ObjectLockOn).toEqual({ 'Fn::Equals': [{ Ref: 'ObjectLock' }, 'on'] });
  });

  it('lets the page send parts from its own address only, and read the tag back', () => {
    const cors = bucket.CorsConfiguration.CorsRules[0];
    expect(cors.AllowedOrigins).toEqual([{ 'Fn::Sub': 'https://${Distribution.DomainName}' }]);
    expect(cors.AllowedMethods).toContain('PUT');
    expect(cors.ExposedHeaders).toContain('ETag');
  });

  it('denies deletes and changes to policy, lifecycle and versioning to all but the break-glass role', () => {
    const policy = resources.RecordsBucketPolicy.Properties;
    expect(policy.Bucket).toEqual({ Ref: 'RecordsBucket' });
    const denies = statements(policy.PolicyDocument).filter((s) => s.Effect === 'Deny');
    const guarded = denies.filter((s) => JSON.stringify(s.Condition ?? {}).includes('BreakGlassRole'));
    const denied = guarded.flatMap(actions);
    for (const action of [
      's3:DeleteObject',
      's3:DeleteObjectVersion',
      's3:PutBucketPolicy',
      's3:DeleteBucketPolicy',
      's3:PutLifecycleConfiguration',
      's3:PutBucketVersioning',
    ]) {
      expect(denied, action).toContain(action);
    }
    for (const statement of guarded) {
      expect(statement.Principal).toBe('*');
      expect(statement.Condition).toEqual({ ArnNotEquals: { 'aws:PrincipalArn': { 'Fn::GetAtt': ['BreakGlassRole', 'Arn'] } } });
    }
    // The service must still be able to abort its own unfinished uploads.
    expect(denied).not.toContain('s3:AbortMultipartUpload');
    expect(resources.BreakGlassRole.Type).toBe('AWS::IAM::Role');
  });
});

describe('the site', () => {
  it('is a private bucket behind CloudFront, which also passes /api to the service', () => {
    const site = resources.SiteBucket.Properties;
    expect(site.PublicAccessBlockConfiguration.RestrictPublicBuckets).toBe(true);
    const distribution = only('AWS::CloudFront::Distribution').Properties.DistributionConfig;
    expect(distribution.DefaultRootObject).toBe('index.html');
    expect(distribution.DefaultCacheBehavior.ViewerProtocolPolicy).toBe('redirect-to-https');
    expect(distribution.Origins.map((o: any) => o.Id).sort()).toEqual(['api', 'site']);
    expect(distribution.CacheBehaviors[0]).toMatchObject({ PathPattern: 'api/*', TargetOriginId: 'api' });
    expect(only('AWS::CloudFront::OriginAccessControl')).toBeTruthy();
    const sitePolicy = statements(resources.SiteBucketPolicy.Properties.PolicyDocument);
    expect(sitePolicy[0].Principal).toEqual({ Service: 'cloudfront.amazonaws.com' });
    expect(actions(sitePolicy[0])).toEqual(['s3:GetObject']);
  });

  it('sends the same content security policy the page is checked under', () => {
    const headers = only('AWS::CloudFront::ResponseHeadersPolicy').Properties.ResponseHeadersPolicyConfig;
    expect(headers.SecurityHeadersConfig.ContentSecurityPolicy.ContentSecurityPolicy).toBe(CONTENT_SECURITY_POLICY);
  });
});

describe('the service', () => {
  const api = resources.ApiFunction;
  const restore = resources.RestoreFunction;

  it('is an HTTP API in front of one function, on Node.js 22', () => {
    expect(only('AWS::ApiGatewayV2::Api').Properties.ProtocolType).toBe('HTTP');
    expect(only('AWS::ApiGatewayV2::Route').Properties.RouteKey).toBe('$default');
    expect(only('AWS::ApiGatewayV2::Integration').Properties).toMatchObject({
      IntegrationType: 'AWS_PROXY',
      PayloadFormatVersion: '2.0',
      IntegrationUri: { 'Fn::GetAtt': ['ApiFunction', 'Arn'] },
    });
    expect(ofType('AWS::Serverless::Function').map(([name]) => name).sort()).toEqual(['ApiFunction', 'RestoreFunction']);
    for (const fn of [api, restore]) {
      expect(fn.Properties.Runtime).toBe('nodejs22.x');
      expect(fn.Metadata.BuildMethod).toBe('esbuild');
    }
    expect(api.Properties.Handler).toBe('lambda.api');
    expect(restore.Properties.Handler).toBe('lambda.restoreCompleted');
  });

  it('gives the API role no delete action and no wildcard action', () => {
    const all = api.Properties.Policies.flatMap((p: any) => statements(p)).flatMap(actions);
    expect(all.length).toBeGreaterThan(5);
    expect(all.filter((a: string) => /delete/i.test(a))).toEqual([]);
    expect(all.filter((a: string) => a.includes('*'))).toEqual([]);
    expect(all).toContain('s3:PutObject');
    expect(all).toContain('s3:AbortMultipartUpload');
    expect(all).toContain('s3:RestoreObject');
    const everything = [...api.Properties.Policies, ...restore.Properties.Policies].flatMap((p: any) => statements(p));
    for (const statement of everything) expect(statement.Effect).toBe('Allow');
    const restoreActions = restore.Properties.Policies.flatMap((p: any) => statements(p)).flatMap(actions);
    expect(restoreActions.filter((a: string) => /delete/i.test(a))).toEqual([]);
    expect(restoreActions.filter((a: string) => a.includes('*'))).toEqual([]);
  });

  it('lets the background function ask for restores and write only the next job file', () => {
    const s3 = restore.Properties.Policies.flatMap((p: any) => statements(p)).filter((s: any) => actions(s).some((a) => a.startsWith('s3:')));
    expect(s3.map((s: any) => ({ actions: actions(s), resource: s.Resource }))).toEqual([
      { actions: ['s3:RestoreObject'], resource: { 'Fn::Sub': '${RecordsBucket.Arn}/*' } },
      { actions: ['s3:PutObject'], resource: { 'Fn::Sub': '${RecordsBucket.Arn}/_admin/retrieval-jobs/*' } },
    ]);
    expect(restore.Properties.Timeout).toBeGreaterThanOrEqual(120);
  });

  it('gives both functions the retrieval limits', () => {
    for (const fn of [api, restore]) {
      expect(fn.Properties.Environment.Variables.MAX_RETRIEVAL_FILES).toEqual({ Ref: 'MaxRetrievalFiles' });
      expect(fn.Properties.Environment.Variables.MAX_RETRIEVAL_GB).toEqual({ Ref: 'MaxRetrievalGb' });
    }
  });

  it('lets the API change an index item in place only through the one update the running count needs', () => {
    const all = api.Properties.Policies.flatMap((p: any) => statements(p)).flatMap(actions);
    expect(all.filter((a: string) => a.startsWith('dynamodb:')).sort()).toEqual(
      ['dynamodb:GetItem', 'dynamodb:PutItem', 'dynamodb:Query', 'dynamodb:UpdateItem'].sort(),
    );
    const restoreActions = restore.Properties.Policies.flatMap((p: any) => statements(p)).flatMap(actions);
    expect(restoreActions).not.toContain('dynamodb:UpdateItem');
  });

  it('gives the API function the self-registration settings', () => {
    expect(api.Properties.Environment.Variables.SELF_REGISTRATION).toEqual({ Ref: 'SelfRegistration' });
    expect(api.Properties.Environment.Variables.MAX_REGISTRATIONS_PER_DAY).toEqual({ Ref: 'MaxRegistrationsPerDay' });
  });

  it('gives both functions the same time zone setting', () => {
    for (const fn of [api, restore]) expect(fn.Properties.Environment.Variables.TIME_ZONE).toEqual({ Ref: 'TimeZone' });
  });

  it('scopes each permission to this install: its bucket, its table, its sender address', () => {
    const all = api.Properties.Policies.flatMap((p: any) => statements(p));
    for (const statement of all) {
      const resource = JSON.stringify(statement.Resource);
      if (actions(statement).some((a) => a.startsWith('s3:'))) expect(resource).toContain('RecordsBucket');
      else if (actions(statement).some((a) => a.startsWith('dynamodb:'))) expect(resource).toContain('IndexTable');
      else if (actions(statement).includes('ses:SendEmail')) expect(JSON.stringify(statement.Condition)).toContain('SenderEmail');
      else if (actions(statement).includes('ses:GetAccount')) expect(statement.Resource).toBe('*');
      else expect(resource).toContain(':identity/*');
    }
  });

  // Self-registration uses these same rights and adds none.
  it('gives the records manager page exactly the SES rights the sandbox needs, and no delete', () => {
    const ses = api.Properties.Policies.flatMap((p: any) => statements(p)).filter((s: any) => actions(s).some((a) => a.startsWith('ses:')));
    expect(ses.map((s: any) => actions(s))).toEqual([
      ['ses:SendEmail'],
      ['ses:GetAccount'],
      ['ses:GetEmailIdentity', 'ses:CreateEmailIdentity', 'ses:VerifyEmailIdentity'],
    ]);
    // GetAccount names no resource; the others reach identities in this account and region only.
    expect(ses[1].Resource).toBe('*');
    expect(ses[2].Resource).toEqual({ 'Fn::Sub': 'arn:${AWS::Partition}:ses:${AWS::Region}:${AWS::AccountId}:identity/*' });
    const restore = resources.RestoreFunction.Properties.Policies.flatMap((p: any) => statements(p)).flatMap((s: any) => actions(s));
    expect(restore.filter((a: string) => a.startsWith('ses:'))).toEqual(['ses:SendEmail']);
  });

  it('keeps the index in an on-demand table with point-in-time recovery', () => {
    const table = only('AWS::DynamoDB::Table');
    expect(table.Properties.BillingMode).toBe('PAY_PER_REQUEST');
    expect(table.Properties.PointInTimeRecoverySpecification.PointInTimeRecoveryEnabled).toBe(true);
    expect(table.Properties.KeySchema).toEqual([
      { AttributeName: 'pk', KeyType: 'HASH' },
      { AttributeName: 'sk', KeyType: 'RANGE' },
    ]);
    expect(table.Properties.GlobalSecondaryIndexes[0].IndexName).toBe('byKind');
    expect(table.DeletionPolicy).toBe('Retain');
  });

  it('hears when a restore completes in the records bucket, and when a retrieval job file is written', () => {
    expect(ofType('AWS::Events::Rule').map(([name]) => name).sort()).toEqual(['RestoreCompletedRule', 'RetrievalJobRule']);
    const rule = resources.RestoreCompletedRule.Properties;
    expect(rule.EventPattern).toEqual({
      source: ['aws.s3'],
      'detail-type': ['Object Restore Completed'],
      detail: { bucket: { name: [{ Ref: 'RecordsBucket' }] } },
    });
    expect(rule.Targets[0].Arn).toEqual({ 'Fn::GetAtt': ['RestoreFunction', 'Arn'] });
    // Only job files wake the function: not every file sent to the archive.
    const jobs = resources.RetrievalJobRule.Properties;
    expect(jobs.EventPattern).toEqual({
      source: ['aws.s3'],
      'detail-type': ['Object Created'],
      detail: { bucket: { name: [{ Ref: 'RecordsBucket' }] }, object: { key: [{ prefix: '_admin/retrieval-jobs/' }] } },
    });
    expect(jobs.Targets[0].Arn).toEqual({ 'Fn::GetAtt': ['RestoreFunction', 'Arn'] });
    expect(resources.RetrievalJobPermission.Properties.SourceArn).toEqual({ 'Fn::GetAtt': ['RetrievalJobRule', 'Arn'] });
  });

  it('generates its signing secret and keeps logs for a year', () => {
    expect(only('AWS::SecretsManager::Secret').Properties.GenerateSecretString.PasswordLength).toBeGreaterThanOrEqual(48);
    const groups = ofType('AWS::Logs::LogGroup');
    expect(groups).toHaveLength(2);
    for (const [, group] of groups) expect(group.Properties.RetentionInDays).toBe(365);
    expect(api.Properties.LoggingConfig.LogGroup).toEqual({ Ref: 'ApiLogGroup' });
    expect(restore.Properties.LoggingConfig.LogGroup).toEqual({ Ref: 'RestoreLogGroup' });
  });
});

describe('college sign-in', () => {
  it('creates the user pool and identity provider only when that mode is chosen', () => {
    expect(template.Conditions.IsCollege).toEqual({ 'Fn::Equals': [{ Ref: 'SignInMode' }, 'college'] });
    const cognito = Object.entries(resources).filter(([, r]) => String(r.Type).startsWith('AWS::Cognito::'));
    expect(cognito.map(([, r]) => r.Type).sort()).toEqual([
      'AWS::Cognito::UserPool',
      'AWS::Cognito::UserPoolClient',
      'AWS::Cognito::UserPoolDomain',
      'AWS::Cognito::UserPoolIdentityProvider',
    ]);
    for (const [name, resource] of cognito) expect(resource.Condition, name).toBe('IsCollege');
    expect(resources.UserPoolClient.Properties.GenerateSecret).toBe(false);
    expect(resources.UserPoolClient.Properties.AllowedOAuthFlows).toEqual(['code']);
  });
});

describe('what must never be in the template', () => {
  it('holds no account id, access key or fixed bucket name', () => {
    expect(text).not.toMatch(/\b\d{12}\b/);
    expect(text).not.toMatch(/AKIA[0-9A-Z]{16}/);
    expect(resources.RecordsBucket.Properties.BucketName).toBeUndefined();
    expect(resources.SiteBucket.Properties.BucketName).toBeUndefined();
  });

  it('names no IAM resource, so the install needs CAPABILITY_IAM and not CAPABILITY_NAMED_IAM', () => {
    const iam = Object.values(resources).filter((r) => String(r.Type).startsWith('AWS::IAM::'));
    expect(iam.length).toBeGreaterThan(0);
    for (const r of iam) {
      for (const name of ['RoleName', 'UserName', 'GroupName', 'ManagedPolicyName', 'InstanceProfileName']) {
        expect(r.Properties?.[name]).toBeUndefined();
      }
    }
  });
});
