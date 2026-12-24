import appConfig from './app.config';
import authConfig from './auth.config';
import awsConfig from './aws.config';
import billingConfig from './billing.config';
import complianceConfig from './compliance.config';
import connectionConfig from './connection.config';
import databaseConfig from './database.config';
import httpConfig from './http.config';
import ipHashConfig from './ip-hash.config';
import nangoConfig from './nango.config';
import oryConfig from './ory.config';
import redisConfig from './redis.config';
import resilienceConfig from './resilience.config';
import servicesConfig from './services.config';
import stripeConfig from './stripe.config';
import temporalConfig from './temporal.config';
import tokenIssuerConfig from './token-issuer.config';
import tracingConfig from './tracing.config';

export type { AllConfigType } from './config.type';
export type { AppConfig } from './app.config';
export type { DatabaseConfig } from './database.config';
export type { AwsConfig } from './aws.config';
export type { RedisConfig } from './redis.config';
export type { AuthConfig } from './auth.config';
export type { TracingConfig } from './tracing.config';
export type { HttpConfig } from './http.config';
export type { IpHashConfig } from './ip-hash.config';
export type { ResilienceConfig } from './resilience.config';
export type { ServicesConfig } from './services.config';
export type { OryConfig } from './ory.config';
export type { TemporalConfig } from './temporal.config';
export type { BillingConfig } from './billing.config';
export type { StripeConfig } from './stripe.config';
export type { TokenIssuerConfig } from './token-issuer.config';
export type { ConnectionConfig } from './connection.config';
export type { NangoConfig } from './nango.config';
export type { ComplianceConfig } from './compliance.config';

export const configLoaders = [
    appConfig,
    databaseConfig,
    awsConfig,
    redisConfig,
    authConfig,
    tracingConfig,
    httpConfig,
    ipHashConfig,
    resilienceConfig,
    servicesConfig,
    oryConfig,
    temporalConfig,
    billingConfig,
    stripeConfig,
    tokenIssuerConfig,
    connectionConfig,
    nangoConfig,
    complianceConfig
];

export {
    appConfig,
    databaseConfig,
    awsConfig,
    redisConfig,
    authConfig,
    tracingConfig,
    httpConfig,
    ipHashConfig,
    resilienceConfig,
    servicesConfig,
    oryConfig,
    temporalConfig,
    billingConfig,
    stripeConfig,
    tokenIssuerConfig,
    connectionConfig,
    nangoConfig,
    complianceConfig
};
