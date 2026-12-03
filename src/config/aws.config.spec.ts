import awsConfig from './aws.config';

/** US1.7.4 AC3 (v5.2 API §8.3, R-CTX-01): tenant-service runs only in the platform's EU regions. */
describe('AWS region (US1.7.4)', () => {
    const original = process.env.AWS_REGION;
    afterEach(() => {
        process.env.AWS_REGION = original;
    });

    it.each(['eu-central-1', 'eu-west-1'])('accepts %s', (region) => {
        process.env.AWS_REGION = region;
        expect(awsConfig().region).toBe(region);
    });

    it('defaults to eu-central-1', () => {
        delete process.env.AWS_REGION;
        expect(awsConfig().region).toBe('eu-central-1');
    });

    it.each(['us-east-1', 'eu-south-1', 'ap-southeast-1'])('refuses to start in %s', (region) => {
        process.env.AWS_REGION = region;
        expect(() => awsConfig()).toThrow(/AWS config validation failed/);
    });
});
