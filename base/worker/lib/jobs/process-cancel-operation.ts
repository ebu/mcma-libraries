import { randomUUID } from "node:crypto";
import { ConfigVariables, Job, JobStatus, McmaException } from "@mcma/core";
import { getTableName } from "@mcma/data";
import { ProviderCollection } from "../provider-collection.js";
import { WorkerOperation } from "../worker-operation.js";
import { WorkerRequest } from "../worker-request.js";
import { JobProfileHandler } from "./job-profile-handler.js";
import { ProcessJobAssignmentHelper } from "./process-job-assignment-helper.js";

export interface ProcessCancelOptions<T extends Job = Job> {
    /** Stop backend work before the state transition. Must tolerate retries. */
    onCancel?: JobProfileHandler<T>;
    /** Defaults to cancel. Use throw to propagate hook failures without changing status. */
    onCancelError?: "cancel" | "throw";
}

export class ProcessCancelOperation<T extends Job = Job> implements WorkerOperation {
    constructor(private readonly options: ProcessCancelOptions<T> = {},
                private readonly configVariables = ConfigVariables.getInstance()) {
    }

    async accepts(_providers: ProviderCollection, request: WorkerRequest): Promise<boolean> {
        return request.operationName === "ProcessCancel";
    }

    async execute(providers: ProviderCollection, request: WorkerRequest, ctx?: any): Promise<void> {
        const id = request?.input?.jobAssignmentDatabaseId;
        if (typeof id !== "string" || !id.trim()) {
            throw new McmaException("request.input does not specify a jobAssignmentDatabaseId");
        }

        const table = await providers.dbTableProvider.get(getTableName(this.configVariables));
        const manager = providers.resourceManagerProvider.get(this.configVariables);
        const helper = new ProcessJobAssignmentHelper<T>(table, manager, request);
        const { onCancel, onCancelError } = this.options;

        // Serialize duplicate backend requests separately from the helper's update lock.
        const mutex = onCancel && table.createMutex({
            // Firestore adds a "mutexes/" prefix and expects collection/document pairs.
            name: "mcma-worker-cancel/" + encodeURIComponent(id),
            holder: randomUUID(),
            logger: request.logger
        });
        await mutex?.lock();
        try {
            if (onCancel) {
                if (!await helper.initializeForCancel()) return;
                try {
                    await onCancel(providers, helper, ctx);
                } catch (error) {
                    request.logger?.error("Backend cancellation failed for job assignment " + id);
                    if (onCancelError === "throw") throw error;
                }
            }

            // Preserve the latest stored output, including changes made while the hook ran.
            await helper.updateJobAssignmentStatus(JobStatus.Canceled);
        } finally {
            await mutex?.unlock();
        }
    }
}
