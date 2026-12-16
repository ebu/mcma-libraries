import assert from "node:assert/strict";
import { test } from "node:test";
import { ConsoleLogger, LogEvent, Logger, LogLevel, McmaException } from "../../dist/index.js";

class CapturingLogger extends Logger {
    events: LogEvent[] = [];
    constructor() { super("test", "request-1", { id: "tracker-1", label: "copy", custom: { jobId: "job-1", id: "custom-id" } }); }
    protected writeLogEvent(event: LogEvent): void { this.events.push(event); }
}

test("structured logging preserves nested diagnostics, dates, URLs, and inputs", () => {
    const logger = new CapturingLogger();
    const url = "https://bucket.s3.amazonaws.com/video.mp4?X-Amz-Credential=test&X-Amz-Security-Token=test&X-Amz-Signature=test";
    const message = Object.freeze({ jobId: "job-1", requests: Object.freeze([{ status: 200 }]), date: new Date("2026-01-01T00:00:00Z"), url });
    const before = JSON.stringify(message);
    logger.debug(message);
    const output = JSON.parse(logger.events[0].toString());
    assert.deepEqual(output.message, JSON.parse(before));
    assert.equal(output.requestId, "request-1");
    assert.equal(output.trackerId, "tracker-1");
    assert.equal(output.trackerJobId, "job-1");
    assert.equal(output.trackerCustomId, undefined);
    assert.equal(JSON.stringify(message), before);
});

test("all public log methods retain their level and type", () => {
    const logger = new CapturingLogger();
    const cases: [keyof Logger, number, string][] = [
        ["fatal", 100, "FATAL"], ["error", 200, "ERROR"], ["warn", 300, "WARN"],
        ["info", 400, "INFO"], ["debug", 500, "DEBUG"],
        ["functionStart", 450, "FUNCTION_START"], ["functionEnd", 450, "FUNCTION_END"],
        ["jobStart", 400, "JOB_START"], ["jobUpdate", 400, "JOB_UPDATE"], ["jobEnd", 400, "JOB_END"]
    ];
    for (const [method, level, type] of cases) {
        (logger[method] as (message: string) => void)("hello");
        const event = logger.events[logger.events.length - 1];
        assert.equal(event.level, level);
        assert.equal(event.type, type);
    }
});

test("string formatting and multiple structured arguments retain existing behavior", () => {
    const logger = new CapturingLogger();
    logger.info("job %s: %j", "job-1", { status: "done" });
    assert.equal(JSON.parse(logger.events[0].toString()).message, 'job job-1: {"status":"done"}');
    logger.info({ jobId: "job-1" }, { status: "done" }, 42);
    assert.deepEqual(JSON.parse(logger.events[1].toString()).message, [{ jobId: "job-1" }, { status: "done" }, 42]);
});

test("errors preserve stack details", () => {
    const logger = new CapturingLogger();
    const error = new Error("copy failed");
    logger.error(error);
    assert.equal(JSON.parse(logger.events[0].toString()).message, error.stack);
});

test("cyclic messages use a diagnostic fallback without mutating input", () => {
    const message: { jobId: string, self?: unknown } = { jobId: "job-1" };
    message.self = message;
    const logger = new CapturingLogger();
    logger.debug(message);
    const output = JSON.parse(logger.events[0].toString());
    assert.equal(typeof output.message, "string");
    assert.match(output.message, /job-1/);
    assert.equal(message.self, message);
});

test("console logger emits valid JSON to the appropriate stream", t => {
    const stdout = t.mock.method(console, "log", (..._args: any[]) => {});
    const stderr = t.mock.method(console, "error", (..._args: any[]) => {});
    const warnings = t.mock.method(console, "warn", (..._args: any[]) => {});
    const logger = new ConsoleLogger("console-test", "request-1");
    logger.info({ jobId: "job-1" });
    logger.warn("warning");
    logger.error("failure");
    logger.log(0, "DISABLED", "hidden");
    assert.equal(stdout.mock.callCount(), 1);
    assert.equal(warnings.mock.callCount(), 1);
    assert.equal(stderr.mock.callCount(), 1);
    assert.equal(JSON.parse(stdout.mock.calls[0].arguments[0]).message.jobId, "job-1");
    assert.equal(JSON.parse(stderr.mock.calls[0].arguments[0]).level, LogLevel.Error);
});

test("credential fields are masked before serialization and formatting", () => {
    const logger = new CapturingLogger();
    const headers = Object.freeze({ "X-MCMA-API-KEY": "secret-api", Authorization: "secret-auth",
        "x-api-key": "secret-key", "Proxy-Authorization": "secret-proxy", "X-Amz-Security-Token": "secret-token",
        "Set-Cookie": ["secret-cookie"], Cookie: "secret-cookie", Accept: "text/plain" });
    const input = { multiValueHeaders: headers, nested: [{ toJSON: () => ({ config: { headers } }) }] };
    logger.info(input);
    logger.error("failed %j %o", input, input);
    logger.warn({ input }, headers);
    for (const event of logger.events) {
        assert.doesNotMatch(event.toString(), /secret-/);
        assert.match(event.toString(), /REDACTED/);
        assert.match(event.toString(), /text\/plain/);
    }
    assert.equal(logger.events[0].flatten().message.nested[0].config.headers.Authorization, "[REDACTED]");
    assert.equal(headers.Authorization, "secret-auth");
});

test("configured keys extend default redaction through wrapped exceptions", () => {
    const previous = process.env.MCMA_LOG_REDACT_KEYS;
    try {
        process.env.MCMA_LOG_REDACT_KEYS = " Ocp-Apim-Subscription-Key, clientSecret ";
        const context = { headers: { "ocp-apim-subscription-key": "secret-extra", authorization: "secret-auth" },
            ClientSecret: "secret-client", status: 403 };
        const cause = new McmaException("inner", undefined, context);
        const outer = new McmaException("outer", cause, { nested: context });
        const logger = new CapturingLogger();
        logger.error(outer);
        logger.error("failure %o", outer);
        logger.error({ outer });
        for (const value of [cause.stack!, outer.stack!, outer.toString(true), ...logger.events.map(e => e.toString())]) {
            assert.doesNotMatch(value, /secret-/);
            assert.match(value, /403/);
        }
        assert.equal(cause.context, context);
        assert.equal(context.ClientSecret, "secret-client");
    } finally {
        if (previous === undefined) delete process.env.MCMA_LOG_REDACT_KEYS;
        else process.env.MCMA_LOG_REDACT_KEYS = previous;
    }
});

test("circular fallback and throwing serializers cannot restore credential values", () => {
    const logger = new CapturingLogger();
    const cyclic: any = { Cookie: "secret-cookie", jobId: "job-1" };
    cyclic.self = cyclic;
    logger.debug(cyclic);
    logger.debug({ toJSON() { throw Error("secret-serializer"); }, authorization: "secret-auth" });
    assert.match(logger.events[0].toString(), /Circular/);
    for (const event of logger.events) assert.doesNotMatch(event.toString(), /secret-/);
});
