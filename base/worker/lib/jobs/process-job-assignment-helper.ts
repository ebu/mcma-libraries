import { randomUUID } from "node:crypto";
import { isFinalJobStatus, Job, JobAssignment, JobParameterBag, JobProfile, JobStatus, Logger, McmaException, ProblemDetail, ProblemDetailProperties, Utils } from "@mcma/core";
import { DocumentDatabaseTable } from "@mcma/data";
import { ResourceManager } from "@mcma/client";

import { WorkerRequest } from "../worker-request.js";

export class ProcessJobAssignmentHelper<T extends Job> {
    private _jobAssignment: JobAssignment;
    private _job: T;
    private _profile: JobProfile;

    public readonly jobAssignmentDatabaseId: string;

    constructor(
        public readonly dbTable: DocumentDatabaseTable,
        public readonly resourceManager: ResourceManager,
        public readonly workerRequest: WorkerRequest
    ) {
        this.jobAssignmentDatabaseId = workerRequest.input.jobAssignmentDatabaseId;
    }

    get logger(): Logger | undefined {
        return this.workerRequest.logger;
    }

    get jobAssignment() {
        return this._jobAssignment;
    }

    get job() {
        return this._job;
    }

    get profile() {
        return this._profile;
    }

    get jobInput() {
        return this._job.jobInput;
    }

    get jobOutput() {
        return this._job.jobOutput;
    }

    async initialize(initialStatus?: JobStatus) {
        if (initialStatus) {
            this._jobAssignment = await this.updateJobAssignmentStatus(initialStatus);
        } else {
            this._jobAssignment = (await this.readSnapshot()).document;
        }

        await this.loadJobAndProfile();
    }

    /** Skip remote job and profile lookups for an already final assignment. */
    async initializeForCancel(): Promise<boolean> {
        this._jobAssignment = (await this.readSnapshot()).document;
        if (isFinalJobStatus(this._jobAssignment.status)) return false;
        await this.loadJobAndProfile();
        return true;
    }

    private async loadJobAndProfile() {
        this._job = await this.resourceManager.get<T>(this._jobAssignment.jobId);
        this._profile = await this.resourceManager.get<JobProfile>(this._job.jobProfileId);

        this._job.jobInput = new JobParameterBag(this._job.jobInput);
        this._job.jobOutput = new JobParameterBag(this._jobAssignment.jobOutput);
    }

    validateJob(strictInputValidation = false): void {
        if (this._profile.inputParameters) {
            const missingInputParams = [];
            const input = this.jobInput;
            for (const { parameterName } of this._profile.inputParameters) {
                if (!Object.prototype.hasOwnProperty.call(input, parameterName)) {
                    missingInputParams.push(parameterName);
                } else if (strictInputValidation) {
                    const value = input[parameterName];
                    if (value == null || (typeof value === "string" && !value.trim()) ||
                        (Array.isArray(value) && value.length === 0)) {
                        missingInputParams.push(parameterName);
                    }
                }
            }
            if (missingInputParams.length > 0) {
                throw new McmaException("One or more required input parameters are missing from the job: " + missingInputParams.join(", "));
            }
        }
    }

    async complete(): Promise<JobAssignment> {
        return await this.applyUpdate(
            ja => {
                ja.status = JobStatus.Completed;
                ja.progress = 100;
                ja.jobOutput = this._job?.jobOutput;
            },
            true, JobStatus.Completed);
    }

    async fail(error: ProblemDetailProperties): Promise<JobAssignment> {
        return await this.applyUpdate(
            ja => {
                ja.status = JobStatus.Failed;
                ja.error = new ProblemDetail(error);
                ja.jobOutput = this._job?.jobOutput;
            },
            true, JobStatus.Failed);
    }

    async cancel(): Promise<JobAssignment> {
        return await this.applyUpdate(
            ja => {
                ja.status = JobStatus.Canceled;
                ja.jobOutput = this._job?.jobOutput;
            },
            true, JobStatus.Canceled);
    }

    async updateJobAssignmentOutput(): Promise<JobAssignment> {
        return await this.applyUpdate(ja => ja.jobOutput = this._job?.jobOutput, true, "output");
    }

    async updateJobAssignmentStatus(status: JobStatus): Promise<JobAssignment> {
        return await this.applyUpdate(
            ja => {
                ja.status = status;
            },
            true, status);
    }

    async updateJobAssignment(update: (jobAssigment: JobAssignment) => void, sendNotification: boolean = false): Promise<JobAssignment> {
        return this.applyUpdate(update, sendNotification, "custom update");
    }

    private async applyUpdate(update: (assignment: JobAssignment) => void, notify: boolean, attempted: string) {
        if (typeof update !== "function") {
            throw new McmaException("update must be a function that modifies the JobAssignment.");
        }

        const id = this.jobAssignmentDatabaseId;
        // Older table implementations serialize cooperating helpers independently of service locks.
        const mutex = this.dbTable.readForUpdate ? undefined : this.dbTable.createMutex({
            name: "mcma-worker-update:" + id, holder: randomUUID(), logger: this.logger
        });
        await mutex?.lock();
        let assignment: JobAssignment;
        try {
            for (let conflicts = 0; ; conflicts++) {
                const snapshot = await this.readSnapshot();
                assignment = snapshot.document;
                if (isFinalJobStatus(assignment.status)) {
                    this._jobAssignment = assignment;
                    this.logger?.info(`Skipping ${attempted} for job assignment ${id} in final state ${assignment.status}`);
                    return assignment;
                }
                if (conflicts >= 10) {
                    throw new McmaException("Too many concurrent updates to job assignment " + id);
                }

                update(assignment);
                assignment.dateModified = new Date();
                if (await snapshot.tryReplace(assignment)) break;
                await Utils.sleep(10 * (conflicts + 1));
            }
            this._jobAssignment = assignment;
        } finally {
            await mutex?.unlock();
        }

        if (notify && this.resourceManager && assignment.notificationEndpoint) {
            await this.resourceManager.sendNotification(assignment);
        }
        return assignment;
    }

    private async readSnapshot() {
        const id = this.jobAssignmentDatabaseId;
        for (const delay of [0, 5, 10, 15]) {
            if (delay) {
                this.logger?.warn(`Job assignment ${id} unavailable. Retrying in ${delay} seconds`);
                await Utils.sleep(delay * 1000);
            }
            if (this.dbTable.readForUpdate) {
                const snapshot = await this.dbTable.readForUpdate<JobAssignment>(id);
                if (snapshot) return snapshot;
            } else {
                const document = await this.dbTable.get<JobAssignment>(id);
                if (document) return {
                    document,
                    tryReplace: async (next: JobAssignment) => {
                        await this.dbTable.put(id, next);
                        return true;
                    }
                };
            }
        }
        throw new McmaException("JobAssignment with id '" + id + "' not found.");
    }

    async sendNotification(): Promise<void> {
        if (this.resourceManager && this._jobAssignment.notificationEndpoint) {
            await this.resourceManager.sendNotification(this._jobAssignment);
        }
    }
}
