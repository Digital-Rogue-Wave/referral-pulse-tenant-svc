/**
 * NestJS Test Application Bootstrap
 *
 * Creates a real NestJS application instance for BDD tests.
 * External HTTP dependencies are intercepted by nock BEFORE this is called:
 *   - JWKS endpoint  → test RSA public key (real JWT validation)
 *   - Keto           → { allowed: true }
 *
 * The full guard/interceptor stack runs as-is — no guard mocking.
 */

import { INestApplication, ValidationPipe, VersioningType } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';

import { randomBytes } from 'crypto';

import { internalPrivateKeyBase64 } from './jwt.helper';
import { NANGO_BASE, NANGO_KEY } from './nango.fake';

// Set env overrides BEFORE AppModule is imported so ConfigModule picks them up
process.env['NODE_ENV'] = 'test';
// Cache the JWKS signing key: jwks-rsa rate-limits at 10 fetches/min, and with cache
// off every token re-fetched the key, tripping "Too many requests to the JWKS endpoint"
// across a suite run. Caching the key does not weaken validation — signature/exp/aud are
// still checked per token against the (stable) test key.
process.env['AUTH_CACHE_ENABLED'] = 'true';
process.env['AUTH_AUDIENCE'] = 'test-audience';
// Secrets the app refuses to boot without — generated per run, never committed.
process.env['INTERNAL_JWT_PRIVATE_KEY'] = internalPrivateKeyBase64;
process.env['GATEWAY_SHARED_SECRET'] = randomBytes(32).toString('hex');
process.env['ORY_WEBHOOK_API_KEY'] = randomBytes(32).toString('hex');
process.env['API_KEY_HASH_PEPPER'] = randomBytes(32).toString('hex');
// US1.5.1 F4: the receivers' public origin, so `receiver_url` is absolute in the scenarios.
process.env['INBOUND_PUBLIC_BASE_URL'] = 'https://in.bdd.example';
process.env['S3_PUBLIC_BASE_URL'] = 'https://cdn.bdd.example';
process.env['NANGO_BASE_URL'] = NANGO_BASE;
process.env['NANGO_API_KEY'] = NANGO_KEY;
process.env['AUTH_PLATFORM_SIGN_IN_AAL'] = 'aal2';

import { AppModule } from '../../../src/app.module';
import { requestIdMiddleware } from '../../../src/common/http-contract/request-id.middleware';
import { validationExceptionFactory } from '../../../src/common/http-contract/validation-exception.factory';
import { DataSubjectRequestStarter } from '../../../src/features/compliance/data-subject-request.starter';
import { StripeService } from '../../../src/features/billing/stripe.service';
import { fakeStripeService } from './stripe.fake';

let app: INestApplication | null = null;

export async function bootstrapTestApp(): Promise<INestApplication> {
    if (app) return app;

    const moduleRef: TestingModule = await Test.createTestingModule({
        imports: [AppModule]
    })
        // Stripe is an external dependency reached over the network — override with a fake.
        .overrideProvider(StripeService)
        .useValue(fakeStripeService)
        // Temporal is another process: the workflow has its own spec, the scenarios cover the API and its records.
        .overrideProvider(DataSubjectRequestStarter)
        .useValue({ start: () => Promise.resolve() })
        .compile();

    // rawBody as in main.ts: Stripe signs the exact bytes it sent.
    app = moduleRef.createNestApplication({ logger: false, rawBody: true });

    app.use(requestIdMiddleware);

    const apiPrefix = process.env['APP_API_PREFIX'] ?? 'api';

    app.setGlobalPrefix(apiPrefix, {
        exclude: ['/health', '/health/ready', '/health/live', '/metrics', '/.well-known/jwks.json', '/internal/validate-token']
    });
    app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1' });
    app.useGlobalPipes(
        new ValidationPipe({
            whitelist: true,
            forbidNonWhitelisted: true,
            transform: true,
            transformOptions: { enableImplicitConversion: true },
            exceptionFactory: validationExceptionFactory
        })
    );

    await app.init();
    return app;
}

export async function teardownTestApp(): Promise<void> {
    if (app) {
        await app.close();
        app = null;
    }
}

export function getTestApp(): INestApplication {
    if (!app) throw new Error('Test app not bootstrapped — call bootstrapTestApp() first');
    return app;
}
