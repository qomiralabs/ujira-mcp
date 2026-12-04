// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// Recipients, their sealed email and their payout methods against a real
// database, as the app writes them and the reader shows them.

import { randomBytes, randomUUID } from 'node:crypto';

import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';

import { createRecipientLabelProtector } from '../../keys/recipient-labels.js';
import { createSealer, SealError } from '../../keys/sealer.js';
import type { Database, ProjectContext } from '../database.js';
import {
  nonce,
  sealed,
  testAccount,
  testAccounts,
  TestAddressError,
  testContract,
  testHex32,
} from '../testing/accounts.js';
import { insertTenant } from '../testing/admin-tenants.js';
import { databaseAsServiceRoles, testRecipientLabels } from '../testing/databases.js';
import { createTestDatabase, type TestDatabase } from '../testing/harness.js';
import { mandates } from './mandates.js';
import { PageRequestError } from './page.js';
import { RecipientLabelKeysMissingError } from './recipient-labels.js';
import {
  isTrustedMethod,
  MAX_PAYOUT_METHODS_PER_RECIPIENT,
  PayoutMethodRefusedError,
  payoutMethodOf,
  payoutMethods,
  recipientPii,
  recipients,
  type NewWalletMethod,
  type Recipient,
} from './recipients.js';
import { RepositoryInputError } from './values.js';

const adminUrl = inject('dbAdminUrl');
const roleUrls = inject('dbRoleUrls');

let database: TestDatabase;
let admin: pg.Client;
let db: Database;
let tenant: ProjectContext;
let mandateId: string;
let otherMandateId: string;

async function codeOf(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
    return undefined;
  } catch (error) {
    return (error as { code?: string }).code;
  }
}

async function makeMandate(): Promise<string> {
  const mandate = await db.tenant(tenant).transaction(async (tx) =>
    mandates.create(
      tx,
      {
        name: 'Payroll',
        network: 'stellar:testnet',
        contractAddress: testContract(),
        asset: 'USDC',
        scale: 7,
        agent: { address: testAccount() },
        principalWallet: testAccount(),
      },
      testAccounts,
    ),
  );
  return mandate.id;
}

async function addRecipient(label: string, mandate = mandateId): Promise<Recipient> {
  return db
    .tenant(tenant)
    .transaction(async (tx) =>
      recipients.create(tx, { mandateId: mandate, label, recipientRef: testHex32() }),
    );
}

function wallet(recipientId: string, overrides: Partial<NewWalletMethod> = {}): NewWalletMethod {
  return {
    recipientId,
    destination: testAccount(),
    destinationCheck: { receivable: true },
    verified: false,
    addedBy: 'owner',
    ...overrides,
  };
}

async function count(table: string): Promise<number> {
  const counted = await admin.query<{ count: string }>(
    `select count(*)::text as count from ${table} where principal_id = $1`,
    [tenant.principalId],
  );
  return Number.parseInt(counted.rows[0]?.count ?? '0', 10);
}

beforeAll(async () => {
  database = await createTestDatabase(adminUrl, import.meta.url);
  admin = new pg.Client({ connectionString: database.url });
  await admin.connect();
  db = databaseAsServiceRoles(roleUrls, database, 3);
});

beforeEach(async () => {
  tenant = await insertTenant(admin, 'Acme');
  mandateId = await makeMandate();
  otherMandateId = await makeMandate();
});

afterAll(async () => {
  await db.close();
  await admin.end();
  await database.drop();
});

