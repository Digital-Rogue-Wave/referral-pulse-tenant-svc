/**
 * v5.3 R-ACT-08: a change to a Connection, an API key or the widget secret asks for the password again. A step sends
 * such a change through `withPassword`: Kratos is stood in to confirm `BDD_PASSWORD` for the token's member, once.
 */

import * as jwt from 'jsonwebtoken';

import { fixturesPrisma } from './db.fixtures';
import { BDD_PASSWORD, kratosConfirmsPassword } from './nock.setup';

export async function withPassword<T>(token: string | null | undefined, request: (password: string) => PromiseLike<T>): Promise<T> {
    const identityId = token ? await identityOf(token) : null;
    const release = identityId ? kratosConfirmsPassword(identityId) : () => undefined;
    try {
        return await request(BDD_PASSWORD);
    } finally {
        release();
    }
}

/** The routes `@AsksPasswordAgain()` guards; any other route refuses an unknown `password` field. */
const GUARDED_ROUTES = [/^\/api\/v1\/(api-keys|connections)(\/[^/]+(\/rotate)?)?$/, /^\/api\/v1\/tenant\/widget-secret\/rotate$/];

export function asksPasswordAgain(method: string, path: string): boolean {
    const route = path.split('?')[0]!;
    return method.toUpperCase() !== 'GET' && GUARDED_ROUTES.some((pattern) => pattern.test(route));
}

/** For the generic request steps: the body gets the password (and Kratos confirms it) only on a guarded route. */
export function sendWithPasswordIfAsked<T>(
    token: string | null | undefined,
    method: string,
    path: string,
    body: Record<string, unknown> | undefined,
    request: (body: Record<string, unknown> | undefined) => PromiseLike<T>
): Promise<T> {
    if (!asksPasswordAgain(method, path)) {
        return Promise.resolve(request(body));
    }
    return withPassword(token, (password) => request({ ...body, password }));
}

/** The member's Kratos identity, as the guard finds it: from the token's user. */
async function identityOf(token: string): Promise<string | null> {
    const claims = (jwt.decode(token) ?? {}) as { user_id?: string | null; identity_id?: string | null; sub?: string };
    if (claims.user_id) {
        const user = await fixturesPrisma.user.findUnique({ where: { id: claims.user_id }, select: { kratosIdentityId: true } });
        return user?.kratosIdentityId ?? null;
    }
    return claims.identity_id ?? claims.sub ?? null;
}
