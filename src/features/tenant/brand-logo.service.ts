import { HttpStatus, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ulid } from 'ulid';

import { BaseException } from '@common/exceptions/base.exceptions';
import { S3Service } from '@common/storage/s3.service';
import { TenantContextService } from '@common/tenant-aware/tenant-context.service';
import type { AllConfigType } from '@config/config.type';
import { LOGO_TYPES, LogoUploadDto, LogoUploadResponse, MAX_LOGO_BYTES } from '@domains/tenant';

import { sanitizeSvg } from './svg-sanitizer';

const UPLOAD_URL_TTL_SECONDS = 5 * 60;
/** A logo file is never rewritten: each upload has its own name. */
const CACHE_CONTROL = 'public, max-age=31536000, immutable';

/**
 * The client's logo (v5.5 US1.7.7). The browser PUTs the file straight to the asset bucket, so this service sees it when
 * the settings name it: an SVG waits under `brand/incoming/` until then and reaches its public address only sanitised.
 */
@Injectable()
export class BrandLogoService {
    private readonly publicBaseUrl: string;

    constructor(
        private readonly s3: S3Service,
        private readonly tenantContext: TenantContextService,
        configService: ConfigService<AllConfigType>
    ) {
        const { region, endpoint, s3: bucket } = configService.getOrThrow('aws', { infer: true });
        const origin = endpoint ? `${endpoint}/${bucket.bucketName}` : `https://${bucket.bucketName}.s3.${region}.amazonaws.com`;
        this.publicBaseUrl = (bucket.publicBaseUrl ?? origin).replace(/\/+$/, '');
    }

    async prepareUpload(dto: LogoUploadDto): Promise<LogoUploadResponse> {
        const file = `${ulid().toLowerCase()}.${LOGO_TYPES[dto.contentType]}`;
        const uploadUrl = await this.s3.getPresignedUploadUrl(isSvg(file) ? incomingKey(file) : publicKey(file), {
            contentType: dto.contentType,
            contentLength: dto.sizeBytes,
            expiresIn: UPLOAD_URL_TTL_SECONDS,
            signContentType: true
        });
        return { uploadUrl, publicUrl: this.publicUrlOf(file), expiresAt: new Date(Date.now() + UPLOAD_URL_TTL_SECONDS * 1000) };
    }

    /** Called before `brand.logo_url` is stored. A logo hosted elsewhere (the website analysis fills one in) is left alone. */
    async publish(logoUrl: string): Promise<void> {
        const prefix = this.publicUrlOf('');
        if (!logoUrl.startsWith(prefix)) {
            return;
        }
        const file = logoUrl.slice(prefix.length);
        if (!/^[0-9a-z]{26}\.(png|svg|jpg)$/.test(file)) {
            throw refused('brand.logo_url is not a logo uploaded through POST /v1/tenant/brand/logo-upload');
        }
        if (isSvg(file) && (await this.s3.exists(incomingKey(file)))) {
            await this.publishSvg(file);
            return;
        }
        if (!(await this.s3.exists(publicKey(file)))) {
            throw refused('The logo was never uploaded; ask for a new upload URL');
        }
    }

    private async publishSvg(file: string): Promise<void> {
        const { size } = await this.s3.getMetadata(incomingKey(file));
        if (size > MAX_LOGO_BYTES) {
            throw refused('The logo is larger than 1 MB');
        }
        const clean = sanitizeSvg((await this.s3.downloadAsBuffer(incomingKey(file))).toString('utf8'));
        if (!clean) {
            throw refused('The file is not an SVG drawing');
        }
        await this.s3.upload(publicKey(file), clean, { contentType: 'image/svg+xml', cacheControl: CACHE_CONTROL });
        await this.s3.delete(incomingKey(file));
    }

    private publicUrlOf(file: string): string {
        return `${this.publicBaseUrl}/tenants/${this.tenantContext.getTenantId()!}/${publicKey(file)}`;
    }
}

const isSvg = (file: string): boolean => file.endsWith('.svg');
const publicKey = (file: string): string => `brand/${file}`;
const incomingKey = (file: string): string => `brand/incoming/${file}`;

const refused = (message: string): BaseException => new BaseException('invalid_request', message, HttpStatus.BAD_REQUEST, 'brand.logo_url');