describe('recipients', () => {
  it('adds a recipient, reads it back, and finds it by label in any case', async () => {
    const recipientRef = testHex32();
    const ada = await db
      .tenant(tenant)
      .transaction(async (tx) => recipients.create(tx, { mandateId, label: 'Ada', recipientRef }));
    expect(ada).toEqual({
      id: expect.any(String) as string,
      projectId: tenant.projectId,
      mandateId,
      label: 'Ada',
      recipientRef,
      status: 'active',
      createdAt: expect.any(Date) as Date,
    });
    const stored = await admin.query<{ recipient_ref: Buffer }>(
      'select recipient_ref from ujira.recipients where id = $1',
      [ada.id],
    );
    expect(stored.rows[0]?.recipient_ref.equals(Buffer.from(recipientRef, 'hex'))).toBe(true);
    expect(await db.tenant(tenant).transaction(async (tx) => recipients.get(tx, ada.id))).toEqual(
      ada,
    );
    expect(
      await db
        .tenant(tenant)
        .transaction(async (tx) => recipients.findByLabel(tx, mandateId, 'aDA')),
    ).toEqual(ada);
    expect(
      await db
        .tenant(tenant)
        .transaction(async (tx) => recipients.findByLabel(tx, otherMandateId, 'Ada')),
    ).toBeUndefined();
  });

  it('keeps a label unique per mandate in any case, and lets another mandate use it', async () => {
    await addRecipient('Ada');
    expect(await codeOf(addRecipient('Ada'))).toBe('23505');
    expect(await codeOf(addRecipient('ADA'))).toBe('23505');
    await addRecipient('Ada', otherMandateId);
  });

  it('keeps a recipient ref unique per mandate', async () => {
    const recipientRef = testHex32();
    await db
      .tenant(tenant)
      .transaction(async (tx) => recipients.create(tx, { mandateId, label: 'Ada', recipientRef }));
    const again = db
      .tenant(tenant)
      .transaction(async (tx) => recipients.create(tx, { mandateId, label: 'Bo', recipientRef }));
    expect(await codeOf(again)).toBe('23505');
  });

  it('refuses a label with space around it or a control character, and a ref that is not hex', async () => {
    // The database sees only ciphertext now, so the repository holds the
    // rules the column check used to.
    for (const label of [' Ada', 'Ada\u0007', '', 'x'.repeat(101)]) {
      await expect(addRecipient(label)).rejects.toEqual(new RepositoryInputError('label'));
    }
    await expect(
      db
        .tenant(tenant)
        .transaction(async (tx) =>
          recipients.create(tx, { mandateId, label: 'Ada', recipientRef: 'zz' }),
        ),
    ).rejects.toEqual(new RepositoryInputError('recipientRef'));
    expect(await count('ujira.recipients')).toBe(0);
    // The bounds count characters, as the column check did, not bytes.
    expect((await addRecipient('x'.repeat(100))).label).toBe('x'.repeat(100));
    expect((await addRecipient('李'.repeat(100))).label).toBe('李'.repeat(100));
  });

  it('suspends and restores a recipient, and holds no status the machine does not know', async () => {
    const ada = await addRecipient('Ada');
    expect(
      await db
        .tenant(tenant)
        .transaction(async (tx) => recipients.setStatus(tx, ada.id, 'suspended')),
    ).toBe(true);
    expect(
      (await db.tenant(tenant).transaction(async (tx) => recipients.get(tx, ada.id)))?.status,
    ).toBe('suspended');
    expect(
      await db.tenant(tenant).transaction(async (tx) => recipients.setStatus(tx, ada.id, 'active')),
    ).toBe(true);
    const erased = db
      .tenant(tenant)
      .transaction(async (tx) =>
        tx
          .updateTable('ujira.recipients')
          .set({ status: 'erased' })
          .where('id', '=', ada.id)
          .execute(),
      );
    expect(await codeOf(erased)).toBe('UJ004');
  });

  it('lists one mandate recipients in pages', async () => {
    const made = [await addRecipient('A'), await addRecipient('B'), await addRecipient('C')];
    await addRecipient('Elsewhere', otherMandateId);
    const ids = made.map((recipient) => recipient.id).sort();
    const first = await db
      .tenant(tenant)
      .transaction(async (tx) => recipients.list(tx, mandateId, { limit: 2 }));
    expect(first.items.map((recipient) => recipient.id)).toEqual(ids.slice(0, 2));
    const rest = await db
      .tenant(tenant)
      .transaction(async (tx) =>
        recipients.list(tx, mandateId, { limit: 2, after: first.next ?? '' }),
      );
    expect(rest.items.map((recipient) => recipient.id)).toEqual(ids.slice(2));
    expect(rest.next).toBeNull();
  });

  it('lists every recipient of the project, whichever mandate, in pages', async () => {
    const made = [
      await addRecipient('A'),
      await addRecipient('B', otherMandateId),
      await addRecipient('C'),
    ];
    const ids = made.map((recipient) => recipient.id).sort();
    const first = await db
      .tenant(tenant)
      .transaction(async (tx) => recipients.listInProject(tx, { limit: 2 }));
    expect(first.items.map((recipient) => recipient.id)).toEqual(ids.slice(0, 2));
    const rest = await db
      .tenant(tenant)
      .transaction(async (tx) =>
        recipients.listInProject(tx, { limit: 2, after: first.next ?? '' }),
      );
    expect(rest.items.map((recipient) => recipient.id)).toEqual(ids.slice(2));
    expect(rest.next).toBeNull();
  });

  it('never lets the app move a recipient to another mandate or ref', async () => {
    const ada = await addRecipient('Ada');
    const moved = db
      .tenant(tenant)
      .transaction(async (tx) =>
        tx
          .updateTable('ujira.recipients')
          .set({ mandate_id: otherMandateId })
          .where('id', '=', ada.id)
          .execute(),
      );
    expect(await codeOf(moved)).toBe('42501');
  });
});

