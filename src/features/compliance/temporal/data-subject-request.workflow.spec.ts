import { TestWorkflowEnvironment } from '@temporalio/testing';
import { Worker } from '@temporalio/worker';

import type { DataSubjectRequestWorkflowInput } from './data-subject-request.contract';

const DAY = 86_400_000;
const INPUT: DataSubjectRequestWorkflowInput = { requestId: 'r1', tenantId: 't1', services: ['referral', 'reward'], timeToAnswerMs: 30 * DAY };
const REF = { requestId: 'r1', tenantId: 't1' };

describe('dataSubjectRequestWorkflow', () => {
    let env: TestWorkflowEnvironment;
    beforeAll(async () => {
        env = await TestWorkflowEnvironment.createTimeSkipping();
    }, 120_000);
    afterAll(async () => env.teardown());

    const activities = (overrides: Record<string, jest.Mock> = {}) => ({
        resolveSubject: jest.fn().mockResolvedValue(undefined),
        askService: jest.fn().mockResolvedValue(undefined),
        completeRequest: jest.fn().mockResolvedValue({ exported: false }),
        failRequest: jest.fn().mockResolvedValue(undefined),
        purgeExport: jest.fn().mockResolvedValue(undefined),
        ...overrides
    });

    const run = async (id: string, mocks: ReturnType<typeof activities>) => {
        const taskQueue = `data-subject-${id}`;
        const worker = await Worker.create({
            connection: env.nativeConnection,
            taskQueue,
            workflowsPath: require.resolve('./data-subject-request.workflow'),
            activities: mocks
        });
        return worker.runUntil(env.client.workflow.execute('dataSubjectRequestWorkflow', { workflowId: id, taskQueue, args: [INPUT] }));
    };

    it('resolves the person before any service is asked, then completes', async () => {
        const mocks = activities();

        await expect(run('happy', mocks)).resolves.toBe('completed');

        expect(mocks.resolveSubject.mock.invocationCallOrder[0]!).toBeLessThan(mocks.askService.mock.invocationCallOrder[0]!);
        expect(mocks.askService.mock.calls.map(([, service]) => service).sort()).toEqual(['referral', 'reward']);
        expect(mocks.completeRequest).toHaveBeenCalledWith(REF);
        expect(mocks.purgeExport).not.toHaveBeenCalled();
    }, 120_000);

    it('asks a service that is down again until it answers', async () => {
        const askService = jest.fn().mockRejectedValueOnce(new Error('503')).mockRejectedValueOnce(new Error('503')).mockResolvedValue(undefined);

        await expect(run('retries', activities({ askService }))).resolves.toBe('completed');

        expect(askService).toHaveBeenCalledTimes(4);
    }, 120_000);

    it('closes the request as failed when a service never answered by the deadline', async () => {
        const mocks = activities({
            askService: jest.fn((_ref: unknown, service: string) => (service === 'reward' ? Promise.reject(new Error('down')) : Promise.resolve()))
        });

        await expect(run('deadline', mocks)).resolves.toBe('failed');

        expect(mocks.failRequest).toHaveBeenCalledWith(REF);
        expect(mocks.completeRequest).not.toHaveBeenCalled();
    }, 120_000);

    it('purges an export seven days after it was made', async () => {
        const mocks = activities({ completeRequest: jest.fn().mockResolvedValue({ exported: true }) });

        await expect(run('export', mocks)).resolves.toBe('completed');

        expect(mocks.purgeExport).toHaveBeenCalledWith(REF);
    }, 120_000);
});
