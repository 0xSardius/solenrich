/**
 * Stripe Pro Subscription Checkout & Webhook Provisioning (Pillar 0).
 *
 * Activates automatically when STRIPE_SECRET_KEY + STRIPE_PRO_PRICE_ID (and
 * STRIPE_WEBHOOK_SECRET for webhooks) are set on Railway. When unset, returns
 * clean disabled status so Drop 1 (Free Sandbox keys + admin Pro keys + x402)
 * runs seamlessly without Stripe configured.
 */
import Stripe from 'stripe';
import {
  API_KEY_PLANS,
  isValidEmail,
  normalizeEmail,
  type ApiKeyManager,
  type ApiKeyRevealRecord,
} from './api-keys';

export interface BillingConfig {
  stripeSecretKey: string;
  stripeProPriceId: string;
  stripeWebhookSecret: string;
  stripeProPaymentLink: string;
  siteUrl: string;
}

export function loadBillingConfig(env: Record<string, string | undefined> = process.env): BillingConfig {
  return {
    stripeSecretKey: env.STRIPE_SECRET_KEY?.trim() ?? '',
    stripeProPriceId: env.STRIPE_PRO_PRICE_ID?.trim() ?? '',
    stripeWebhookSecret: env.STRIPE_WEBHOOK_SECRET?.trim() ?? '',
    stripeProPaymentLink: env.STRIPE_PRO_PAYMENT_LINK?.trim() ?? '',
    siteUrl: (env.SITE_URL?.trim() || 'https://www.solenrich.com').replace(/\/$/, ''),
  };
}

export interface BillingServiceOptions {
  apiKeys: ApiKeyManager;
  config?: BillingConfig;
  stripeClient?: Stripe;
}

export class BillingService {
  private readonly apiKeys: ApiKeyManager;
  private readonly cfg: BillingConfig;
  private readonly stripe: Stripe | null;

  constructor(opts: BillingServiceOptions) {
    this.apiKeys = opts.apiKeys;
    this.cfg = opts.config ?? loadBillingConfig();
    if (opts.stripeClient) {
      this.stripe = opts.stripeClient;
    } else if (this.cfg.stripeSecretKey) {
      this.stripe = new Stripe(this.cfg.stripeSecretKey);
    } else {
      this.stripe = null;
    }
  }

  get checkoutEnabled(): boolean {
    return !!this.stripe && this.cfg.stripeProPriceId.length > 0;
  }

  get webhookEnabled(): boolean {
    return !!this.stripe && this.cfg.stripeWebhookSecret.length > 0;
  }

  statusDoc() {
    return {
      free_keys_enabled: true,
      stripe_checkout_enabled: this.checkoutEnabled,
      stripe_payment_link: !this.checkoutEnabled && this.cfg.stripeProPaymentLink
        ? this.cfg.stripeProPaymentLink
        : null,
      credit_unit_usd: 0.001,
      plans: {
        free: {
          price_monthly_usd: API_KEY_PLANS.free.priceMonthlyUsd,
          credits_per_window: API_KEY_PLANS.free.creditsPerWindow,
          window: API_KEY_PLANS.free.window,
          burst_per_minute: API_KEY_PLANS.free.burstPerMinute,
          max_single_call_credits: API_KEY_PLANS.free.maxSingleCallCredits,
          allow_position_watch_stream: API_KEY_PLANS.free.allowPositionWatchStream,
        },
        pro: {
          price_monthly_usd: API_KEY_PLANS.pro.priceMonthlyUsd,
          credits_per_window: API_KEY_PLANS.pro.creditsPerWindow,
          window: API_KEY_PLANS.pro.window,
          burst_per_minute: API_KEY_PLANS.pro.burstPerMinute,
          max_single_call_credits: API_KEY_PLANS.pro.maxSingleCallCredits,
          allow_position_watch_stream: API_KEY_PLANS.pro.allowPositionWatchStream,
        },
      },
    };
  }

