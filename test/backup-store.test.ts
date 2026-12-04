// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The parts of the backup store that decide something on their own: the
// request signature, the configuration it refuses, the list parser, and which
// backups a prune deletes. Talking to a real S3 server is covered by the
// backup test in CI, against a local one.

import { describe, expect, it } from 'vitest';

import {
  authorization,
  backupTime,
  canonicalQuery,
  latestBackup,
  objectPath,
  parseListPage,
  planPrune,
  storeConfig,
  StoreError,
  type StoredObject,
} from '../scripts/backup-store.js';

// The published examples in the Amazon S3 documentation for Signature
// Version 4 ("Examples: Signature Calculations"). The key pair is the
// documentation's sample pair, which signs nothing real.
const SAMPLE = {
  region: 'us-east-1',
  accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
  secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
  amzDate: '20130524T000000Z',
};
const EMPTY = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
const HOST = 'examplebucket.s3.amazonaws.com';

function signatureOf(header: string): string {
  return /Signature=([0-9a-f]{64})$/.exec(header)?.[1] ?? '';
}

describe('authorization', () => {
  it('signs the documented GET Object example', () => {
    const header = authorization({
      ...SAMPLE,
      method: 'GET',
      path: '/test.txt',
      query: {},
      headers: {
        host: HOST,
        range: 'bytes=0-9',
        'x-amz-content-sha256': EMPTY,
        'x-amz-date': SAMPLE.amzDate,
      },
      payloadHash: EMPTY,
    });
    expect(header).toBe(
      'AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, ' +
        'SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, ' +
        'Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41',
    );
  });

  it('signs the documented PUT Object example, with an encoded key and a payload hash', () => {
    const payload = '44ce7dd67c959e0d3524ffac1771dfbba87d2b6b4b4e99e42034a8b803f8b072';
    const header = authorization({
      ...SAMPLE,
      method: 'PUT',
      path: '/test%24file.text',
      query: {},
      headers: {
        date: 'Fri, 24 May 2013 00:00:00 GMT',
        host: HOST,
        'x-amz-content-sha256': payload,
        'x-amz-date': SAMPLE.amzDate,
        'x-amz-storage-class': 'REDUCED_REDUNDANCY',
      },
      payloadHash: payload,
    });
    expect(signatureOf(header)).toBe(
      '98ad721746da40c64f1a55b78f14c238d841ea1380cd77a1b5971af0ece108bd',
    );
  });

  it('signs the documented GET Bucket Lifecycle and List Objects examples', () => {
    const base = {
      ...SAMPLE,
      method: 'GET',
      path: '/',
      headers: { host: HOST, 'x-amz-content-sha256': EMPTY, 'x-amz-date': SAMPLE.amzDate },
      payloadHash: EMPTY,
    };
    expect(signatureOf(authorization({ ...base, query: { lifecycle: '' } }))).toBe(
      'fea454ca298b7da1c68078a5d1bdbfbbe0d65c699e0f91ac7a200a0136783543',
    );
    expect(signatureOf(authorization({ ...base, query: { prefix: 'J', 'max-keys': '2' } }))).toBe(
      '34b48302e7b5fa45bde8084f4b7868a86f0a534bc59db6670ed5711ef69dc6f7',
    );
  });

  it('sorts and encodes the query the way the signature expects', () => {
    expect(
      canonicalQuery({ prefix: 'postgres/', 'list-type': '2', 'continuation-token': 'a+b=' }),
    ).toBe('continuation-token=a%2Bb%3D&list-type=2&prefix=postgres%2F');
  });

  it('encodes each segment of a key once and keeps the slashes between them', () => {
    expect(objectPath('ujira-backups', 'postgres/ujira-20261204T031700Z.dump.age')).toBe(
      '/ujira-backups/postgres/ujira-20261204T031700Z.dump.age',
    );
    expect(objectPath('b', "a b/c'd*")).toBe('/b/a%20b/c%27d%2A');
    expect(objectPath('b', '')).toBe('/b');
  });
});