describe('sealed labels', () => {
  interface StoredLabel {
    label: string | null;
    label_ciphertext: Buffer | null;
    label_nonce: Buffer | null;
    label_hash: Buffer | null;
    label_key_version: string | null;
  }

  async function stored(id: string): Promise<StoredLabel | undefined> {
    const found = await admin.query<StoredLabel>(
      `select label, label_ciphertext, label_nonce, label_hash, label_key_version::text as label_key_version
         from ujira.recipients where id = $1`,
      [id],
    );
    return found.rows[0];
  }

  // A row as the release before sealed labels wrote it.
  async function plainRow(label: string, mandate = mandateId, owner = tenant): Promise<string> {
    const made = await admin.query<{ id: string }>(
      `insert into ujira.recipients (principal_id, project_id, mandate_id, label, recipient_ref)
       values ($1, $2, $3, $4, $5) returning id`,
      [owner.principalId, owner.projectId, mandate, label, Buffer.from(testHex32(), 'hex')],
    );
    const id = made.rows[0]?.id;
    if (id === undefined) throw new Error('no row');
    return id;
  }

  it('keeps no plain label in the database, and reads the sealed one back as written', async () => {
    const ada = await addRecipient('Wanjiru Kamau');
    const row = await stored(ada.id);
    expect(row?.label).toBeNull();
    expect(row?.label_nonce).toHaveLength(12);
    expect(row?.label_hash).toHaveLength(32);
    expect(row?.label_key_version).toBe('1');
    const bytes = row?.label_ciphertext ?? Buffer.alloc(0);
    expect(bytes.length).toBeGreaterThan(16);
    for (const encoding of ['utf8', 'latin1', 'hex', 'base64'] as const) {
      expect(bytes.toString(encoding).toLowerCase()).not.toContain('wanjiru');
    }
    // Nothing else in the row spells it either.
    const whole = await admin.query<{ text: string }>(
      'select r::text as text from ujira.recipients as r where id = $1',
      [ada.id],
    );
    expect(whole.rows[0]?.text.toLowerCase()).not.toContain('wanjiru');
    const read = await db.tenant(tenant).transaction(async (tx) => recipients.get(tx, ada.id));
    expect(read?.label).toBe('Wanjiru Kamau');
  });

  it('finds a label by its hash in any case, and keeps it unique per mandate through the hash', async () => {
    const ada = await addRecipient('Ada Lovelace');
    expect(
      (
        await db
          .tenant(tenant)
          .transaction(async (tx) => recipients.findByLabel(tx, mandateId, 'ada lovelace'))
      )?.id,
    ).toBe(ada.id);
    expect(
      (
        await db
          .tenant(tenant)
          .transaction(async (tx) =>
            recipients.findByLabel(tx, mandateId.toUpperCase(), 'ADA LOVELACE'),
          )
      )?.id,
    ).toBe(ada.id);
    const taken = addRecipient('ADA LOVELACE');
    await expect(taken).rejects.toMatchObject({
      code: '23505',
      constraint: 'recipients_label_hash_per_mandate',
    });
  });

  it('reads and finds a row from before labels were sealed by its plain label', async () => {
    const id = await plainRow('Kofi');
    const found = await db
      .tenant(tenant)
      .transaction(async (tx) => recipients.findByLabel(tx, mandateId, 'KOFI'));
    expect(found?.id).toBe(id);
    expect(found?.label).toBe('Kofi');
    const listed = await db
      .tenant(tenant)
      .transaction(async (tx) => recipients.list(tx, mandateId, { limit: 10 }));
    expect(listed.items.map((r) => r.label)).toEqual(['Kofi']);
  });

  it('gives the same label in two tenants different hashes, and one tenant never finds the other', async () => {
    const other = await insertTenant(admin, 'Globex');
    const theirMandate = await db.tenant(other).transaction(async (tx) =>
      mandates.create(
        tx,
        {
          name: 'Payroll',
          network: 'stellar:testnet',
          contractAddress: testContract(),
          asset: 'USDC',
          scale: 7,
          agent: { address: testAccount() },
          principalWallet: testAccount(),
        },
        testAccounts,
      ),
    );
    const mine = await addRecipient('Ada');
    const theirs = await db.tenant(other).transaction(async (tx) =>
      recipients.create(tx, {
        mandateId: theirMandate.id,
        label: 'Ada',
        recipientRef: testHex32(),
      }),
    );
    const myHash = (await stored(mine.id))?.label_hash;
    const theirHash = (await stored(theirs.id))?.label_hash;
    expect(myHash).toHaveLength(32);
    expect(theirHash).toHaveLength(32);
    expect(myHash?.equals(theirHash ?? Buffer.alloc(0))).toBe(false);
    // What this project's key makes of the name, even pointed at the other
    // project's mandate, is not what the other project stored.
    for (const hash of testRecipientLabels.lookupHashes(
      { ...tenant, mandateId: theirMandate.id },
      'Ada',
    )) {
      expect(hash.hash.equals(theirHash ?? Buffer.alloc(0))).toBe(false);
    }
    expect(
      await db
        .tenant(tenant)
        .transaction(async (tx) => recipients.findByLabel(tx, theirMandate.id, 'Ada')),
    ).toBeUndefined();
    // And a sealed label moved onto the other tenant's row does not open there.
    const sealedRow = await stored(mine.id);
    await admin.query(
      'update ujira.recipients set label_ciphertext = $2, label_nonce = $3 where id = $1',
      [theirs.id, sealedRow?.label_ciphertext, sealedRow?.label_nonce],
    );
    await expect(
      db.tenant(other).transaction(async (tx) => recipients.get(tx, theirs.id)),
    ).rejects.toThrow(SealError);
  });

  it('finds a label hashed under the previous key while a rotation runs', async () => {
    const sealer = createSealer(randomBytes(32).toString('base64'));
    const first = { version: 1, key: randomBytes(32) };
    const second = { version: 2, key: randomBytes(32) };
    const before = databaseAsServiceRoles(roleUrls, database, 2, {
      recipientLabels: createRecipientLabelProtector({ sealer, current: first }),
    });
    const during = databaseAsServiceRoles(roleUrls, database, 2, {
      recipientLabels: createRecipientLabelProtector({ sealer, current: second, previous: first }),
    });
    try {
      const ada = await before
        .tenant(tenant)
        .transaction(async (tx) =>
          recipients.create(tx, { mandateId, label: 'Ada', recipientRef: testHex32() }),
        );
      const found = await during
        .tenant(tenant)
        .transaction(async (tx) => recipients.findByLabel(tx, mandateId, 'ada'));
      expect(found?.id).toBe(ada.id);
      const bo = await during
        .tenant(tenant)
        .transaction(async (tx) =>
          recipients.create(tx, { mandateId, label: 'Bo', recipientRef: testHex32() }),
        );
      expect((await stored(bo.id))?.label_key_version).toBe('2');
    } finally {
      await before.close();
      await during.close();
    }
  });

  it('refuses to read or write a label on a database opened without the keys', async () => {
    const ada = await addRecipient('Ada');
    const keyless = databaseAsServiceRoles(roleUrls, database, 1, {});
    try {
      await expect(
        keyless.tenant(tenant).transaction(async (tx) => recipients.get(tx, ada.id)),
      ).rejects.toThrow(RecipientLabelKeysMissingError);
      await expect(
        keyless
          .tenant(tenant)
          .transaction(async (tx) =>
            recipients.create(tx, { mandateId, label: 'Bo', recipientRef: testHex32() }),
          ),
      ).rejects.toThrow(RecipientLabelKeysMissingError);
    } finally {
      await keyless.close();
    }
  });
});