  async createProCheckoutSession(opts?: {
    email?: string;
  }): Promise<{ ok: true; url: string; sessionId: string } | { ok: false; status: 400 | 503; error: string }> {
    if (!this.checkoutEnabled || !this.stripe) {
      return {
        ok: false,
        status: 503,
        error: 'Stripe Checkout is not enabled yet. Set STRIPE_SECRET_KEY and STRIPE_PRO_PRICE_ID, or pay per call with x402 / Solana MPP.',
      };
    }

    let customerEmail: string | undefined;
    if (opts?.email && opts.email.trim().length > 0) {
      if (!isValidEmail(opts.email)) {
        return { ok: false, status: 400, error: 'Invalid email address.' };
      }
      customerEmail = normalizeEmail(opts.email);
    }

    const session = await this.stripe.checkout.sessions.create({
      mode: 'subscription',
      line_items: [{ price: this.cfg.stripeProPriceId, quantity: 1 }],
      ...(customerEmail ? { customer_email: customerEmail } : {}),
      allow_promotion_codes: true,
      success_url: `${this.cfg.siteUrl}/pricing?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${this.cfg.siteUrl}/pricing?canceled=1`,
      metadata: { product: 'solenrich_pro', plan: 'pro' },
    });

    if (!session.url) {
      return { ok: false, status: 503, error: 'Stripe did not return a checkout URL.' };
    }

    return { ok: true, url: session.url, sessionId: session.id };
  }

  async createCustomerPortalSession(
    rawApiKey: string,
  ): Promise<{ ok: true; url: string } | { ok: false; status: 400 | 401 | 503; error: string }> {
    if (!this.stripe) {
      return { ok: false, status: 503, error: 'Stripe billing portal is not enabled.' };
    }
    const rec = await this.apiKeys.lookupKey(rawApiKey);
    if (!rec) {
      return { ok: false, status: 401, error: 'Invalid SolEnrich API key.' };
    }
    if (!rec.stripeCustomerId) {
      return {
        ok: false,
        status: 400,
        error: 'This API key is not linked to a Stripe subscription.',
      };
    }
    const portal = await this.stripe.billingPortal.sessions.create({
      customer: rec.stripeCustomerId,
      return_url: `${this.cfg.siteUrl}/pricing`,
    });
    return { ok: true, url: portal.url };
  }

  async handleWebhook(
    rawBody: string,
    signatureHeader: string | undefined,
  ): Promise<{ ok: true; eventType: string; action: string } | { ok: false; status: 400 | 503; error: string }> {
    if (!this.webhookEnabled || !this.stripe) {
      return { ok: false, status: 503, error: 'Stripe webhook handling is not configured.' };
    }
    if (!signatureHeader) {
      return { ok: false, status: 400, error: 'Missing Stripe-Signature header.' };
    }

    let event: Stripe.Event;
    try {
      // Bun uses Stripe's SubtleCryptoProvider, which requires constructEventAsync.
      event = await this.stripe.webhooks.constructEventAsync(
        rawBody,
        signatureHeader,
        this.cfg.stripeWebhookSecret,
      );
    } catch (err) {
      return {
        ok: false,
        status: 400,
        error: `Invalid Stripe webhook signature: ${err instanceof Error ? err.message : String(err)}`,
      };
    }

    return this.processStripeEvent(event);
  }

