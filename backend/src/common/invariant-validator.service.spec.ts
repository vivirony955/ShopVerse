// Copyright 2026 Vivek Negi. Licensed under the Business Source License 1.1 (BSL).
// See LICENSE in the project root for license information.

import { OrderStatus } from '@prisma/client';
import { InvariantValidatorService } from './invariant-validator.service';
import { PrismaService } from '../prisma/prisma.service';
import { CronLockService } from './cron-lock.service';

/**
 * Regression guard for the I-2 validator: every order-status literal used in
 * raw SQL must be a real OrderStatus enum value. Postgres rejects the whole
 * query on an unknown enum literal (22P02), which silently disabled this
 * validator while the list contained 'PACKED'.
 */
describe('InvariantValidatorService — I-2 order-status literals', () => {
  const capturedSql: string[] = [];
  let service: InvariantValidatorService;

  beforeAll(async () => {
    const prisma = {
      $queryRaw: jest.fn((strings: TemplateStringsArray) => {
        capturedSql.push(strings.join('?'));
        return Promise.resolve([]);
      }),
    } as unknown as PrismaService;
    const cronLock = {
      runExclusive: jest.fn(
        (_key: string, _ttl: number, fn: () => Promise<number>) => fn(),
      ),
    } as unknown as CronLockService;

    service = new InvariantValidatorService(prisma, cronLock);
    await service.validateInventoryInvariants();
  });

  const statusLists = (): string[][] =>
    capturedSql.flatMap((sql) =>
      [...sql.matchAll(/"status"\s+IN\s*\(([^)]*)\)/gi)].map((m) =>
        m[1].split(',').map((s) => s.trim().replace(/^'|'$/g, '')),
      ),
    );

  it('runs without error and reports OK on an empty database', () => {
    expect(service.getHeartbeats().inventory).toMatchObject({
      lastStatus: 'OK',
      violationCount: 0,
    });
  });

  it('only uses status literals that exist in the OrderStatus enum', () => {
    const lists = statusLists();
    expect(lists.length).toBeGreaterThan(0);
    const valid = new Set<string>(Object.values(OrderStatus));
    for (const list of lists) {
      for (const status of list) {
        expect(valid).toContain(status);
      }
    }
  });

  it('counts exactly the reserve-holding statuses (pre-shipment + CANCELLING)', () => {
    for (const list of statusLists()) {
      expect([...list].sort()).toEqual(
        ['CANCELLING', 'CONFIRMED', 'PENDING', 'PROCESSING'].sort(),
      );
    }
  });
});