describe('recipient email', () => {
  it('keeps one sealed email per recipient and replaces it', async () => {
    const ada = await addRecipient('Ada');
    expect(
      await db.tenant(tenant).transaction(async (tx) => recipientPii.email(tx, ada.id)),
    ).toBeUndefined();
    await db
      .tenant(tenant)
      .transaction(async (tx) =>
        recipientPii.setEmail(tx, ada.id, { ciphertext: sealed(1), nonce: nonce(2) }),
      );
    await db
      .tenant(tenant)
      .transaction(async (tx) =>
        recipientPii.setEmail(tx, ada.id, { ciphertext: sealed(3, 40), nonce: nonce(4) }),
      );
    expect(
      await db.tenant(tenant).transaction(async (tx) => recipientPii.email(tx, ada.id)),
    ).toEqual({ ciphertext: sealed(3, 40), nonce: nonce(4) });
    expect(await count('ujira.recipient_pii')).toBe(1);
  });

  it('is out of the reader reach', async () => {
    const ada = await addRecipient('Ada');
    expect(
      await codeOf(
        db.principal(tenant, 'reader').transaction(async (tx) => recipientPii.email(tx, ada.id)),
      ),
    ).toBe('42501');
  });

  it('refuses a nonce that is not 12 bytes', async () => {
    const ada = await addRecipient('Ada');
    const written = db
      .tenant(tenant)
      .transaction(async (tx) =>
        recipientPii.setEmail(tx, ada.id, { ciphertext: sealed(1), nonce: Buffer.alloc(8) }),
      );
    expect(await codeOf(written)).toBe('23514');
  });
});

