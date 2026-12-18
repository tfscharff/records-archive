import { ConditionalCheckFailedException, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  RestoreObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { CreateEmailIdentityCommand, GetAccountCommand, GetEmailIdentityCommand, SESv2Client, SendEmailCommand } from '@aws-sdk/client-sesv2';
import { DynamoDBDocumentClient, GetCommand, PutCommand, QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { mockClient } from 'aws-sdk-client-mock';
import { beforeEach, describe, expect, it } from 'vitest';
import { DynamoIndex, S3Store, SesMailCheck, SesMailer, newS3Client } from '../../src/api/aws';

// Nothing in this file reaches AWS: every client is a mock, and the addresses that are
// signed are worked out locally from made-up credentials.
const s3 = mockClient(S3Client);
const dynamo = mockClient(DynamoDBDocumentClient);
const ses = mockClient(SESv2Client);
const store = new S3Store(new S3Client({ region: 'us-east-1' }), 'example-bucket');
const index = new DynamoIndex(DynamoDBDocumentClient.from(new DynamoDBClient({ region: 'us-east-1' })), 'example-table');

function named(name: string, status = 400): Error {
  return Object.assign(new Error(name), { name, $metadata: { httpStatusCode: status } });
}

beforeEach(() => {
  s3.reset();
  dynamo.reset();
  ses.reset();
});

describe('S3Store', () => {
  it('starts an upload in Deep Archive with a checksum algorithm', async () => {
    s3.on(CreateMultipartUploadCommand).resolves({ UploadId: 'upload-1' });
    expect(await store.startUpload('100.06.2018/d/100.06.2018.202612111/a.pdf', 'DEEP_ARCHIVE')).toBe('upload-1');
    expect(s3.commandCalls(CreateMultipartUploadCommand)[0]!.args[0].input).toEqual({
      Bucket: 'example-bucket',
      Key: '100.06.2018/d/100.06.2018.202612111/a.pdf',
      StorageClass: 'DEEP_ARCHIVE',
      ChecksumAlgorithm: 'SHA256',
    });
  });

  it('writes text with no storage class, so it lands in the standard class', async () => {
    s3.on(PutObjectCommand).resolves({});
    await store.putText('100.06.2018/d/manifest.json', '{}');
    const input = s3.commandCalls(PutObjectCommand)[0]!.args[0].input;
    expect(input).toMatchObject({ Bucket: 'example-bucket', Key: '100.06.2018/d/manifest.json', Body: '{}' });
    expect(input).not.toHaveProperty('StorageClass');
  });

  it('asks for a restore with the tier and the number of days', async () => {
    s3.on(RestoreObjectCommand).resolves({ $metadata: { httpStatusCode: 202 } });
    expect(await store.requestRestore('100.06.2018/d/100.06.2018.202612111/a.pdf', 'Bulk', 7)).toBe('started');
    expect(s3.commandCalls(RestoreObjectCommand)[0]!.args[0].input).toEqual({
      Bucket: 'example-bucket',
      Key: '100.06.2018/d/100.06.2018.202612111/a.pdf',
      RestoreRequest: { Days: 7, GlacierJobParameters: { Tier: 'Bulk' } },
    });
  });

  it('knows a copy that is already back from one that is on its way', async () => {
    s3.on(RestoreObjectCommand).resolves({ $metadata: { httpStatusCode: 200 } });
    expect(await store.requestRestore('k', 'Standard', 7)).toBe('available');
    s3.on(RestoreObjectCommand).rejects(named('RestoreAlreadyInProgress', 409));
    expect(await store.requestRestore('k', 'Standard', 7)).toBe('started');
    s3.on(RestoreObjectCommand).rejects(named('AccessDenied', 403));
    await expect(store.requestRestore('k', 'Standard', 7)).rejects.toThrow('AccessDenied');
  });

  it('finishes an upload with every part, its tag and its checksum, in order', async () => {
    s3.on(CompleteMultipartUploadCommand).resolves({});
    await store.finishUpload('k', 'upload-1', [
      { n: 2, etag: '"b"', checksum: 'sum-b' },
      { n: 1, etag: '"a"', checksum: 'sum-a' },
    ]);
    expect(s3.commandCalls(CompleteMultipartUploadCommand)[0]!.args[0].input).toEqual({
      Bucket: 'example-bucket',
      Key: 'k',
      UploadId: 'upload-1',
      MultipartUpload: {
        Parts: [
          { PartNumber: 1, ETag: '"a"', ChecksumSHA256: 'sum-a' },
          { PartNumber: 2, ETag: '"b"', ChecksumSHA256: 'sum-b' },
        ],
      },
    });
  });

  it('aborts an upload', async () => {
    s3.on(AbortMultipartUploadCommand).resolves({});
    await store.abortUpload('k', 'upload-1');
    expect(s3.commandCalls(AbortMultipartUploadCommand)[0]!.args[0].input).toEqual({
      Bucket: 'example-bucket',
      Key: 'k',
      UploadId: 'upload-1',
    });
  });

  it('reads text, and answers null or false for what is not there', async () => {
    s3.on(GetObjectCommand).resolves({ Body: { transformToString: async () => 'hello' } as never });
    expect(await store.getText('k')).toBe('hello');
    s3.on(GetObjectCommand).rejects(named('NoSuchKey', 404));
    expect(await store.getText('k')).toBeNull();
    s3.on(HeadObjectCommand).resolves({});
    expect(await store.exists('k')).toBe(true);
    s3.on(HeadObjectCommand).rejects(named('NotFound', 404));
    expect(await store.exists('k')).toBe(false);
    s3.on(HeadObjectCommand).rejects(named('AccessDenied', 403));
    await expect(store.exists('k')).rejects.toThrow('AccessDenied');
  });

  it('signs part addresses that carry the part checksum and nothing the browser cannot send', async () => {
    const real = new S3Store(
      newS3Client({ region: 'us-east-1', credentials: { accessKeyId: 'made-up', secretAccessKey: 'made-up' } }),
      'example-bucket',
    );
    const urls = await real.partUrls('100.06.2018/d/100.06.2018.202612111/a b.pdf', 'upload-1', [1, 2], { 1: 'sum-one', 2: 'sum-two' });
    expect(Object.keys(urls)).toEqual(['1', '2']);
    const url = new URL(urls[2]!);
    expect(url.pathname).toBe('/100.06.2018/d/100.06.2018.202612111/a%20b.pdf');
    expect(url.searchParams.get('partNumber')).toBe('2');
    expect(url.searchParams.get('uploadId')).toBe('upload-1');
    expect(Number(url.searchParams.get('X-Amz-Expires'))).toBe(3600);
    expect(url.searchParams.get('X-Amz-SignedHeaders')).toBe('host;x-amz-checksum-sha256');
    expect(urls[2]).not.toMatch(/crc32/i);
    expect(urls[2]).not.toMatch(/sdk-checksum-algorithm/i);
    await expect(real.partUrls('k', 'upload-1', [3], {})).rejects.toThrow(/checksum/);
  });

  it('signs download addresses for the time asked', async () => {
    const real = new S3Store(
      newS3Client({ region: 'us-east-1', credentials: { accessKeyId: 'made-up', secretAccessKey: 'made-up' } }),
      'example-bucket',
    );
    const url = new URL(await real.downloadUrl('100.06.2018/d/100.06.2018.202612111/report.pdf', 900));
    expect(Number(url.searchParams.get('X-Amz-Expires'))).toBe(900);
    expect(url.searchParams.get('response-content-disposition')).toBe('attachment; filename="report.pdf"');
  });
});

describe('DynamoIndex', () => {
  const item = { pk: 'hold', sk: 'hold#1', kind: 'hold' as const, reason: 'Audit' };

  it('puts and gets, reading its own writes', async () => {
    dynamo.on(PutCommand).resolves({});
    dynamo.on(GetCommand).resolves({ Item: item });
    await index.put(item);
    expect(dynamo.commandCalls(PutCommand)[0]!.args[0].input).toEqual({ TableName: 'example-table', Item: item });
    expect(await index.get('hold', 'hold#1')).toEqual(item);
    expect(dynamo.commandCalls(GetCommand)[0]!.args[0].input).toEqual({
      TableName: 'example-table',
      Key: { pk: 'hold', sk: 'hold#1' },
      ConsistentRead: true,
    });
    dynamo.on(GetCommand).resolves({});
    expect(await index.get('hold', 'nothing')).toBeNull();
  });

  it('writes only if absent, and says so when something is there', async () => {
    dynamo.on(PutCommand).resolves({});
    expect(await index.putIfAbsent(item)).toBe(true);
    expect(dynamo.commandCalls(PutCommand)[0]!.args[0].input).toMatchObject({
      ConditionExpression: 'attribute_not_exists(pk)',
    });
    dynamo.on(PutCommand).rejects(new ConditionalCheckFailedException({ message: 'exists', $metadata: {} }));
    expect(await index.putIfAbsent(item)).toBe(false);
    dynamo.on(PutCommand).rejects(named('ProvisionedThroughputExceededException'));
    await expect(index.putIfAbsent(item)).rejects.toThrow();
  });

  it('queries a key by prefix, following every page', async () => {
    dynamo
      .on(QueryCommand)
      .resolvesOnce({ Items: [{ ...item, sk: 'hold#1' }], LastEvaluatedKey: { pk: 'hold', sk: 'hold#1' } })
      .resolves({ Items: [{ ...item, sk: 'hold#2' }] });
    const found = await index.query('hold', 'hold#');
    expect(found.map((i) => i.sk)).toEqual(['hold#1', 'hold#2']);
    const calls = dynamo.commandCalls(QueryCommand);
    expect(calls).toHaveLength(2);
    expect(calls[0]!.args[0].input).toMatchObject({
      TableName: 'example-table',
      KeyConditionExpression: 'pk = :pk AND begins_with(sk, :prefix)',
      ExpressionAttributeValues: { ':pk': 'hold', ':prefix': 'hold#' },
      ConsistentRead: true,
    });
    expect(calls[1]!.args[0].input.ExclusiveStartKey).toEqual({ pk: 'hold', sk: 'hold#1' });
  });

  it('reserves a block of numbers in one atomic update', async () => {
    dynamo.on(UpdateCommand).resolves({ Attributes: { kind: 'counter', last: 7 } });
    expect(await index.reserve('counter#20261211', 'files', 3)).toBe(7);
    const calls = dynamo.commandCalls(UpdateCommand);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.args[0].input).toEqual({
      TableName: 'example-table',
      Key: { pk: 'counter#20261211', sk: 'files' },
      UpdateExpression: 'SET #kind = :kind ADD #last :count',
      ExpressionAttributeNames: { '#kind': 'kind', '#last': 'last' },
      ExpressionAttributeValues: { ':kind': 'counter', ':count': 3 },
      ReturnValues: 'UPDATED_NEW',
    });
    dynamo.on(UpdateCommand).resolves({});
    await expect(index.reserve('counter#20261211', 'files', 1)).rejects.toThrow();
    await expect(index.reserve('counter#20261211', 'files', 0)).rejects.toThrow();
  });

  it('lists a kind through the index made for it, in the same order as the stand-in', async () => {
    dynamo.on(QueryCommand).resolves({
      Items: [
        { pk: 'deposit#b', sk: 'deposit', kind: 'deposit' },
        { pk: 'deposit#a', sk: 'deposit', kind: 'deposit' },
      ],
    });
    const found = await index.scan('deposit');
    expect(found.map((i) => i.pk)).toEqual(['deposit#a', 'deposit#b']);
    expect(dynamo.commandCalls(QueryCommand)[0]!.args[0].input).toMatchObject({
      TableName: 'example-table',
      IndexName: 'byKind',
      KeyConditionExpression: '#kind = :kind',
      ExpressionAttributeNames: { '#kind': 'kind' },
      ExpressionAttributeValues: { ':kind': 'deposit' },
    });
  });
});

describe('SesMailCheck', () => {
  const resent: string[] = [];
  const check = () => {
    resent.length = 0;
    return new SesMailCheck(new SESv2Client({ region: 'us-east-1' }), async (address) => {
      resent.push(address);
    });
  };

  it('says whether the account is still in the sandbox', async () => {
    ses.on(GetAccountCommand).resolvesOnce({ ProductionAccessEnabled: false }).resolvesOnce({ ProductionAccessEnabled: true }).resolves({});
    expect(await check().sandboxed()).toBe(true);
    expect(await check().sandboxed()).toBe(false);
    expect(await check().sandboxed()).toBeNull();
  });

  it('counts an address as confirmed when it, or its whole domain, is a verified identity', async () => {
    ses.on(GetEmailIdentityCommand).rejects(named('NotFoundException', 404));
    ses.on(GetEmailIdentityCommand, { EmailIdentity: 'pat@example.edu' }).resolves({ VerifiedForSendingStatus: true });
    ses.on(GetEmailIdentityCommand, { EmailIdentity: 'waiting@example.edu' }).resolves({ VerifiedForSendingStatus: false });
    ses.on(GetEmailIdentityCommand, { EmailIdentity: 'verified.example' }).resolves({ VerifiedForSendingStatus: true });
    expect(await check().state('pat@example.edu')).toBe('can-receive');
    expect(await check().state('waiting@example.edu')).toBe('waiting');
    expect(await check().state('stranger@example.edu')).toBe('waiting');
    expect(await check().state('anyone@verified.example')).toBe('can-receive');
  });

  it('creates the identity for a new address, which is what makes the link go out', async () => {
    ses.on(CreateEmailIdentityCommand).resolves({});
    await check().askToConfirm('pat@example.edu', false);
    expect(ses.commandCalls(CreateEmailIdentityCommand)[0]!.args[0].input).toEqual({ EmailIdentity: 'pat@example.edu' });
    expect(resent).toEqual([]);
  });

  it('asks for the link again when the address is one the email service already knows', async () => {
    ses.on(CreateEmailIdentityCommand).rejects(named('AlreadyExistsException'));
    await check().askToConfirm('pat@example.edu', false);
    expect(resent).toEqual(['pat@example.edu']);
    // Asked to send it again outright, it makes no second identity.
    ses.resetHistory();
    await check().askToConfirm('pat@example.edu', true);
    expect(ses.commandCalls(CreateEmailIdentityCommand)).toHaveLength(0);
    expect(resent).toEqual(['pat@example.edu']);
  });

  it('passes on any other failure', async () => {
    ses.on(CreateEmailIdentityCommand).rejects(named('TooManyRequestsException', 429));
    await expect(check().askToConfirm('pat@example.edu', false)).rejects.toThrow('TooManyRequestsException');
  });
});

describe('SesMailer', () => {
  it('sends plain text from the configured address', async () => {
    ses.on(SendEmailCommand).resolves({});
    await new SesMailer(new SESv2Client({ region: 'us-east-1' }), 'archive@example.edu').send(
      ['a@example.edu', 'b@example.edu'],
      'Subject',
      'Body',
    );
    expect(ses.commandCalls(SendEmailCommand)[0]!.args[0].input).toEqual({
      FromEmailAddress: 'archive@example.edu',
      Destination: { ToAddresses: ['a@example.edu', 'b@example.edu'] },
      Content: { Simple: { Subject: { Data: 'Subject', Charset: 'UTF-8' }, Body: { Text: { Data: 'Body', Charset: 'UTF-8' } } } },
    });
  });

  it('sends nothing when there is nobody to send to', async () => {
    await new SesMailer(new SESv2Client({ region: 'us-east-1' }), 'archive@example.edu').send([], 'Subject', 'Body');
    expect(ses.commandCalls(SendEmailCommand)).toHaveLength(0);
  });
});
