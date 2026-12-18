import { HttpStatus, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { isAxiosError } from 'axios';

import { BaseException } from '@common/exceptions/base.exceptions';
import { HttpClientService } from '@common/http/http-client.service';
import { AppLoggerService } from '@common/logging/app-logger.service';

import type { OryConfig } from '@config/ory.config';

import type { KratosIdentity } from '@app/types';

/** Kratos UI message 4000007: "An account with the same identifier (email, phone, username, ...) exists already." */
const KRATOS_IDENTIFIER_EXISTS = 4000007;

/** An active session: when its person last proved who they are, and how strongly (`aal1`, `aal2`). */
export interface KratosSession {
    authenticatedAt: Date;
    aal: string;
}

interface KratosUiMessage {
    id: number;
    text?: string;
}

interface KratosFlowUi {
    messages?: KratosUiMessage[];
    nodes?: Array<{ attributes?: { name?: string }; messages?: KratosUiMessage[] }>;
}

@Injectable()
export class KratosService {
    private readonly adminUrl: string;
    private readonly publicUrl: string;

    constructor(
        private readonly http: HttpClientService,
        private readonly config: ConfigService,
        private readonly logger: AppLoggerService
    ) {
        this.logger.setContext(KratosService.name);
        const oryCfg = this.config.getOrThrow<OryConfig>('oryConfig');
        this.adminUrl = oryCfg.kratos.adminUrl;
        this.publicUrl = oryCfg.kratos.publicUrl;
    }

    async getIdentity(identityId: string): Promise<KratosIdentity> {
        const response = await this.http.get<KratosIdentity>(`${this.adminUrl}/admin/identities/${identityId}`);
        if (!response.data) {
            throw new Error(`Identity not found: ${identityId}`);
        }
        return response.data;
    }

    async listIdentities(tenantId?: string): Promise<KratosIdentity[]> {
        const params: Record<string, string> = {};

        if (tenantId) {
            // Filter by tenant using metadata or traits
            params['metadata_public.tenant_id'] = tenantId;
        }

        const response = await this.http.get<KratosIdentity[]>(`${this.adminUrl}/admin/identities`, { params });

        return response.data ?? [];
    }

    /**
     * Confirms an identity's password — the step-up check in front of destructive tenant actions.
     *
     * Kratos has no admin "verify password" endpoint, so this runs a native (API) login flow for the
     * identity's email and immediately revokes the session it creates. Verified against the running
     * Kratos: a correct password answers 200 with a session, a wrong one 400.
     *
     * The login POST runs with no retries and outside the circuit breaker: a wrong password is an
     * expected 4xx, and retrying it would multiply failed attempts while tripping the breaker would
     * take Kratos offline for every caller.
     */
    async verifyPassword(identityId: string, password: string): Promise<boolean> {
        const identity = await this.getIdentity(identityId);
        const email = identity.traits?.email;
        if (!email) {
            return false;
        }

        const flow = await this.http.get<{ id: string }>(`${this.publicUrl}/self-service/login/api`);
        let sessionId: string | undefined;
        try {
            const login = await this.http.post<{ session?: { id?: string } }>(
                `${this.publicUrl}/self-service/login`,
                { method: 'password', identifier: email, password },
                { params: { flow: flow.data.id }, retries: 0, skipCircuitBreaker: true }
            );
            sessionId = login.data.session?.id;
        } catch {
            // A rejected credential. The Ory error body can carry identity details, so nothing is logged from it.
            this.logger.warn('Password confirmation rejected', { identityId });
            return false;
        }

        if (sessionId) {
            await this.http.delete(`${this.adminUrl}/admin/sessions/${sessionId}`).catch(() => {
                this.logger.warn('Could not revoke the verification session', { identityId });
            });
        }
        return true;
    }

    /**
     * v5.3 `POST /v1/signup`: the Kratos native registration flow with the password method. Kratos applies its password
     * policy, stores the credential and — verification being enabled — mails the verification link itself ("If
     * verification is enabled, Ory Identities starts the verification process automatically when users sign up").
     * The session the `session` after-hook may open is revoked at once: the person signs in after verifying.
     *
     * Kratos answers a rejected submission with 400 and the flow: UI message 4000007 means the identifier is taken
     * (`exists`); any other message on the password node is a policy failure, raised as a 400 `validation_failed` on `password`.
     * No retries and outside the circuit breaker, like `verifyPassword`: a 400 here is an expected answer.
     */
    async registerWithPassword(
        email: string,
        password: string,
        traits: Record<string, unknown>
    ): Promise<{ outcome: 'created'; identityId: string } | { outcome: 'exists' }> {
        const flow = await this.http.get<{ id: string }>(`${this.publicUrl}/self-service/registration/api`);
        let registered: { identity?: { id?: string }; session?: { id?: string } };
        try {
            const response = await this.http.post<{ identity?: { id?: string }; session?: { id?: string } }>(
                `${this.publicUrl}/self-service/registration`,
                { method: 'password', password, traits: { ...traits, email } },
                { params: { flow: flow.data.id }, retries: 0, skipCircuitBreaker: true }
            );
            registered = response.data;
        } catch (error) {
            return this.registrationRejected(error);
        }
        const identityId = registered.identity?.id;
        if (!identityId) {
            throw new Error('Kratos registration answered without an identity');
        }
        const sessionId = registered.session?.id;
        if (sessionId) {
            await this.http.delete(`${this.adminUrl}/admin/sessions/${sessionId}`).catch(() => {
                this.logger.warn('Could not revoke the registration session', { identityId });
            });
        }
        return { outcome: 'created', identityId };
    }

    private registrationRejected(error: unknown): { outcome: 'exists' } {
        if (!isAxiosError(error) || error.response?.status !== 400) {
            throw error;
        }
        const ui = (error.response.data as { ui?: KratosFlowUi } | undefined)?.ui;
        const messages = [...(ui?.messages ?? []), ...(ui?.nodes ?? []).flatMap((node) => node.messages ?? [])];
        if (messages.some((message) => message.id === KRATOS_IDENTIFIER_EXISTS)) {
            return { outcome: 'exists' };
        }
        const passwordProblem = (ui?.nodes ?? []).find((node) => node.attributes?.name === 'password')?.messages?.[0];
        throw new BaseException(
            'validation_failed',
            passwordProblem?.text ?? 'The registration was rejected',
            HttpStatus.BAD_REQUEST,
            passwordProblem ? 'password' : undefined
        );
    }

    async updateIdentityMetadata(
        identityId: string,
        metadata: {
            public?: Record<string, unknown>;
            admin?: Record<string, unknown>;
        }
    ): Promise<void> {
        const payload: {
            metadata_public?: Record<string, unknown>;
            metadata_admin?: Record<string, unknown>;
        } = {};
        if (metadata.public) {
            payload.metadata_public = metadata.public;
        }
        if (metadata.admin) {
            payload.metadata_admin = metadata.admin;
        }

        await this.http.patch(`${this.adminUrl}/admin/identities/${identityId}`, payload);
    }

    /** The identity's most recent sign-in among its active sessions; null when it has none (or no longer exists). */
    async newestSession(identityId: string): Promise<KratosSession | null> {
        const sessions = await this.activeSessions(identityId);
        const [newest] = sessions
            .filter((session) => !!session.authenticated_at)
            .map((session) => ({ authenticatedAt: new Date(session.authenticated_at!), aal: session.authenticator_assurance_level ?? 'aal0' }))
            .sort((a, b) => b.authenticatedAt.getTime() - a.authenticatedAt.getTime());
        return newest ?? null;
    }

    private async activeSessions(identityId: string): Promise<{ authenticated_at?: string; authenticator_assurance_level?: string }[]> {
        try {
            const response = await this.http.get<{ authenticated_at?: string; authenticator_assurance_level?: string }[] | null>(
                `${this.adminUrl}/admin/identities/${identityId}/sessions`,
                { params: { active: 'true' }, retries: 0, skipCircuitBreaker: true }
            );
            return response.data ?? [];
        } catch (error) {
            if (isAxiosError(error) && error.response?.status === 404) {
                return [];
            }
            throw error;
        }
    }

    /**
     * The Owner of a tenant a Super Admin created (v5.5 US1.1.7): an identity with no credential. Its address is marked
     * verified — the setup link is sent there, so only its holder can set the password — because a recovery link made
     * through the admin API does not verify it. Null when the address already has an identity (409).
     */
    async createIdentityForSetup(email: string): Promise<string | null> {
        try {
            const response = await this.http.post<KratosIdentity>(
                `${this.adminUrl}/admin/identities`,
                {
                    schema_id: 'default',
                    traits: { email },
                    verifiable_addresses: [{ value: email, verified: true, via: 'email', status: 'completed' }]
                },
                { retries: 0, skipCircuitBreaker: true }
            );
            return response.data.id;
        } catch (error) {
            if (isAxiosError(error) && error.response?.status === 409) {
                return null;
            }
            throw error;
        }
    }

    /** A link with which the identity sets its password (a Kratos recovery link). */
    async createRecoveryLink(identityId: string, expiresIn: string): Promise<{ link: string; expiresAt: Date }> {
        const response = await this.http.post<{ recovery_link: string; expires_at: string }>(
            `${this.adminUrl}/admin/recovery/link`,
            { identity_id: identityId, expires_in: expiresIn },
            { retries: 0 }
        );
        return { link: response.data.recovery_link, expiresAt: new Date(response.data.expires_at) };
    }

    /**
     * Revoke all sessions for a user
     * @param identityId - The Kratos identity ID
     */
    async revokeSessions(identityId: string): Promise<void> {
        await this.http.delete(`${this.adminUrl}/admin/identities/${identityId}/sessions`);
    }

    /**
     * Deletes an identity, its credentials and every session (erasure). Idempotent: an identity that is
     * already gone is not an error.
     */
    async deleteIdentity(identityId: string): Promise<void> {
        try {
            await this.http.delete(`${this.adminUrl}/admin/identities/${identityId}`, { retries: 0 });
        } catch (error) {
            if (isAxiosError(error) && error.response?.status === 404) {
                return;
            }
            throw error;
        }
    }
}
