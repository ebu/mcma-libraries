// Mask unknown headers too: applications may use their own credential names.
const diagnosticHeaders = new Set(["accept", "content-type", "content-length", "content-encoding"]);

export function sanitizeHttpHeaders(headers: Record<string, unknown> = {}): Record<string, string> {
    return Object.fromEntries(Object.entries(headers ?? {}).map(([name, value]) => [
        name, diagnosticHeaders.has(name.toLowerCase()) && typeof value === "string" ? value : "********"
    ]));
}

/** Drop query strings, fragments and URL credentials, including on relative request targets. */
export function sanitizeHttpUrl(url: string): string {
    const path = (url ?? "").split(/[?#]/, 1)[0];
    return path.replace(/^((?:[a-z][a-z0-9+.-]*:)?\/\/)[^/]*@/i, "$1");
}
