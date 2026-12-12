// Copyright 2026 Vivek Negi. Licensed under the Business Source License 1.1 (BSL).
// See LICENSE in the project root for license information.

// ─── Stripe mock — must be at file top (Jest hoists jest.mock calls) ──────────
jest.mock('stripe', () => ({
  // Provide __esModule so TypeScript's `import Stripe from 'stripe'` resolves to .default
  __esModule: true,
  default: jest.fn(),
}));

import { Test, TestingModule } from '@nestjs/testing';
import { NotFoundException, BadRequestException } from '@nestjs/common';
import Stripe from 'stripe';
import { PaymentsService } from './payments.service';
import { PrismaService } from '../prisma/prisma.service';
import { EmailService } from '../email/email.service';
import { WebhooksService } from '../webhooks/webhooks.service';
import { WalletService } from '../wallet/wallet.service';
import { InvoicesService } from '../invoices/invoices.service';
import { LoyaltyService } from '../loyalty/loyalty.service';
import { EventBus } from '../common/event-bus.service';
import { HookRunner } from '../common/hook-runner.service';
import { PluginStrategyRegistry } from '../common/plugin-strategy.registry';
import { InventoryService } from '../inventory/inventory.service';
import { createPrismaMock, MockPrisma } from '../test-utils/prisma.mock';

