import { Injectable } from '@nestjs/common';

import { S3Service } from '@common/storage/s3.service';
import { TenantContextService } from '@common/tenant-aware/tenant-context.service';
import { exportExpiresAt } from '@domains/compliance';

const PREFIX = 'data-subject-requests';

/** The JSON files of an access or portability request: one part per service, then the whole. Purged after 7 days. */
@Injectable()
export class DataSubjectExportStore {
    constructor(
        private readonly s3: S3Service,
        private readonly tenantContext: TenantContextService
    ) {}

    async savePart(tenantId: string, requestId: string, service: string, data: Record<string, unknown>): Promise<string> {
        return this.save(tenantId, `${PREFIX}/${requestId}/${service}.json`, data);
    }

    /** Joins the parts into the file the Owner downloads. */
    async join(
        tenantId: string,
        request: { id: string; type: string; reference: string | null },
        parts: ReadonlyArray<{ service: string; exportRef: string }>
    ): Promise<string> {
        const services = await this.inTenant(tenantId, async () =>
            Promise.all(
                parts.map(
                    async ({ service, exportRef }) => [service, JSON.parse((await this.s3.downloadAsBuffer(exportRef)).toString('utf8'))] as const
                )
            )
        );
        return this.save(tenantId, `${PREFIX}/${request.id}/export.json`, {
            request_id: request.id,
            type: request.type,
            reference: request.reference,
            generated_at: new Date().toISOString(),
            services: Object.fromEntries(services)
        });
    }

    /** Signed for what is left of the 7 days; null once they are over. */
    async url(tenantId: string, exportRef: string, completedAt: Date): Promise<string | null> {
        const expiresIn = Math.floor((exportExpiresAt(completedAt).getTime() - Date.now()) / 1000);
        if (expiresIn <= 0) {
            return null;
        }
        return this.inTenant(tenantId, () =>
            this.s3.getPresignedDownloadUrl(exportRef, { expiresIn, contentType: 'application/json', contentDisposition: 'attachment' })
        );
    }

    async purge(tenantId: string, exportRefs: readonly string[]): Promise<void> {
        await this.inTenant(tenantId, async () => {
            await Promise.all(exportRefs.map((exportRef) => this.s3.delete(exportRef)));
        });
    }

    private async save(tenantId: string, key: string, content: Record<string, unknown>): Promise<string> {
        await this.inTenant(tenantId, () => this.s3.upload(key, JSON.stringify(content), { contentType: 'application/json' }));
        return key;
    }

    private async inTenant<T>(tenantId: string, work: () => Promise<T>): Promise<T> {
        return this.tenantContext.runWithContext({ ...this.tenantContext.snapshot(), tenantId }, work);
    }
}
