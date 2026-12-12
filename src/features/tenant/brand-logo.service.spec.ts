import { BrandLogoService } from './brand-logo.service';

const BASE = 'https://cdn.refrev.io';
const SVG = '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script><circle r="1"/></svg>';

const harness = (files: Record<string, string> = {}) => {
    const s3 = {
        getPresignedUploadUrl: jest.fn().mockResolvedValue('https://s3.test/put'),
        exists: jest.fn((key: string) => Promise.resolve(key in files)),
        getMetadata: jest.fn((key: string) => Promise.resolve({ size: files[key]!.length })),
        downloadAsBuffer: jest.fn((key: string) => Promise.resolve(Buffer.from(files[key]!))),
        upload: jest.fn().mockResolvedValue({}),
        delete: jest.fn().mockResolvedValue(undefined)
    };
    const config = { getOrThrow: () => ({ region: 'eu-central-1', s3: { bucketName: 'assets', publicBaseUrl: `${BASE}/` } }) };
    return { s3, service: new BrandLogoService(s3 as never, { getTenantId: () => 't1' } as never, config as never) };
};
const FILE = '01hqzx0000000000000000logo';
const urlOf = (file: string) => `${BASE}/tenants/t1/brand/${file}`;

describe('BrandLogoService (v5.5 US1.7.7)', () => {
    it('gives a 5-minute URL that takes this size and type only, and the address the logo will have', async () => {
        const { service, s3 } = harness();

        const upload = await service.prepareUpload({ contentType: 'image/png', sizeBytes: 2048 });

        const [key, options] = s3.getPresignedUploadUrl.mock.calls[0];
        expect(key).toMatch(/^brand\/[0-9a-z]{26}\.png$/);
        expect(options).toEqual({ contentType: 'image/png', contentLength: 2048, expiresIn: 300, signContentType: true });
        expect(upload.publicUrl).toBe(`${BASE}/tenants/t1/${key}`);
        expect(upload.expiresAt.getTime() - Date.now()).toBeGreaterThan(290_000);
    });

    it('keeps an uploaded SVG away from its public address until it is sanitised', async () => {
        const { service, s3 } = harness();

        const upload = await service.prepareUpload({ contentType: 'image/svg+xml', sizeBytes: 2048 });

        expect(s3.getPresignedUploadUrl.mock.calls[0][0]).toMatch(/^brand\/incoming\//);
        expect(upload.publicUrl).not.toContain('incoming');
    });

    it('publishes the SVG without its script when the settings name it', async () => {
        const { service, s3 } = harness({ [`brand/incoming/${FILE}.svg`]: SVG });

        await service.publish(urlOf(`${FILE}.svg`));

        const [key, content, options] = s3.upload.mock.calls[0];
        expect(key).toBe(`brand/${FILE}.svg`);
        expect(content).toContain('<circle');
        expect(content).not.toContain('script');
        expect(options).toMatchObject({ contentType: 'image/svg+xml' });
        expect(s3.delete).toHaveBeenCalledWith(`brand/incoming/${FILE}.svg`);
    });

    it.each([
        ['was never uploaded', {}, `${FILE}.png`],
        ['is not an SVG', { [`brand/incoming/${FILE}.svg`]: 'GIF89a' }, `${FILE}.svg`],
        ['is too large', { [`brand/incoming/${FILE}.svg`]: 'x'.repeat(1024 * 1024 + 1) }, `${FILE}.svg`],
        ['names a file that is still incoming', {}, `incoming/${FILE}.svg`]
    ])('refuses a logo that %s', async (_, files, file) => {
        const { service, s3 } = harness(files as Record<string, string>);

        await expect(service.publish(urlOf(file))).rejects.toMatchObject({ status: 400, param: 'brand.logo_url' });
        expect(s3.upload).not.toHaveBeenCalled();
    });

    it('accepts an uploaded PNG, one already published, and leaves a logo hosted elsewhere alone', async () => {
        const { service, s3 } = harness({ [`brand/${FILE}.png`]: 'png', [`brand/${FILE}.svg`]: '<svg/>' });

        await service.publish(urlOf(`${FILE}.png`));
        await service.publish(urlOf(`${FILE}.svg`));
        expect(s3.upload).not.toHaveBeenCalled();
        s3.exists.mockClear();
        await service.publish('https://acme.com/logo.svg');
        expect(s3.exists).not.toHaveBeenCalled();
    });
});