describe('storeConfig', () => {
  const r2 = {
    R2_ACCOUNT_ID: '0123456789abcdef0123456789abcdef',
    R2_ACCESS_KEY_ID: 'id-not-secret',
    R2_SECRET_ACCESS_KEY: 'key-not-secret',
    R2_BUCKET: 'ujira-backups',
  };

  it('addresses the account endpoint of R2 in region auto', () => {
    const config = storeConfig(r2);
    expect(config.endpoint.href).toBe(
      'https://0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com/',
    );
    expect(config.region).toBe('auto');
    expect(config.bucket).toBe('ujira-backups');
  });

  it('names a missing variable and never prints a value', () => {
    expect(() => storeConfig({ ...r2, R2_SECRET_ACCESS_KEY: ' ' })).toThrow(
      new StoreError('R2_SECRET_ACCESS_KEY is not set'),
    );
    try {
      storeConfig({ ...r2, R2_ACCOUNT_ID: 'key-not-secret-but-wrong' });
    } catch (error) {
      expect(String(error)).not.toContain('key-not-secret');
    }
  });

  it('refuses an account id that is not one, and a bucket name S3 would refuse', () => {
    expect(() => storeConfig({ ...r2, R2_ACCOUNT_ID: 'evil.example.com/x' })).toThrow(
      /not a Cloudflare account id/,
    );
    expect(() => storeConfig({ ...r2, R2_BUCKET: 'Bad_Bucket' })).toThrow(
      /not a valid bucket name/,
    );
  });

  it('takes a local endpoint over plain http on loopback only', () => {
    const local = storeConfig({
      ...r2,
      R2_ACCOUNT_ID: '',
      BACKUP_S3_ENDPOINT: 'http://127.0.0.1:9000',
      BACKUP_S3_REGION: 'us-east-1',
    });
    expect(local.endpoint.host).toBe('127.0.0.1:9000');
    expect(local.region).toBe('us-east-1');
    expect(() => storeConfig({ ...r2, BACKUP_S3_ENDPOINT: 'http://storage.example.com' })).toThrow(
      /plain http on a loopback host only/,
    );
    expect(() =>
      storeConfig({ ...r2, BACKUP_S3_ENDPOINT: 'https://u:p@storage.example.com' }),
    ).toThrow(/must not carry credentials/);
    expect(() =>
      storeConfig({ ...r2, BACKUP_S3_ENDPOINT: 'https://storage.example.com/x' }),
    ).toThrow(/origin only/);
  });
});

describe('parseListPage', () => {
  it('reads keys, sizes and the continuation token', () => {
    const page = parseListPage(
      '<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><IsTruncated>true</IsTruncated>' +
        '<Contents><Key>postgres/a&amp;b</Key><LastModified>2026-12-04T03:17:05.000Z</LastModified><Size>42</Size></Contents>' +
        '<Contents><Key>postgres/c</Key><LastModified>2026-12-04T03:17:06.000Z</LastModified><Size>0</Size></Contents>' +
        '<NextContinuationToken>tok&lt;1&gt;</NextContinuationToken></ListBucketResult>',
    );
    expect(page.objects).toEqual([
      { key: 'postgres/a&b', bytes: 42, lastModified: '2026-12-04T03:17:05.000Z' },
      { key: 'postgres/c', bytes: 0, lastModified: '2026-12-04T03:17:06.000Z' },
    ]);
    expect(page.next).toBe('tok<1>');
  });

  it('ends at the last page, and refuses a truncated page with no token', () => {
    expect(
      parseListPage('<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>'),
    ).toEqual({
      objects: [],
      next: undefined,
    });
    expect(() =>
      parseListPage('<ListBucketResult><IsTruncated>true</IsTruncated></ListBucketResult>'),
    ).toThrow(/no continuation token/);
  });
});

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2026-12-04T03:20:00Z');

function backup(stamp: string): StoredObject[] {
  const key = `postgres/ujira-${stamp}.dump.age`;
  return [
    { key, bytes: 1000, lastModified: '' },
    { key: `${key}.sha256`, bytes: 90, lastModified: '' },
  ];
}