  /** Separated from signature check so unit tests can exercise all event transitions cleanly. */
  async processStripeEvent(
    event: Pick<Stripe.Event, 'type' | 'data'>,
  ): Promise<{ ok: true; eventType: string; action: string }> {
    const obj = event.data.object as Record<string, any>;

    switch (event.type) {
      case 'checkout.session.completed': {
        const sessionId = typeof obj.id === 'string' ? obj.id : '';
        if (!sessionId) return { ok: true, eventType: event.type, action: 'ignored_no_session_id' };

        const claimed = await this.apiKeys.claimCheckoutSession(sessionId);
        if (!claimed) {
          return { ok: true, eventType: event.type, action: 'duplicate_session_ignored' };
        }

        const customerId = typeof obj.customer === 'string' ? obj.customer : obj.customer?.id ?? null;
        const subscriptionId = typeof obj.subscription === 'string' ? obj.subscription : obj.subscription?.id ?? null;
        const email =
          (typeof obj.customer_details?.email === 'string' && obj.customer_details.email) ||
          (typeof obj.customer_email === 'string' && obj.customer_email) ||
          null;

        const minted = await this.apiKeys.mintKey({
          plan: 'pro',
          email,
          label: 'stripe-pro',
          stripeCustomerId: customerId,
          stripeSubscriptionId: subscriptionId,
        });

        const reveal: ApiKeyRevealRecord = {
          rawKey: minted.rawKey,
          prefix: minted.record.prefix,
          plan: 'pro',
          creditsLimit: minted.record.creditsLimit,
          email: minted.record.email ?? null,
          createdAt: minted.record.createdAt,
        };
        await this.apiKeys.storeRevealToken(sessionId, reveal);
        console.log(`[billing] Provisioned Pro API key ${minted.record.prefix}… for session=${sessionId}`);
        return { ok: true, eventType: event.type, action: `minted:${minted.record.prefix}` };
      }

      case 'invoice.paid': {
        const subscriptionId =
          typeof obj.subscription === 'string'
            ? obj.subscription
            : typeof obj.parent?.subscription_details?.subscription === 'string'
              ? obj.parent.subscription_details.subscription
              : null;
        if (!subscriptionId) return { ok: true, eventType: event.type, action: 'ignored_no_subscription' };
        const periodStart = typeof obj.period_start === 'number'
          ? new Date(obj.period_start * 1000).toISOString().slice(0, 10)
          : new Date().toISOString().slice(0, 10);
        const periodKey = `inv_${typeof obj.id === 'string' ? obj.id : periodStart}`;
        const updated = await this.apiKeys.renewByStripeSubscription(subscriptionId, periodKey);
        if (updated) {
          console.log(`[billing] Renewed Pro API key ${updated.prefix}… for sub=${subscriptionId} period=${periodKey}`);
          return { ok: true, eventType: event.type, action: `renewed:${updated.prefix}` };
        }
        return { ok: true, eventType: event.type, action: 'subscription_not_found' };
      }

      case 'customer.subscription.deleted':
      case 'customer.subscription.paused': {
        const subscriptionId = typeof obj.id === 'string' ? obj.id : null;
        if (!subscriptionId) return { ok: true, eventType: event.type, action: 'ignored_no_subscription' };
        const updated = await this.apiKeys.setStatusByStripeSubscription(subscriptionId, 'suspended');
        if (updated) {
          console.log(`[billing] Suspended Pro API key ${updated.prefix}… for sub=${subscriptionId}`);
          return { ok: true, eventType: event.type, action: `suspended:${updated.prefix}` };
        }
        return { ok: true, eventType: event.type, action: 'subscription_not_found' };
      }

      default:
        return { ok: true, eventType: event.type, action: 'ignored' };
    }
  }

  async revealCheckoutKey(
    sessionId: string,
  ): Promise<
    | { ok: true; reveal: ApiKeyRevealRecord }
    | { ok: false; status: 400 | 404; error: string }
  > {
    const trimmed = sessionId.trim();
    if (!/^cs_[a-zA-Z0-9_]{8,128}$/.test(trimmed)) {
      return { ok: false, status: 400, error: 'Invalid Stripe checkout session_id.' };
    }
    const reveal = await this.apiKeys.getRevealToken(trimmed);
    if (!reveal) {
      return {
        ok: false,
        status: 404,
        error: 'Key not ready yet or reveal window (15 min) expired. If you just completed checkout, retry in a few seconds.',
      };
    }
    return { ok: true, reveal };
  }
}
