import { httpStatusOf } from '@common/clients/nango.client';
import { ConnectionTestErrorCode } from '@domains/connection';

/** Why a connection's outbound test failed (v5.5 API §3.16); null when the provider accepted it. Never a credential. */
export type CheckFailure = { code: ConnectionTestErrorCode; message: string };

/** A refused call, read the same way for every provider. */
export function failureOf(error: unknown): CheckFailure {
    switch (httpStatusOf(error)) {
        case 401:
            return { code: 'invalid_credentials', message: 'The provider refused the credentials' };
        case 403:
            return { code: 'insufficient_scope', message: 'The credentials lack a permission this connection needs' };
        default:
            return { code: 'provider_unavailable', message: 'The provider did not answer the check; try again later' };
    }
}

export const invalidCredentials = (message: string): CheckFailure => ({ code: 'invalid_credentials', message });
