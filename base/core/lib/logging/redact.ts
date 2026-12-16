const credentialKeys = new Set([
    "authorization", "proxy-authorization", "x-api-key", "x-mcma-api-key",
    "x-amz-security-token", "cookie", "cookies", "set-cookie", "apikey",
    "access_token", "accesstoken", "password", "secretaccesskey", "sessiontoken"
]);

// Copy before formatting so neither util.format nor the circular fallback sees raw values.
export function redactLogValue(input: unknown): any {
    const extra = typeof process === "undefined" ? "" : process.env.MCMA_LOG_REDACT_KEYS ?? "";
    const additional = new Set(extra.toLowerCase().split(",").map(key => key.trim()).filter(Boolean));
    const seen = new WeakMap<object, unknown>();

    function copy(value: any, depth: number): any {
        if (typeof value === "function") return "[Function]";
        if (typeof value === "bigint") return value.toString();
        if (value === null || typeof value !== "object") return value;
        if (depth > 64) return "[Truncated]";
        if (seen.has(value)) return seen.get(value);
        if (value instanceof Error) return value.stack ?? value.message;
        if (value instanceof Date) return new Date(value.getTime());

        seen.set(value, "[Circular]");
        if (typeof value.toJSON === "function") {
            const json = value.toJSON();
            if (json !== value) {
                const result = copy(json, depth + 1);
                seen.set(value, result);
                return result;
            }
        }

        const result: any = Array.isArray(value) ? [] : {};
        seen.set(value, result);
        for (const key of Object.keys(value)) {
            const normalized = key.toLowerCase();
            const field = credentialKeys.has(normalized) || additional.has(normalized)
                ? "[REDACTED]" : copy(value[key], depth + 1);
            Object.defineProperty(result, key, { value: field, enumerable: true, writable: true, configurable: true });
        }
        return result;
    }

    try {
        return copy(input, 0);
    } catch {
        // A throwing getter or serializer must never cause a fallback to raw input.
        return "[Unserializable]";
    }
}