describe('backupTime', () => {
  it('reads the time from a backup or checksum key, and nothing else', () => {
    expect(backupTime('postgres/ujira-20261204T031700Z.dump.age')).toBe(
      Date.parse('2026-12-04T03:17:00Z'),
    );
    expect(backupTime('postgres/ujira-20261204T031700Z.dump.age.sha256')).toBe(
      Date.parse('2026-12-04T03:17:00Z'),
    );
    expect(backupTime('postgres/notes.txt')).toBeUndefined();
    expect(backupTime('other/ujira-20261204T031700Z.dump.age')).toBeUndefined();
    expect(backupTime('postgres/ujira-20261399T031700Z.dump.age')).toBeUndefined();
  });

  it('reads keys under another folder only when told to', () => {
    const key = 'smoke-test/ujira-20261204T031700Z.dump.age';
    expect(backupTime(key)).toBeUndefined();
    expect(backupTime(key, 'smoke-test/')).toBe(Date.parse('2026-12-04T03:17:00Z'));
    expect(backupTime('postgres/ujira-20261204T031700Z.dump.age', 'smoke-test/')).toBeUndefined();
  });
});

describe('the folder of the backups', () => {
  const env = {
    R2_ACCOUNT_ID: '0123456789abcdef0123456789abcdef',
    R2_ACCESS_KEY_ID: 'id-not-secret',
    R2_SECRET_ACCESS_KEY: 'key-not-secret',
    R2_BUCKET: 'ujira-backups',
  };

  it('is postgres/ unless BACKUP_S3_PREFIX names one folder', () => {
    expect(storeConfig(env).prefix).toBe('postgres/');
    expect(storeConfig({ ...env, BACKUP_S3_PREFIX: 'smoke-test/' }).prefix).toBe('smoke-test/');
    for (const bad of ['smoke-test', 'a/b/', '../', '.*/', 'Upper/']) {
      expect(() => storeConfig({ ...env, BACKUP_S3_PREFIX: bad }), bad).toThrow(
        /BACKUP_S3_PREFIX must be one folder name/,
      );
    }
  });
});

describe('planPrune', () => {
  const objects = [
    ...backup('20261020T031700Z'),
    ...backup('20261103T031700Z'),
    // 30 days and 3 minutes before NOW, then 29 days.
    ...backup('20261104T031700Z'),
    ...backup('20261105T031700Z'),
    ...backup('20261204T031700Z'),
    { key: 'postgres/README', bytes: 10, lastModified: '' },
  ];
  const keep = 'postgres/ujira-20261204T031700Z.dump.age';

  it('deletes the backups and checksums taken more than 30 days ago, and leaves other names alone', () => {
    const plan = planPrune(objects, NOW, keep);
    expect(plan.remove).toEqual([
      'postgres/ujira-20261020T031700Z.dump.age',
      'postgres/ujira-20261020T031700Z.dump.age.sha256',
      'postgres/ujira-20261103T031700Z.dump.age',
      'postgres/ujira-20261103T031700Z.dump.age.sha256',
      'postgres/ujira-20261104T031700Z.dump.age',
      'postgres/ujira-20261104T031700Z.dump.age.sha256',
    ]);
    expect(plan.keep).toHaveLength(4);
    expect(plan.foreign).toEqual(['postgres/README']);
  });

  it('keeps a backup exactly 30 days old', () => {
    const plan = planPrune(
      [...backup('20261104T032000Z'), ...backup('20261204T031700Z')],
      NOW,
      keep,
    );
    expect(plan.remove).toEqual([]);
  });

  it('refuses unless the backup to keep is in the bucket and within the retention', () => {
    expect(() => planPrune(objects, NOW, 'postgres/ujira-20261203T031700Z.dump.age')).toThrow(
      /not in the bucket/,
    );
    expect(() => planPrune(objects, NOW, `${keep}.sha256`)).toThrow(/not a backup key/);
    expect(() => planPrune(objects, NOW + 40 * DAY, keep)).toThrow(/itself older than 30 days/);
  });
});

describe('latestBackup', () => {
  it('is the newest backup that has its checksum beside it', () => {
    const half = { key: 'postgres/ujira-20261205T031700Z.dump.age', bytes: 5, lastModified: '' };
    expect(latestBackup([...backup('20261203T031700Z'), ...backup('20261204T031700Z'), half])).toBe(
      'postgres/ujira-20261204T031700Z.dump.age',
    );
    expect(latestBackup([half])).toBeUndefined();
  });
});
