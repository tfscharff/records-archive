// The real versions of the ports: S3 for objects, DynamoDB for the index, SES for mail.
// Only part of this has run against a real AWS account (uploads, the index, email in the
// sandbox); restores and the daily record-number count have not. See docs/install.md.

import { ConditionalCheckFailedException } from '@aws-sdk/client-dynamodb';
import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  RestoreObjectCommand,
  S3Client,
  UploadPartCommand,
  type S3ClientConfig,
} from '@aws-sdk/client-s3';
import {
  CreateEmailIdentityCommand,
  GetAccountCommand,
  GetEmailIdentityCommand,
  SESv2Client,
  SendEmailCommand,
} from '@aws-sdk/client-sesv2';
import { GetCommand, PutCommand, QueryCommand, UpdateCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { createHash, createHmac } from 'node:crypto';
import type { Index, IndexItem, MailCheck, Mailer, MailState, ObjectStore, Part } from './ports';

const PART_URL_SECONDS = 60 * 60;

const errorName = (error: unknown) => (error as { name?: string } | null)?.name ?? '';
const errorStatus = (error: unknown) => (error as { $metadata?: { httpStatusCode?: number } } | null)?.$metadata?.httpStatusCode;

/**
 * An S3 client that adds no checksum of its own to signed addresses. The browser sends
 * exactly the SHA-256 that was signed for each part, and nothing else.
 */
export function newS3Client(config: S3ClientConfig = {}): S3Client {
  return new S3Client({ ...config, requestChecksumCalculation: 'WHEN_REQUIRED', responseChecksumValidation: 'WHEN_REQUIRED' });
}

export class S3Store implements ObjectStore {
  constructor(
    private readonly client: S3Client,
    private readonly bucket: string,
  ) {}

  async startUpload(key: string, storageClass: 'DEEP_ARCHIVE'): Promise<string> {
    const result = await this.client.send(
      new CreateMultipartUploadCommand({ Bucket: this.bucket, Key: key, StorageClass: storageClass, ChecksumAlgorithm: 'SHA256' }),
    );
    if (!result.UploadId) throw new Error('The store did not start the upload.');
    return result.UploadId;
  }

  async partUrls(
    key: string,
    uploadId: string,
    partNumbers: number[],
    checksums: Record<number, string> = {},
  ): Promise<Record<number, string>> {
    const urls: Record<number, string> = {};
    for (const n of partNumbers) {
      const checksum = checksums[n];
      if (!checksum) throw new Error(`Part ${n} has no checksum.`);
      urls[n] = await getSignedUrl(
        this.client,
        new UploadPartCommand({ Bucket: this.bucket, Key: key, UploadId: uploadId, PartNumber: n, ChecksumSHA256: checksum }),
        // The checksum stays a header the browser must send, so S3 checks the part against it.
        { expiresIn: PART_URL_SECONDS, unhoistableHeaders: new Set(['x-amz-checksum-sha256']) },
      );
    }
    return urls;
  }

  async finishUpload(key: string, uploadId: string, parts: Part[]): Promise<void> {
    await this.client.send(
      new CompleteMultipartUploadCommand({
        Bucket: this.bucket,
        Key: key,
        UploadId: uploadId,
        MultipartUpload: {
          Parts: [...parts]
            .sort((a, b) => a.n - b.n)
            .map((p) => ({ PartNumber: p.n, ETag: p.etag, ChecksumSHA256: p.checksum })),
        },
      }),
    );
  }

  async abortUpload(key: string, uploadId: string): Promise<void> {
    await this.client.send(new AbortMultipartUploadCommand({ Bucket: this.bucket, Key: key, UploadId: uploadId }));
  }

  async putText(key: string, body: string): Promise<void> {
    // No storage class: the object goes in the standard class and can be read at once.
    await this.client.send(
      new PutObjectCommand({ Bucket: this.bucket, Key: key, Body: body, ContentType: 'application/json; charset=utf-8' }),
    );
  }

  async getText(key: string): Promise<string | null> {
    try {
      const result = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
      return (await result.Body?.transformToString('utf-8')) ?? '';
    } catch (error) {
      if (errorName(error) === 'NoSuchKey') return null;
      throw error;
    }
  }

  async requestRestore(key: string, tier: 'Bulk' | 'Standard', days: number): Promise<'started' | 'available'> {
    try {
      const result = await this.client.send(
        new RestoreObjectCommand({
          Bucket: this.bucket,
          Key: key,
          RestoreRequest: { Days: days, GlacierJobParameters: { Tier: tier } },
        }),
      );
      // 202 means a restore has begun; 200 means a restored copy was already there.
      return result.$metadata?.httpStatusCode === 200 ? 'available' : 'started';
    } catch (error) {
      if (errorName(error) === 'RestoreAlreadyInProgress') return 'started';
      throw error;
    }
  }

  async downloadUrl(key: string, seconds: number): Promise<string> {
    const name = (key.split('/').pop() ?? 'file').replace(/[^\x20-\x7e]|["\\]/g, '_');
    return getSignedUrl(
      this.client,
      new GetObjectCommand({ Bucket: this.bucket, Key: key, ResponseContentDisposition: `attachment; filename="${name}"` }),
      { expiresIn: seconds },
    );
  }

  async exists(key: string): Promise<boolean> {
    try {
      await this.client.send(new HeadObjectCommand({ Bucket: this.bucket, Key: key }));
      return true;
    } catch (error) {
      if (errorName(error) === 'NotFound' || errorStatus(error) === 404) return false;
      throw error;
    }
  }
}

export class DynamoIndex implements Index {
  constructor(
    private readonly client: DynamoDBDocumentClient,
    private readonly table: string,
  ) {}

  async put(item: IndexItem): Promise<void> {
    await this.client.send(new PutCommand({ TableName: this.table, Item: item }));
  }

  async get(pk: string, sk: string): Promise<IndexItem | null> {
    const result = await this.client.send(new GetCommand({ TableName: this.table, Key: { pk, sk }, ConsistentRead: true }));
    return (result.Item as IndexItem | undefined) ?? null;
  }

  async query(pk: string, skPrefix = ''): Promise<IndexItem[]> {
    return this.pages({
      KeyConditionExpression: skPrefix ? 'pk = :pk AND begins_with(sk, :prefix)' : 'pk = :pk',
      ExpressionAttributeValues: skPrefix ? { ':pk': pk, ':prefix': skPrefix } : { ':pk': pk },
      ConsistentRead: true,
    });
  }

  /** Every item of one kind, read through the `byKind` index rather than a scan of the table. */
  async scan(kind: IndexItem['kind']): Promise<IndexItem[]> {
    const items = await this.pages({
      IndexName: 'byKind',
      KeyConditionExpression: '#kind = :kind',
      ExpressionAttributeNames: { '#kind': 'kind' },
      ExpressionAttributeValues: { ':kind': kind },
    });
    return items.sort((a, b) => (a.sk < b.sk ? -1 : a.sk > b.sk ? 1 : a.pk < b.pk ? -1 : a.pk > b.pk ? 1 : 0));
  }

  async putIfAbsent(item: IndexItem): Promise<boolean> {
    try {
      await this.client.send(
        new PutCommand({ TableName: this.table, Item: item, ConditionExpression: 'attribute_not_exists(pk)' }),
      );
      return true;
    } catch (error) {
      if (error instanceof ConditionalCheckFailedException || errorName(error) === 'ConditionalCheckFailedException') {
        return false;
      }
      throw error;
    }
  }

  async reserve(pk: string, sk: string, count: number): Promise<number> {
    if (!Number.isInteger(count) || count < 1) throw new Error('Reserve at least one number.');
    // One update: the table adds to the count and hands back the new total, so two callers
    // at the same moment always get different blocks.
    const result = await this.client.send(
      new UpdateCommand({
        TableName: this.table,
        Key: { pk, sk },
        UpdateExpression: 'SET #kind = :kind ADD #last :count',
        ExpressionAttributeNames: { '#kind': 'kind', '#last': 'last' },
        ExpressionAttributeValues: { ':kind': 'counter', ':count': count },
        ReturnValues: 'UPDATED_NEW',
      }),
    );
    const total = Number(result.Attributes?.last);
    if (!Number.isInteger(total) || total < count) throw new Error('The index did not return the new count.');
    return total;
  }

  private async pages(query: Omit<ConstructorParameters<typeof QueryCommand>[0], 'TableName'>): Promise<IndexItem[]> {
    const items: IndexItem[] = [];
    let from: Record<string, unknown> | undefined;
    do {
      const result = await this.client.send(new QueryCommand({ TableName: this.table, ...query, ExclusiveStartKey: from }));
      items.push(...((result.Items ?? []) as IndexItem[]));
      from = result.LastEvaluatedKey;
    } while (from);
    return items;
  }
}

/**
 * Whether SES will send to an address yet. In the SES sandbox an address can be sent to once
 * it, or its whole domain, is a verified identity; out of the sandbox, any address can.
 */
export class SesMailCheck implements MailCheck {
  constructor(
    private readonly client: SESv2Client,
    /** Asks SES to email the confirmation link again (SES v1 VerifyEmailIdentity). */
    private readonly resend: (address: string) => Promise<void>,
  ) {}

  async sandboxed(): Promise<boolean | null> {
    const account = await this.client.send(new GetAccountCommand({}));
    return account.ProductionAccessEnabled === undefined ? null : !account.ProductionAccessEnabled;
  }

  private async verified(identity: string): Promise<boolean | null> {
    try {
      const found = await this.client.send(new GetEmailIdentityCommand({ EmailIdentity: identity }));
      return found.VerifiedForSendingStatus === true;
    } catch (error) {
      if (errorName(error) === 'NotFoundException') return null;
      throw error;
    }
  }

  async state(address: string): Promise<MailState> {
    if (await this.verified(address)) return 'can-receive';
    const domain = address.split('@')[1];
    if (domain && (await this.verified(domain))) return 'can-receive';
    return 'waiting';
  }

  async askToConfirm(address: string, again: boolean): Promise<void> {
    if (again) return this.resend(address);
    try {
      await this.client.send(new CreateEmailIdentityCommand({ EmailIdentity: address }));
    } catch (error) {
      if (errorName(error) !== 'AlreadyExistsException') throw error;
      // SES knows the address already (asked for on another list, or long ago) and sends
      // nothing for a second create, so ask for the link again: the person is waiting for it.
      await this.resend(address);
    }
  }
}

const sha256 = (data: string) => createHash('sha256').update(data, 'utf8').digest('hex');
const hmac = (key: Buffer | string, data: string) => createHmac('sha256', key).update(data, 'utf8').digest();

/**
 * A signed request (Signature Version 4) for one SES v1 Query API action. SES v2 has no way
 * to send the confirmation link again and the v1 client is not a dependency, so this signs
 * the one call by hand with the function's own credentials. Exported for its test.
 */
export function signedSesRequest(
  action: Record<string, string>,
  region: string,
  credentials: { accessKeyId: string; secretAccessKey: string; sessionToken?: string },
  now: Date,
): { url: string; headers: Record<string, string>; body: string } {
  const host = `email.${region}.amazonaws.com`;
  const body = new URLSearchParams({ ...action, Version: '2010-12-01' }).toString();
  const amzDate = now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
  const day = amzDate.slice(0, 8);
  const headers: Record<string, string> = {
    'content-type': 'application/x-www-form-urlencoded; charset=utf-8',
    host,
    'x-amz-date': amzDate,
    ...(credentials.sessionToken ? { 'x-amz-security-token': credentials.sessionToken } : {}),
  };
  const names = Object.keys(headers).sort();
  const canonical = ['POST', '/', '', ...names.map((n) => `${n}:${headers[n]}`), '', names.join(';'), sha256(body)].join('\n');
  const scope = `${day}/${region}/ses/aws4_request`;
  const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256(canonical)].join('\n');
  const key = ['ses', 'aws4_request'].reduce((k, part) => hmac(k, part), hmac(hmac(`AWS4${credentials.secretAccessKey}`, day), region));
  const signature = createHmac('sha256', key).update(toSign, 'utf8').digest('hex');
  headers.authorization = `AWS4-HMAC-SHA256 Credential=${credentials.accessKeyId}/${scope}, SignedHeaders=${names.join(';')}, Signature=${signature}`;
  return { url: `https://${host}/`, headers, body };
}

/** Sends the SES confirmation link to an address again, with the Lambda function's own credentials. */
export async function resendConfirmation(address: string): Promise<void> {
  const env = process.env;
  const request = signedSesRequest(
    { Action: 'VerifyEmailIdentity', EmailAddress: address },
    env.AWS_REGION ?? '',
    { accessKeyId: env.AWS_ACCESS_KEY_ID ?? '', secretAccessKey: env.AWS_SECRET_ACCESS_KEY ?? '', sessionToken: env.AWS_SESSION_TOKEN },
    new Date(),
  );
  const { host: _host, ...headers } = request.headers;
  const answer = await fetch(request.url, { method: 'POST', headers, body: request.body });
  if (!answer.ok) throw new Error(`SES VerifyEmailIdentity answered ${answer.status}: ${(await answer.text()).slice(0, 300)}`);
}

export class SesMailer implements Mailer {
  constructor(
    private readonly client: SESv2Client,
    private readonly sender: string,
  ) {}

  async send(to: string[], subject: string, text: string): Promise<void> {
    if (to.length === 0) return;
    await this.client.send(
      new SendEmailCommand({
        FromEmailAddress: this.sender,
        Destination: { ToAddresses: to },
        Content: { Simple: { Subject: { Data: subject, Charset: 'UTF-8' }, Body: { Text: { Data: text, Charset: 'UTF-8' } } } },
      }),
    );
  }
}
