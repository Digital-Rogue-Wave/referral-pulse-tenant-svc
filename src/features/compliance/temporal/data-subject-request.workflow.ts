import { CancellationScope, isCancellation, proxyActivities, sleep } from '@temporalio/workflow';

import { EXPORT_KEPT_FOR, type DataSubjectRequestActivities, type DataSubjectRequestWorkflowInput } from './data-subject-request.contract';

// No attempt limit: a service that is down for a day is asked again, up to hourly, until the deadline.
const { resolveSubject, askService, completeRequest, failRequest, purgeExport } = proxyActivities<DataSubjectRequestActivities>({
    startToCloseTimeout: '3 minutes',
    retry: { initialInterval: '10 seconds', backoffCoefficient: 2, maximumInterval: '1 hour' }
});

/**
 * One data-subject request (v5.7 Product R-CPL-02): resolve the person, ask every service at once, close when every
 * receipt is in. The legal deadline (one month) closes it as failed when a service never answered.
 */
export async function dataSubjectRequestWorkflow(input: DataSubjectRequestWorkflowInput): Promise<'completed' | 'failed'> {
    const ref = { requestId: input.requestId, tenantId: input.tenantId };
    try {
        await CancellationScope.withTimeout(input.timeToAnswerMs, async () => {
            await resolveSubject(ref);
            await Promise.all(input.services.map((service) => askService(ref, service)));
        });
    } catch (error) {
        if (!isCancellation(error)) {
            throw error;
        }
        await CancellationScope.nonCancellable(() => failRequest(ref));
        return 'failed';
    }
    const { exported } = await completeRequest(ref);
    if (exported) {
        await sleep(EXPORT_KEPT_FOR);
        await purgeExport(ref);
    }
    return 'completed';
}
