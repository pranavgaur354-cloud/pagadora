import { Connection, PublicKey } from "@solana/web3.js";
import type { PlatformPorts } from "@asp/mcp";
import { ApprovalService } from "./approvals/approval-service.js";
import { OAuthServer } from "./auth/oauth.js";
import { SessionService } from "./auth/sessions.js";
import { SiwsService } from "./auth/siws.js";
import { CatalogService, CompositeVoucherProvider, FakeStreamingProvider, FakeVoucherProvider, type Category, type VoucherProvider } from "./catalog/catalog.js";
import type { EscrowGateway } from "./chain/escrow-gateway.js";
import { SolanaEscrowGateway } from "./chain/escrow-gateway.js";
import { FileKeypairSigner } from "./chain/signer.js";
import type { AppConfig } from "./config.js";
import type { Db } from "./db/pool.js";
import { DomainError } from "./errors.js";
import { FixedRateProvider, type RateProvider } from "./fx/rates.js";
import { LimitsService } from "./limits/limits.js";
import { inrToPaise } from "./money.js";
import { WebPushNotifier } from "./notify/webpush.js";
import { noopNotifier, OrderEngine, type Notifier } from "./orders/engine.js";

export interface Platform {
  config: AppConfig;
  db: Db;
  engine: OrderEngine;
  catalog: CatalogService;
  approvals: ApprovalService;
  oauth: OAuthServer;
  siws: SiwsService;
  sessions: SessionService;
  ports: PlatformPorts;
  now: () => Date;
}

export interface PlatformOverrides {
  chain?: EscrowGateway;
  voucherProvider?: VoucherProvider;
  rates?: [RateProvider, RateProvider];
  notifier?: Notifier;
  now?: () => Date;
  fetcher?: typeof fetch;
}

/** Composition root: concrete adapters chosen from config; tests override any of them. */
export function buildPlatform(config: AppConfig, db: Db, o: PlatformOverrides = {}): Platform {
  const env = config.env;
  const now = o.now ?? (() => new Date());
  const base = env.PUBLIC_BASE_URL.replace(/\/$/, "");
  const catalog = new CatalogService(o.voucherProvider ?? new CompositeVoucherProvider([new FakeVoucherProvider(), new FakeStreamingProvider()]));
  const fixed = inrToPaise(env.DEV_FIXED_RATE_INR);
  const [primaryRate, secondaryRate] = o.rates ?? [new FixedRateProvider("dev-primary", fixed), new FixedRateProvider("dev-secondary", fixed)];
  const notifier = o.notifier ?? (env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_KEY
    ? new WebPushNotifier(db, { publicKey: env.VAPID_PUBLIC_KEY, privateKey: env.VAPID_PRIVATE_KEY, subject: env.VAPID_SUBJECT }, base)
    : noopNotifier);
  const l = config.limits;
  const limits = new LimitsService({
    default: { perOrderPaise: l.perOrderPaise, dailyPaise: l.dailyPaise, monthlyPaise: l.monthlyPaise },
    firstOrder: { perOrderPaise: l.firstOrderPerOrderPaise, dailyPaise: l.firstOrderDailyPaise, monthlyPaise: l.firstOrderMonthlyPaise },
  });
  const engine = new OrderEngine({ db, catalog, primaryRate, secondaryRate, limits, notifier, tax: config.tax, pricing: config.pricing, now });

  const chain = o.chain ?? (() => {
    if (!env.USDC_MINT || !env.PAYER_KEYPAIR_PATH || !env.QUOTE_SIGNER_KEYPAIR_PATH) {
      throw new Error("USDC_MINT, PAYER_KEYPAIR_PATH and QUOTE_SIGNER_KEYPAIR_PATH are required (see .env.example)");
    }
    return new SolanaEscrowGateway(new Connection(env.SOLANA_RPC, "confirmed"), new PublicKey(env.USDC_MINT),
      new FileKeypairSigner(env.PAYER_KEYPAIR_PATH, env.NODE_ENV), new FileKeypairSigner(env.QUOTE_SIGNER_KEYPAIR_PATH, env.NODE_ENV));
  })();
  const approvals = new ApprovalService(db, chain, now);
  const oauth = new OAuthServer(db, {
    issuer: base, resource: `${base}/mcp`, production: env.NODE_ENV === "production",
    allowInsecureCimd: env.NODE_ENV === "test" || env.NODE_ENV === "development",
  }, now, o.fetcher);
  const siws = new SiwsService(db, new URL(base), env.SOLANA_CLUSTER, now);
  const sessions = new SessionService(db, now);

  const ports: PlatformPorts = {
    verifyAccessToken: (t) => oauth.verifyAccessToken(t),
    searchCatalog: async (q) => (await catalog.search({
      ...(q.query ? { query: q.query } : {}),
      ...(q.category ? { category: q.category as Category } : {}),
      ...(q.max_face_value_inr ? { maxDenominationPaise: BigInt(q.max_face_value_inr) * 100n } : {}),
    })).map((i) => ({
      sku: i.sku, brand: i.brand, category: i.category, description: i.description, in_stock: i.inStock,
      face_values_inr: i.denominationsPaise.map((x) => Number(x / 100n)),
    })),
    getQuote: async (p, sku, v) => ({ ...(await engine.quote(p, sku, v)) }),
    createOrder: async (p, q, k) => ({ ...(await engine.placeOrder(p, q, k)) }),
    getOrderStatus: async (p, id) => ({ ...(await engine.status(p, id)) }),
    getLimits: (p) => engine.limits(p),
    isCodedError: (e): e is DomainError => e instanceof DomainError,
  };
  return { config, db, engine, catalog, approvals, oauth, siws, sessions, ports, now };
}
