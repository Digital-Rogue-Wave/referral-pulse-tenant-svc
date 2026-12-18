import { ConnectionProvider } from '@domains/connection';

import { acceptCredentials } from './connection-credentials';

describe('Survey-tool and email-platform credentials (v5.7 API §3.16)', () => {
    describe('given a Tally or Kit connection', () => {
        it('then the signing secret is required, and Kit takes an optional read-only api_key', () => {
            expect(() => acceptCredentials(ConnectionProvider.TALLY, {}, 'create')).toThrow();
            expect(acceptCredentials(ConnectionProvider.KIT, { signingSecret: 'whsec' }, 'create')).toEqual({
                signingSecret: 'whsec',
                outboundKey: undefined
            });
            expect(acceptCredentials(ConnectionProvider.KIT, { signingSecret: 'whsec', apiKey: 'kit_read' }, 'create').outboundKey).toBe('kit_read');
        });

        it('then Tally refuses an api_key', () => {
            expect(() => acceptCredentials(ConnectionProvider.TALLY, { signingSecret: 'whsec', apiKey: 'x' }, 'create')).toThrow();
        });
    });

    describe('given an OAuth connection (Mailchimp, Typeform, SurveyMonkey, Pipedrive)', () => {
        it('then nothing is pasted: the platform creates the webhook and Nango holds the tokens', () => {
            for (const provider of [
                ConnectionProvider.MAILCHIMP,
                ConnectionProvider.TYPEFORM,
                ConnectionProvider.SURVEYMONKEY,
                ConnectionProvider.PIPEDRIVE
            ]) {
                expect(acceptCredentials(provider, {}, 'create')).toEqual({ signingSecret: undefined, outboundKey: undefined });
            }
        });
    });
});
