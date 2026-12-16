import { redactLogValue } from "./logging/redact.js";
import { Utils } from "./utils.js";

export class McmaException extends Error {
    public originalStack: string;

    constructor(public message: string, public cause?: Error, public context?: any, private readonly omitCauseFromLogs = false) {
        super(message);
        this.cause = cause;
        this.context = context;

        this.originalStack = this.stack;
        this.stack = this.toString(true);
    }

    toString(includeDetails = false): string {
        let ret = "";

        let c: any = this;
        const seen = new Set<unknown>();
        while (c && !seen.has(c)) {
            seen.add(c);
            if (includeDetails && c.originalStack) {
                ret += c.originalStack;
            } else if (includeDetails && c.stack) {
                ret += c.stack;
            } else {
                ret += "Error: " + (c.message ?? c);
            }

            if (includeDetails && c.context) {
                ret += "\nContext:\n" + Utils.stringify(redactLogValue(c.context));
            }

            if (c instanceof McmaException && c.omitCauseFromLogs) break;
            c = c.cause;
            if (c) {
                ret += "\nCaused by:\n";
            }
        }

        return ret;
    }
}

