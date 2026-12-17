import { isFinalJobStatus, ConfigVariables, Job, JobStatus, McmaException, McmaResourceType, ProblemDetail, Utils } from "@mcma/core";
import { getTableName } from "@mcma/data";
import { ProcessJobAssignmentHelper } from "./process-job-assignment-helper.js";
import { ProviderCollection } from "../provider-collection.js";
import { WorkerRequest } from "../worker-request.js";
import { JobProfileHandler } from "./job-profile-handler.js";
import { ProcessJobProfile } from "./process-job-profile.js";

export interface ProcessJobAssignmentOptions {
    initialJobStatus?: JobStatus;
    /** Problem details for exceptions thrown by the profile handler only. */
    genericErrorType?: string;
    genericErrorTitle?: string;
    /** Reject nullish values, blank strings and empty arrays for required inputs. */
    strictInputValidation?: boolean;
}

export class ProcessJobAssignmentOperation<T extends Job> {
    private readonly jobType: string;
    private profiles: ProcessJobProfile<T>[] = [];

    private readonly options: ProcessJobAssignmentOptions;

    constructor(jobType: McmaResourceType<T>, statusOrOptions: JobStatus | ProcessJobAssignmentOptions = JobStatus.Running,
                private configVariables = ConfigVariables.getInstance()) {
        this.options = statusOrOptions && typeof statusOrOptions === "object"
            ? { ...statusOrOptions }
            : { initialJobStatus: statusOrOptions as JobStatus };
        jobType = Utils.getTypeName(jobType);
        if (!jobType) {
            throw new McmaException("Worker job helper requires a valid job type to be specified.");
        }
        this.jobType = jobType;
    }

    addProfile(profileName: string, handler: JobProfileHandler<T>): this;
    addProfile(profile: ProcessJobProfile<T>): this;
    addProfile(profile: string | ProcessJobProfile<T>, handler?: JobProfileHandler<T>) {
        if (typeof profile === "string") {
            profile = {
                name: profile,
                execute: handler,
            };
        }

        if (typeof profile !== "object" || typeof profile.name !== "string" || typeof profile.execute !== "function") {
            throw new McmaException("Invalid profile supplied");
        }

        this.profiles.push(profile);

        return this;
    }

    async accepts(providers: ProviderCollection, workerRequest: WorkerRequest): Promise<boolean> {
        return workerRequest.operationName === "ProcessJobAssignment";
    }

    async execute(providers: ProviderCollection, workerRequest: WorkerRequest, ctx?: any) {
        if (!workerRequest) {
            throw new McmaException("request must be provided");
        }
        if (!workerRequest.input) {
            throw new McmaException("request.input is required.");
        }
        if (!workerRequest.input.jobAssignmentDatabaseId) {
            throw new McmaException("request.input does not specify a jobAssignmentDatabaseId");
        }

        const dbTable = await providers.dbTableProvider.get(getTableName(this.configVariables));
        const resourceManager = providers.resourceManagerProvider.get(this.configVariables);

        const jobAssignmentHelper = new ProcessJobAssignmentHelper<T>(dbTable, resourceManager, workerRequest);

        try {
            workerRequest.logger?.info("Initializing job helper...");

            const { initialJobStatus = JobStatus.Running } = this.options;
            await jobAssignmentHelper.initialize(initialJobStatus);

            if (isFinalJobStatus(jobAssignmentHelper.jobAssignment.status)) {
                workerRequest.logger?.info(`Skipping handler for job assignment ${jobAssignmentHelper.jobAssignmentDatabaseId} in final state ${jobAssignmentHelper.jobAssignment.status}`);
                return;
            }

            workerRequest.logger?.info("Validating job...");

            if (jobAssignmentHelper.job["@type"] !== this.jobType) {
                return await this.failJobWithMessage(jobAssignmentHelper, workerRequest, "Job has type '" + jobAssignmentHelper.job["@type"] + "', which does not match expected job type '" + this.jobType + "'.");
            }

            const matchedProfile = this.profiles.find(p => jobAssignmentHelper.profile.name === p.name);
            if (!matchedProfile) {
                return await this.failJobWithMessage(jobAssignmentHelper, workerRequest, "Job profile '" + jobAssignmentHelper.profile.name + "' is not supported.");
            }

            jobAssignmentHelper.validateJob(this.options.strictInputValidation);

            workerRequest.logger?.info("Found handler for job profile '" + jobAssignmentHelper.profile.name + "'");

            try {
                await matchedProfile.execute(providers, jobAssignmentHelper, ctx);
            } catch (error) {
                return await this.failJobOnException(jobAssignmentHelper, workerRequest, error, this.options);
            }

            workerRequest.logger?.info("Handler for job profile '" + jobAssignmentHelper.profile.name + "' completed");
        } catch (e) {
            await this.failJobOnException(jobAssignmentHelper, workerRequest, e);
        }
    }

    private async failJobOnException(jobAssignmentHelper: ProcessJobAssignmentHelper<T>, workerRequest: WorkerRequest, error: any, options?: ProcessJobAssignmentOptions) {
        workerRequest.logger?.error(error);
        await this.failJobWithMessage(jobAssignmentHelper, workerRequest, error?.message ?? String(error), options);
    }

    private async failJobWithMessage(jobAssignmentHelper: ProcessJobAssignmentHelper<T>, workerRequest: WorkerRequest, message: string, options?: ProcessJobAssignmentOptions) {
        workerRequest.logger?.error(message);
        try {
            await jobAssignmentHelper.fail(new ProblemDetail({
                type: options?.genericErrorType?.trim() || "uri://mcma.ebu.ch/rfc7807/generic-job-failure",
                title: options?.genericErrorTitle?.trim() || "Generic job failure",
                detail: message
            }));
        } catch (inner) {
            workerRequest.logger?.error(inner);
        }
    }
}
