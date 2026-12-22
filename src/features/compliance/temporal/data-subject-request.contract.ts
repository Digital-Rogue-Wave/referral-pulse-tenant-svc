/** Types only: this file is bundled into Temporal's workflow sandbox. */
export interface DataSubjectRequestWorkflowInput {
    requestId: string;
    tenantId: string;
    /** The services to ask, fixed when the request starts. */
    services: string[];
    /** How long the services have to answer. */
    timeToAnswerMs: number;
}

interface RequestRef {
    requestId: string;
    tenantId: string;
}

export interface DataSubjectRequestActivities {
    resolveSubject(ref: RequestRef): Promise<void>;
    askService(ref: RequestRef, service: string): Promise<void>;
    completeRequest(ref: RequestRef): Promise<{ exported: boolean }>;
    failRequest(ref: RequestRef): Promise<void>;
    purgeExport(ref: RequestRef): Promise<void>;
}

/** Temporal keeps an export this long (API §3.15), then deletes it. */
export const EXPORT_KEPT_FOR = '7 days';