describe('payout methods', () => {
  it('stores the address the adapter returns, and records the proof once', async () => {
    const ada = await addRecipient('Ada');
    const destination = testAccount();
    const method = await db
      .tenant(tenant)
      .transaction(async (tx) =>
        payoutMethods.addWallet(
          tx,
          wallet(ada.id, { destination: `\t${destination} ` }),
          testAccounts,
        ),
      );
    expect(method).toEqual({
      id: expect.any(String) as string,
      projectId: tenant.projectId,
      recipientId: ada.id,
      method: 'stellar_wallet',
      destination,
      verifiedAt: null,
      addedBy: 'owner',
      destinationStatus: 'receivable',
      checkedAt: expect.any(Date) as Date,
      createdAt: expect.any(Date) as Date,
    });
    expect(
      await db.tenant(tenant).transaction(async (tx) => payoutMethods.markVerified(tx, method.id)),
    ).toBe(true);
    const proven = await db
      .tenant(tenant)
      .transaction(async (tx) => payoutMethods.get(tx, method.id));
    expect(proven?.verifiedAt).toBeInstanceOf(Date);
    expect(
      await db.tenant(tenant).transaction(async (tx) => payoutMethods.markVerified(tx, method.id)),
    ).toBe(false);

    for (const verifiedAt of [null, new Date('2020-01-01T00:00:00Z')]) {
      const rewritten = db
        .tenant(tenant)
        .transaction(async (tx) =>
          tx
            .updateTable('ujira.payout_methods')
            .set({ verified_at: verifiedAt })
            .where('id', '=', method.id)
            .execute(),
        );
      expect(await codeOf(rewritten)).toBe('UJ006');
    }
  });

  it('records who added a method, which the app can never rewrite', async () => {
    const ada = await addRecipient('Ada');
    const saved = await db
      .tenant(tenant)
      .transaction(async (tx) =>
        payoutMethods.addWallet(tx, wallet(ada.id, { addedBy: 'recipient' }), testAccounts),
      );
    expect(saved.addedBy).toBe('recipient');
    expect(
      (await db.tenant(tenant).transaction(async (tx) => payoutMethods.get(tx, saved.id)))?.addedBy,
    ).toBe('recipient');
    const promoted = db
      .tenant(tenant)
      .transaction(async (tx) =>
        tx
          .updateTable('ujira.payout_methods')
          .set({ added_by: 'owner' })
          .where('id', '=', saved.id)
          .execute(),
      );
    expect(await codeOf(promoted)).toBe('42501');
    const unknown = db.tenant(tenant).transaction(async (tx) =>
      tx
        .insertInto('ujira.payout_methods')
        .values({
          principal_id: tenant.principalId,
          project_id: tenant.projectId,
          recipient_id: ada.id,
          method: 'stellar_wallet',
          destination_address: testAccount(),
          added_by: 'agent',
        })
        .execute(),
    );
    expect(await codeOf(unknown)).toBe('23514');
  });

  it('takes a row written without a source as the recipient, never the owner', async () => {
    const ada = await addRecipient('Ada');
    await db.tenant(tenant).transaction(async (tx) =>
      tx
        .insertInto('ujira.payout_methods')
        .values({
          principal_id: tenant.principalId,
          project_id: tenant.projectId,
          recipient_id: ada.id,
          method: 'stellar_wallet',
          destination_address: testAccount(),
        })
        .execute(),
    );
    const [method] = await db
      .tenant(tenant)
      .transaction(async (tx) => payoutMethods.forRecipients(tx, [ada.id]));
    expect(method?.addedBy).toBe('recipient');
    expect(method === undefined ? undefined : isTrustedMethod(method)).toBe(false);
  });

  it('holds a recipient to five methods, and leaves the others alone', async () => {
    expect(MAX_PAYOUT_METHODS_PER_RECIPIENT).toBe(5);
    const ada = await addRecipient('Ada');
    const bo = await addRecipient('Bo');
    for (let index = 0; index < MAX_PAYOUT_METHODS_PER_RECIPIENT; index += 1) {
      await db
        .tenant(tenant)
        .transaction(async (tx) =>
          payoutMethods.addWallet(tx, wallet(ada.id, { addedBy: 'recipient' }), testAccounts),
        );
    }
    const sixth = db
      .tenant(tenant)
      .transaction(async (tx) => payoutMethods.addWallet(tx, wallet(ada.id), testAccounts));
    await expect(sixth).rejects.toBeInstanceOf(PayoutMethodRefusedError);
    await expect(sixth).rejects.toMatchObject({
      code: 'METHOD_LIMIT_REACHED',
      cause: { code: 'UJ013' },
    });
    // Under the repository too: the database counts, whoever writes.
    const raw = db.tenant(tenant).transaction(async (tx) =>
      tx
        .insertInto('ujira.payout_methods')
        .values({
          principal_id: tenant.principalId,
          project_id: tenant.projectId,
          recipient_id: ada.id,
          method: 'stellar_wallet',
          destination_address: testAccount(),
        })
        .execute(),
    );
    expect(await codeOf(raw)).toBe('UJ013');
    await db
      .tenant(tenant)
      .transaction(async (tx) => payoutMethods.addWallet(tx, wallet(bo.id), testAccounts));
    expect(await count('ujira.payout_methods')).toBe(MAX_PAYOUT_METHODS_PER_RECIPIENT + 1);
  });

  it('counts saves that race one after another, so none slips past the cap', async () => {
    const ada = await addRecipient('Ada');
    const results = await Promise.allSettled(
      Array.from({ length: MAX_PAYOUT_METHODS_PER_RECIPIENT + 3 }, () =>
        db
          .tenant(tenant)
          .transaction(async (tx) =>
            payoutMethods.addWallet(tx, wallet(ada.id, { addedBy: 'recipient' }), testAccounts),
          ),
      ),
    );
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(
      MAX_PAYOUT_METHODS_PER_RECIPIENT,
    );
    for (const result of results) {
      if (result.status === 'rejected') {
        expect(result.reason).toBeInstanceOf(PayoutMethodRefusedError);
        expect(result.reason).toMatchObject({ code: 'METHOD_LIMIT_REACHED' });
      }
    }
    expect(await count('ujira.payout_methods')).toBe(MAX_PAYOUT_METHODS_PER_RECIPIENT);
  });

  it('pays the oldest method that was proven or that the owner added, and never an unproven one', async () => {
    const ada = await addRecipient('Ada');
    const add = (overrides: Partial<NewWalletMethod>) =>
      db
        .tenant(tenant)
        .transaction(async (tx) =>
          payoutMethods.addWallet(tx, wallet(ada.id, overrides), testAccounts),
        );
    const unproven = await add({ addedBy: 'recipient' });
    const methods = async () =>
      db.tenant(tenant).transaction(async (tx) => payoutMethods.forRecipients(tx, [ada.id]));
    expect(payoutMethodOf(await methods())).toBeUndefined();
    const owners = await add({ addedBy: 'owner' });
    expect(payoutMethodOf(await methods())?.id).toBe(owners.id);
    // Proving the older one makes it the one paid, as the oldest trusted.
    await db.tenant(tenant).transaction(async (tx) => payoutMethods.markVerified(tx, unproven.id));
    expect(payoutMethodOf(await methods())?.id).toBe(unproven.id);
  });

  it('adds a wallet already proven', async () => {
    const ada = await addRecipient('Ada');
    const method = await db
      .tenant(tenant)
      .transaction(async (tx) =>
        payoutMethods.addWallet(tx, wallet(ada.id, { verified: true }), testAccounts),
      );
    expect(method.verifiedAt).toBeInstanceOf(Date);
  });

  it('refuses a destination that needs a memo, and writes nothing', async () => {
    const ada = await addRecipient('Ada');
    const refused = db
      .tenant(tenant)
      .transaction(async (tx) =>
        payoutMethods.addWallet(
          tx,
          wallet(ada.id, { destinationCheck: { receivable: false, reason: 'NEEDS_MEMO' } }),
          testAccounts,
        ),
      );
    await expect(refused).rejects.toEqual(new PayoutMethodRefusedError('DESTINATION_NEEDS_MEMO'));
    await expect(refused).rejects.toHaveProperty('code', 'DESTINATION_NEEDS_MEMO');
    expect(await count('ujira.payout_methods')).toBe(0);
  });

  it('keeps a destination that has no account or trustline yet', async () => {
    const ada = await addRecipient('Ada');
    const statuses: string[] = [];
    for (const reason of ['NO_ACCOUNT', 'NO_TRUSTLINE'] as const) {
      const method = await db
        .tenant(tenant)
        .transaction(async (tx) =>
          payoutMethods.addWallet(
            tx,
            wallet(ada.id, { destinationCheck: { receivable: false, reason } }),
            testAccounts,
          ),
        );
      statuses.push(method.destinationStatus);
    }
    expect(statuses).toEqual(['no_account', 'no_trustline']);
    expect(await count('ujira.payout_methods')).toBe(2);
  });

  it('records what the chain says about a destination later, and nothing else', async () => {
    const ada = await addRecipient('Ada');
    const method = await db
      .tenant(tenant)
      .transaction(async (tx) =>
        payoutMethods.addWallet(
          tx,
          wallet(ada.id, { destinationCheck: { receivable: false, reason: 'NO_TRUSTLINE' } }),
          testAccounts,
        ),
      );
    const before = method.checkedAt;
    expect(
      await db
        .tenant(tenant)
        .transaction(async (tx) => payoutMethods.recordCheck(tx, method.id, { receivable: true })),
    ).toBe(true);
    const fixed = await db
      .tenant(tenant)
      .transaction(async (tx) => payoutMethods.get(tx, method.id));
    expect(fixed?.destinationStatus).toBe('receivable');
    expect(fixed?.checkedAt?.getTime()).toBeGreaterThanOrEqual(before?.getTime() ?? 0);
    expect(fixed?.destination).toBe(method.destination);
    expect(
      await db
        .tenant(tenant)
        .transaction(async (tx) =>
          payoutMethods.recordCheck(tx, randomUUID(), { receivable: false, reason: 'NO_ACCOUNT' }),
        ),
    ).toBe(false);
  });

  it('refuses a destination status the column does not know, and a check without a time', async () => {
    const ada = await addRecipient('Ada');
    const method = await db
      .tenant(tenant)
      .transaction(async (tx) => payoutMethods.addWallet(tx, wallet(ada.id), testAccounts));
    for (const set of [
      { destination_status: 'needs_memo' },
      { destination_checked_at: null },
      { destination_status: 'unchecked' },
    ]) {
      const refused = db
        .tenant(tenant)
        .transaction(async (tx) =>
          tx.updateTable('ujira.payout_methods').set(set).where('id', '=', method.id).execute(),
        );
      expect(await codeOf(refused)).toBe('23514');
    }
  });

  it('reads the methods of a page of recipients in one call, oldest first', async () => {
    const ada = await addRecipient('Ada');
    const bo = await addRecipient('Bo');
    const cy = await addRecipient('Cy');
    const made: string[] = [];
    for (const id of [ada.id, bo.id, ada.id]) {
      const method = await db
        .tenant(tenant)
        .transaction(async (tx) => payoutMethods.addWallet(tx, wallet(id), testAccounts));
      made.push(method.id);
    }
    const found = await db
      .tenant(tenant)
      .transaction(async (tx) => payoutMethods.forRecipients(tx, [ada.id, bo.id, cy.id]));
    expect(found.map((method) => method.id)).toEqual(made);
    expect(
      await db.tenant(tenant).transaction(async (tx) => payoutMethods.forRecipients(tx, [])),
    ).toEqual([]);
    const tooMany = Array.from({ length: 101 }, () => randomUUID());
    await expect(
      db.tenant(tenant).transaction(async (tx) => payoutMethods.forRecipients(tx, tooMany)),
    ).rejects.toBeInstanceOf(PageRequestError);
  });

  it('refuses an address the adapter refuses, before any row is written', async () => {
    const ada = await addRecipient('Ada');
    const refused = db
      .tenant(tenant)
      .transaction(async (tx) =>
        payoutMethods.addWallet(tx, wallet(ada.id, { destination: testContract() }), testAccounts),
      );
    await expect(refused).rejects.toBeInstanceOf(TestAddressError);
    expect(await count('ujira.payout_methods')).toBe(0);
  });

  it('keeps a destination unique per recipient and method', async () => {
    const ada = await addRecipient('Ada');
    const bo = await addRecipient('Bo');
    const destination = testAccount();
    await db
      .tenant(tenant)
      .transaction(async (tx) =>
        payoutMethods.addWallet(tx, wallet(ada.id, { destination }), testAccounts),
      );
    const again = db
      .tenant(tenant)
      .transaction(async (tx) =>
        payoutMethods.addWallet(
          tx,
          wallet(ada.id, { destination: ` ${destination}` }),
          testAccounts,
        ),
      );
    expect(await codeOf(again)).toBe('23505');
    // Two people may share a wallet; each is paid as themselves.
    await db
      .tenant(tenant)
      .transaction(async (tx) =>
        payoutMethods.addWallet(tx, wallet(bo.id, { destination }), testAccounts),
      );
  });

  it('holds only the wallet method until a partner rail adds its own', async () => {
    const ada = await addRecipient('Ada');
    const partner = db.tenant(tenant).transaction(async (tx) =>
      tx
        .insertInto('ujira.payout_methods')
        .values({
          principal_id: tenant.principalId,
          project_id: tenant.projectId,
          recipient_id: ada.id,
          method: 'mobile_money',
          destination_address: 'ref123',
        })
        .execute(),
    );
    expect(await codeOf(partner)).toBe('23514');
  });

  it('lists one recipient methods in pages, and never moves a destination', async () => {
    const ada = await addRecipient('Ada');
    const bo = await addRecipient('Bo');
    const made = [];
    for (let index = 0; index < 3; index += 1) {
      made.push(
        await db
          .tenant(tenant)
          .transaction(async (tx) => payoutMethods.addWallet(tx, wallet(ada.id), testAccounts)),
      );
    }
    await db
      .tenant(tenant)
      .transaction(async (tx) => payoutMethods.addWallet(tx, wallet(bo.id), testAccounts));
    const ids = made.map((method) => method.id).sort();
    const first = await db
      .tenant(tenant)
      .transaction(async (tx) => payoutMethods.list(tx, ada.id, { limit: 2 }));
    expect(first.items.map((method) => method.id)).toEqual(ids.slice(0, 2));
    const rest = await db
      .tenant(tenant)
      .transaction(async (tx) =>
        payoutMethods.list(tx, ada.id, { limit: 2, after: first.next ?? '' }),
      );
    expect(rest.items.map((method) => method.id)).toEqual(ids.slice(2));
    expect(rest.next).toBeNull();

    const target = made[0];
    if (target === undefined) throw new Error('no method made');
    const moved = db
      .tenant(tenant)
      .transaction(async (tx) =>
        tx
          .updateTable('ujira.payout_methods')
          .set({ destination_address: testAccount() })
          .where('id', '=', target.id)
          .execute(),
      );
    expect(await codeOf(moved)).toBe('42501');
  });
});
