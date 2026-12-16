import * as util from "util";
import { McmaTrackerProperties } from "../model/index.js";
import { redactLogValue } from "./redact.js";

export class LogEvent {

    constructor(public type: string,
                public level: number,
                public source: string,
                public requestId: string,
                public timestamp: Date,
                public message: any,
                public tracker?: McmaTrackerProperties) {
    }

    flatten(): { [key: string]: any } {
        const message = redactLogValue(this.message);
        const logEventEntry: { [key: string]: any } = {
            type: this.type,
            level: this.level,
            source: this.source,
            requestId: this.requestId,
            timestamp: this.timestamp,
            message,
            trackerId: this.tracker?.id,
            trackerLabel: this.tracker?.label,
        };

        // Custom tracker fields can originate in untrusted request bodies.
        const jobId = this.tracker?.custom?.jobId;
        if (typeof jobId === "string") {
            logEventEntry.trackerJobId = jobId;
        }

        return logEventEntry;
    }

    toString(): string {
        const logEventEntry = this.flatten();
        try {
            return JSON.stringify(logEventEntry, null, 2);
        } catch {
            try {
                logEventEntry.message = util.inspect(logEventEntry.message, { customInspect: false });
            } catch {
                logEventEntry.message = "[Unserializable]";
            }
        }

        return JSON.stringify(logEventEntry, null, 2);
    }
}
