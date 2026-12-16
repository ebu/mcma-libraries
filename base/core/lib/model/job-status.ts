export enum JobStatus {
    New = "New",
    Pending = "Pending",
    Assigned = "Assigned",
    Queued = "Queued",
    Scheduled = "Scheduled",
    Running = "Running",
    Completed = "Completed",
    Failed = "Failed",
    Canceled = "Canceled",
}

export function isFinalJobStatus(status: JobStatus): boolean {
    return status === JobStatus.Completed || status === JobStatus.Failed || status === JobStatus.Canceled;
}
