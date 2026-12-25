import { NangoClient } from '@common/clients/nango.client';

import { NangoConnections } from './nango-connections';
import { ProviderWebhooks } from './provider-webhooks';

const NANGO = 'https://nango.example/proxy';
const INBOUND_URL = 'https://in.example/inbound/x/CON1';

/** The real client over a recording HTTP stub, so what is asserted is what the provider receives. */
const harness = (answers: Record<string, unknown> = {}) => {
    const calls: { method: string; path: string; body?: unknown }[] = [];
    const answer = (method: string) => (url: string, body?: unknown) => {
        const path = url.replace(NANGO, '');
        const hasBody = method !== 'GET' && method !== 'DELETE';
        calls.push({ method, path, ...(hasBody && { body }) });
        const reply = answers[`${method} ${path.split('?')[0]}`];
        return reply instanceof Error || (reply as { response?: unknown })?.response ? Promise.reject(reply) : Promise.resolve({ data: reply ?? {} });
    };
    const http = { get: answer('GET'), post: answer('POST'), put: answer('PUT'), patch: answer('PATCH'), delete: answer('DELETE') };
    const logger = { setContext: jest.fn(), warn: jest.fn(), error: jest.fn() } as never;
    const nango = new NangoClient(http as never, { getOrThrow: () => 'https://nango.example', get: () => 'key' } as never);
    return { calls, webhooks: new ProviderWebhooks(nango, new NangoConnections(nango, logger), logger) };
};

const refOf = (provider: string) => ({ connectionId: 'n-1', providerConfigKey: provider });
const target = (provider: string) => ({ connectionId: 'CON1', ref: refOf(provider), inboundUrl: INBOUND_URL });

