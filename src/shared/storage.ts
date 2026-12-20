import { CreateBucketCommand, GetObjectCommand, HeadBucketCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { config } from './config.ts';

export const BUCKETS = ['photos', 'cards', 'sheets', 'snapshots'] as const;
export type Bucket = (typeof BUCKETS)[number];

const client = (endpoint: string) => new S3Client({
  endpoint, region: 'us-east-1', forcePathStyle: true, maxAttempts: 3,
  credentials: { accessKeyId: config.s3Key, secretAccessKey: config.s3Secret },
});
const internal = client(config.s3Endpoint);
const publicFacing = client(config.s3PublicEndpoint);

export const putObject = (bucket: Bucket, key: string, body: Uint8Array, contentType: string) =>
  internal.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: body, ContentType: contentType }));

export async function getObject(bucket: Bucket, key: string): Promise<Uint8Array> {
  const object = await internal.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
  return object.Body!.transformToByteArray();
}

/** A link that works for a few minutes and only for this file. Buckets are never public. */
export const downloadLink = (bucket: Bucket, key: string, seconds = 300) =>
  getSignedUrl(publicFacing, new GetObjectCommand({ Bucket: bucket, Key: key }), { expiresIn: seconds });

export async function ensureBuckets() {
  for (const Bucket of BUCKETS) {
    try { await internal.send(new HeadBucketCommand({ Bucket })); } catch { await internal.send(new CreateBucketCommand({ Bucket })); }
  }
}