describe('PaymentsService', () => {
  let service: PaymentsService;
  let prisma: MockPrisma;
  let mockStripeInstance: {
    paymentIntents: {
      create: jest.Mock;
      retrieve: jest.Mock;
      cancel: jest.Mock;
    };
    webhooks: { constructEvent: jest.Mock };
    refunds: { create: jest.Mock };
  };

  const mockEmailService = {
    sendOrderConfirmation: jest.fn().mockResolvedValue(undefined),
  };
  const mockWebhooksService = {
    dispatch: jest.fn().mockResolvedValue(undefined),
  };
  const mockWalletService = {
    credit: jest.fn().mockResolvedValue(undefined),
    debit: jest.fn().mockResolvedValue(undefined),
  };
  const mockInvoicesService = {
    createInvoiceRecord: jest.fn().mockResolvedValue(undefined),
  };
  const mockLoyaltyService = { clawbackPoints: jest.fn().mockResolvedValue(0) };
  const mockEventBus = { publish: jest.fn().mockResolvedValue(undefined) };
  // No-handler stub — `handlerCount` returns 0 so the payment.afterCapture
  // site takes the fast path and never invokes `runSync` in unit tests.
  const mockHookRunner = {
    handlerCount: jest.fn().mockReturnValue(0),
    runSync: jest
      .fn()
      .mockResolvedValue({ rejected: false, rejectReason: null, outcomes: [] }),
  };
  // No gateway plugin registered → payments take the kernel Stripe path.
  const mockStrategies = {
    getSingle: jest.fn().mockReturnValue(null),
  };
  const mockInventoryService = {
    release: jest.fn().mockResolvedValue(undefined),
  };

  beforeEach(async () => {
    process.env.STRIPE_SECRET_KEY = 'sk_test_mock';
    process.env.STRIPE_WEBHOOK_SECRET = 'whsec_mock';
    // Create a fresh Stripe-instance mock for each test
    mockStripeInstance = {
      paymentIntents: {
        create: jest.fn(),
        retrieve: jest.fn(),
        cancel: jest.fn(),
      },
      webhooks: { constructEvent: jest.fn() },
      refunds: { create: jest.fn() },
    };
    (Stripe as unknown as jest.Mock).mockImplementation(
      () => mockStripeInstance,
    );

    prisma = createPrismaMock();
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PaymentsService,
        { provide: PrismaService, useValue: prisma },
        { provide: EmailService, useValue: mockEmailService },
        { provide: WebhooksService, useValue: mockWebhooksService },
        { provide: WalletService, useValue: mockWalletService },
        { provide: InvoicesService, useValue: mockInvoicesService },
        { provide: LoyaltyService, useValue: mockLoyaltyService },
        { provide: EventBus, useValue: mockEventBus },
        { provide: HookRunner, useValue: mockHookRunner },
        { provide: PluginStrategyRegistry, useValue: mockStrategies },
        { provide: InventoryService, useValue: mockInventoryService },
      ],
    }).compile();

    service = module.get<PaymentsService>(PaymentsService);
  });

  afterEach(() => jest.clearAllMocks());

  it('should be defined', () => expect(service).toBeDefined());

  // ─── createPaymentIntent ──────────────────────────────────────────────────────

  describe('createPaymentIntent', () => {
    const order = {
      id: 1,
      userId: 1,
      total: 1500,
      currency: 'INR',
      paymentStatus: 'UNPAID',
    };

    it('creates a Stripe PaymentIntent and updates the order', async () => {
      prisma.order.findFirst.mockResolvedValue(order);
      mockStripeInstance.paymentIntents.create.mockResolvedValue({
        id: 'pi_test123',
        client_secret: 'cs_test_secret',
      });
      prisma.order.update.mockResolvedValue({
        ...order,
        paymentId: 'pi_test123',
      });

      const result = await service.createPaymentIntent(1, 1);
      expect(result).toEqual({ clientSecret: 'cs_test_secret', amount: 1500 });
      expect(mockStripeInstance.paymentIntents.create).toHaveBeenCalledWith(
        expect.objectContaining({ amount: 150000, currency: 'inr' }),
        expect.objectContaining({ idempotencyKey: 'order:1' }),
      );
      expect(prisma.order.update).toHaveBeenCalledWith({
        where: { id: 1 },
        data: { paymentId: 'pi_test123' },
      });
    });

    it('uses provided currency', async () => {
      prisma.order.findFirst.mockResolvedValue(order);
      mockStripeInstance.paymentIntents.create.mockResolvedValue({
        id: 'pi_2',
        client_secret: 'cs_2',
      });
      prisma.order.update.mockResolvedValue({});

      await service.createPaymentIntent(1, 1, 'usd');
      expect(mockStripeInstance.paymentIntents.create).toHaveBeenCalledWith(
        expect.objectContaining({ currency: 'usd' }),
        expect.any(Object),
      );
    });

    it('throws NotFoundException when order not found or not owned', async () => {
      prisma.order.findFirst.mockResolvedValue(null);
      await expect(service.createPaymentIntent(1, 99)).rejects.toThrow(
        NotFoundException,
      );
    });

    it('throws BadRequestException when order already paid', async () => {
      prisma.order.findFirst.mockResolvedValue({
        ...order,
        paymentStatus: 'PAID',
      });
      await expect(service.createPaymentIntent(1, 1)).rejects.toThrow(
        BadRequestException,
      );
    });
  });

  // ─── handleWebhook ────────────────────────────────────────────────────────────

  describe('handleWebhook', () => {
    const rawBody = Buffer.from('{"type":"test"}');
    const signature = 'whsec_test_sig';

    it('returns { received: true } for any handled event', async () => {
      mockStripeInstance.webhooks.constructEvent.mockReturnValue({
        type: 'payment_intent.succeeded',
        data: { object: { metadata: { orderId: '1' } } },
      });
      prisma.order.update.mockResolvedValue({});
      const result = await service.handleWebhook(rawBody, signature);
      expect(result).toEqual({ received: true });
    });

    it('confirms order on payment_intent.succeeded', async () => {
      const pi = { id: 'pi_abc', amount: 50000, metadata: { orderId: '5' } };
      mockStripeInstance.webhooks.constructEvent.mockReturnValue({
        type: 'payment_intent.succeeded',
        data: { object: pi },
      });
      prisma.order.findUnique.mockResolvedValue({
        id: 5,
        total: 500,
        paymentStatus: 'UNPAID',
        user: { id: 1, email: 'a@b.com', firstName: 'Alice' },
        items: [],
      });
      prisma.paymentReconciliation.create.mockResolvedValue({});
      prisma.order.update.mockResolvedValue({});
      prisma.trackingEvent.create.mockResolvedValue({});

      await service.handleWebhook(rawBody, signature);
      expect(prisma.order.update).toHaveBeenCalledWith(
        expect.objectContaining({
          // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
          data: expect.objectContaining({
            paymentStatus: 'PAID',
            status: 'CONFIRMED',
          }),
        }),
      );
    });

    it('marks order UNPAID on payment_intent.payment_failed', async () => {
      mockStripeInstance.webhooks.constructEvent.mockReturnValue({
        type: 'payment_intent.payment_failed',
        data: { object: { metadata: { orderId: '5' } } },
      });
      prisma.order.update.mockResolvedValue({});
      await service.handleWebhook(rawBody, signature);
      expect(prisma.order.update).toHaveBeenCalledWith({
        where: { id: 5 },
        data: { paymentStatus: 'UNPAID' },
      });
    });

    it('marks order REFUNDED on charge.refunded', async () => {
      mockStripeInstance.webhooks.constructEvent.mockReturnValue({
        type: 'charge.refunded',
        data: { object: { payment_intent: 'pi_test123' } },
      });
      prisma.order.findMany.mockResolvedValue([
        { id: 5, paymentStatus: 'PAID' },
      ]);
      prisma.order.updateMany.mockResolvedValue({ count: 1 });
      prisma.orderItem.findMany.mockResolvedValue([]);
      prisma.paymentReconciliation.updateMany.mockResolvedValue({ count: 1 });
      await service.handleWebhook(rawBody, signature);
      expect(prisma.order.updateMany).toHaveBeenCalled();
    });

    // ── I-2: refund must release the stock reservation iff it is still held ──
    describe('charge.refunded stock release (I-2)', () => {
      const refundEvent = {
        type: 'charge.refunded',
        data: { object: { payment_intent: 'pi_r1', amount_refunded: 50000 } },
      };
      const REFUNDED = { paymentStatus: 'REFUNDED', status: 'REFUNDED' };

      beforeEach(() => {
        mockStripeInstance.webhooks.constructEvent.mockReturnValue(refundEvent);
        prisma.order.findMany.mockResolvedValue([
          { id: 7, userId: 3, paymentStatus: 'PAID' },
        ]);
        prisma.paymentReconciliation.updateMany.mockResolvedValue({
          count: 1,
        });
      });

      it('pre-shipment refund: transitions with a held-reserve guard and releases every active item', async () => {
        prisma.order.updateMany.mockResolvedValueOnce({ count: 1 });
        prisma.orderItem.findMany.mockResolvedValue([
          { variantId: 11, quantity: 2 },
          { variantId: 12, quantity: 1 },
        ]);

        await service.handleWebhook(rawBody, signature);

        expect(prisma.order.updateMany).toHaveBeenCalledTimes(1);
        expect(prisma.order.updateMany).toHaveBeenCalledWith({
          where: {
            id: 7,
            paymentStatus: { not: 'REFUNDED' },
            status: {
              in: ['PENDING', 'CONFIRMED', 'PROCESSING', 'CANCELLING'],
            },
            trackingEvents: { none: { status: 'SHIPPED' } },
          },
          data: REFUNDED,
        });
        // cancelled items were already released on cancel → excluded
        expect(prisma.orderItem.findMany).toHaveBeenCalledWith({
          where: { orderId: 7, cancelledAt: null },
          select: { variantId: true, quantity: true },
        });
        expect(mockInventoryService.release).toHaveBeenCalledTimes(2);
        expect(mockInventoryService.release).toHaveBeenCalledWith(
          expect.anything(),
          11,
          2,
        );
        expect(mockInventoryService.release).toHaveBeenCalledWith(
          expect.anything(),
          12,
          1,
        );
        expect(mockEventBus.publish).toHaveBeenCalledWith(
          'payment.refunded',
          expect.objectContaining({ orderId: 7 }),
        );
      });

      it('shipped/delivered/cancelled order: still marks REFUNDED but releases nothing', async () => {
        prisma.order.updateMany
          .mockResolvedValueOnce({ count: 0 }) // held-reserve guard misses
          .mockResolvedValueOnce({ count: 1 }); // plain transition wins

        await service.handleWebhook(rawBody, signature);

        expect(prisma.order.updateMany).toHaveBeenCalledTimes(2);
        expect(prisma.order.updateMany).toHaveBeenLastCalledWith({
          where: { id: 7, paymentStatus: { not: 'REFUNDED' } },
          data: REFUNDED,
        });
        expect(prisma.orderItem.findMany).not.toHaveBeenCalled();
        expect(mockInventoryService.release).not.toHaveBeenCalled();
        expect(mockEventBus.publish).toHaveBeenCalledWith(
          'payment.refunded',
          expect.anything(),
        );
      });

      it('webhook replay (already REFUNDED): no release and no side effects', async () => {
        prisma.order.updateMany.mockResolvedValue({ count: 0 });

        await service.handleWebhook(rawBody, signature);

        expect(mockInventoryService.release).not.toHaveBeenCalled();
        expect(prisma.paymentReconciliation.updateMany).not.toHaveBeenCalled();
        expect(mockEventBus.publish).not.toHaveBeenCalled();
        expect(mockLoyaltyService.clawbackPoints).not.toHaveBeenCalled();
      });
    });

    it('throws BadRequestException when Stripe signature verification fails', async () => {
      mockStripeInstance.webhooks.constructEvent.mockImplementation(() => {
        throw new Error('Invalid signature');
      });
      await expect(service.handleWebhook(rawBody, 'bad-sig')).rejects.toThrow(
        BadRequestException,
      );
    });

    it('handles unknown event types gracefully (no db call)', async () => {
      mockStripeInstance.webhooks.constructEvent.mockReturnValue({
        type: 'some.unknown.event',
        data: { object: {} },
      });
      const result = await service.handleWebhook(rawBody, signature);
      expect(result).toEqual({ received: true });
      expect(prisma.order.update).not.toHaveBeenCalled();
      expect(prisma.order.updateMany).not.toHaveBeenCalled();
    });
  });
});