describe('The forms and lists of the survey tools and email platforms (v5.7 API §3.16)', () => {
    describe('when a form or list is read', () => {
        it.each([
            [
                'typeform',
                'F1',
                { 'GET /forms/F1': { _links: { display: 'https://a.typeform.com/to/F1' } } },
                'https://a.typeform.com/to/F1#refrev_ref='
            ],
            [
                'surveymonkey',
                '77',
                {
                    'GET /v3/surveys/77/collectors': {
                        data: [
                            { type: 'email', status: 'open', url: 'https://sm/e' },
                            { type: 'weblink', status: 'closed', url: 'https://sm/old' },
                            { type: 'weblink', status: 'open', url: 'https://sm/r/AB' }
                        ]
                    }
                },
                'https://sm/r/AB?refrev_ref='
            ],
            ['tally', 'mOl2', {}, 'https://tally.so/r/mOl2?refrev_ref=']
        ])('then %s gives the public link the reference is appended to', async (provider, id, answers, surveyLink) => {
            await expect(harness(answers).webhooks.read(provider, refOf(provider), id)).resolves.toEqual({ surveyLink, doubleOptIn: null });
        });

        it.each([true, false])('then Mailchimp tells whether double opt-in is on: %s', async (doubleOptIn) => {
            const { webhooks } = harness({ 'GET /3.0/lists/L1': { double_optin: doubleOptIn } });

            await expect(webhooks.read('mailchimp', refOf('mailchimp'), 'L1')).resolves.toEqual({ surveyLink: null, doubleOptIn });
        });

        it.each(['kit', 'mailerlite'])('then nothing is known of double opt-in on %s', async (provider) => {
            const { webhooks, calls } = harness();

            await expect(webhooks.read(provider, null, '5')).resolves.toEqual({ surveyLink: null, doubleOptIn: null });
            expect(calls).toEqual([]);
        });

        it('then one the provider does not have, or without a public link, is null, and a failure is a 503', async () => {
            const missing = harness({ 'GET /forms/F1': { response: { status: 404 } }, 'GET /v3/surveys/77/collectors': { data: [] } });
            await expect(missing.webhooks.read('typeform', refOf('typeform'), 'F1')).resolves.toBeNull();
            await expect(missing.webhooks.read('surveymonkey', refOf('surveymonkey'), '77')).resolves.toBeNull();

            const failing = harness({ 'GET /forms/F1': { response: { status: 500 } } });
            await expect(failing.webhooks.read('typeform', refOf('typeform'), 'F1')).rejects.toMatchObject({ status: 503 });
        });
    });

    describe('when the webhook is created', () => {
        it('then Typeform gets a signed one on the form, under a tag of the connection', async () => {
            const { webhooks, calls } = harness();

            const created = await webhooks.create('typeform', target('typeform'), 'F1', {});

            expect(created).toEqual({ webhookId: 'refrev-con1', signingSecret: expect.stringMatching(/^[0-9a-f]{64}$/) });
            expect(calls).toEqual([
                {
                    method: 'PUT',
                    path: '/forms/F1/webhooks/refrev-con1',
                    body: { enabled: true, url: INBOUND_URL, secret: created.signingSecret, verify_ssl: true, event_types: { form_response: true } }
                }
            ]);
        });

        it("then Mailchimp's one-time secret is kept, and a webhook of ours whose secret was lost is replaced", async () => {
            const { webhooks, calls } = harness({
                'GET /3.0/lists/L1/webhooks': {
                    webhooks: [
                        { id: 'other', url: 'https://else' },
                        { id: 'lost', url: INBOUND_URL }
                    ]
                },
                'POST /3.0/lists/L1/webhooks': { id: 'w2', signing_secret: 'once' }
            });

            await expect(webhooks.create('mailchimp', target('mailchimp'), 'L1', {})).resolves.toEqual({ webhookId: 'w2', signingSecret: 'once' });
            expect(calls.map(({ method, path }) => `${method} ${path}`)).toEqual([
                'GET /3.0/lists/L1/webhooks',
                'DELETE /3.0/lists/L1/webhooks/lost',
                'POST /3.0/lists/L1/webhooks'
            ]);
        });

        it('then a Mailchimp webhook without a secret is a failure: its callbacks could not be verified', async () => {
            const { webhooks } = harness({ 'GET /3.0/lists/L1/webhooks': { webhooks: [] }, 'POST /3.0/lists/L1/webhooks': { id: 'w2' } });

            await expect(webhooks.create('mailchimp', target('mailchimp'), 'L1', {})).rejects.toMatchObject({ status: 503 });
        });

        it('then SurveyMonkey gets one webhook per connection, and a further survey joins it', async () => {
            const first = harness({ 'GET /v3/webhooks': { data: [] }, 'POST /v3/webhooks': { id: 9 } });
            await expect(first.webhooks.create('surveymonkey', target('surveymonkey'), '77', {})).resolves.toEqual({
                webhookId: '9',
                signingSecret: null
            });
            expect(first.calls[1]!.body).toMatchObject({
                event_type: 'response_completed',
                object_type: 'survey',
                object_ids: ['77'],
                subscription_url: INBOUND_URL
            });

            const second = harness({ 'GET /v3/webhooks': { data: [{ id: '9', name: 'refrev-con1' }] }, 'PATCH /v3/webhooks/9': { id: '9' } });
            const known = { '77': { webhookId: '9', signingSecretEncrypted: null, firstReceivedAt: null } };
            await second.webhooks.create('surveymonkey', target('surveymonkey'), '88', known);
            expect(second.calls[1]).toMatchObject({ method: 'PATCH', body: { object_ids: ['77', '88'] } });
        });
    });

    it('deletes each webhook once on revoke, and a refusal does not stop the others', async () => {
        const { webhooks, calls } = harness({ 'DELETE /forms/a/webhooks/t': { response: { status: 500 } } });
        const source = (webhookId: string | null) => ({ webhookId, signingSecretEncrypted: null, firstReceivedAt: null });

        await webhooks.removeAll('typeform', refOf('typeform'), { a: source('t'), b: source('t'), c: source(null) });
        expect(calls.map(({ path }) => path)).toEqual(['/forms/a/webhooks/t', '/forms/b/webhooks/t']);

        calls.length = 0;
        await webhooks.removeAll('surveymonkey', refOf('surveymonkey'), { '77': source('9'), '88': source('9') });
        expect(calls.map(({ path }) => path)).toEqual(['/v3/webhooks/9']);
    });
});
