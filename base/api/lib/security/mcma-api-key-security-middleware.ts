import { SecretsProvider } from "@mcma/secrets";
import { McmaApiKeySecurityConfig } from "./mcma-api-key-security-config.js";
import { HttpMethod, HttpStatusCode, McmaApiMiddleware, McmaApiRequestContext } from "../http/index.js";
import { getApiSecurityConfigSecretId } from "../config-variables-ext.js";

export interface McmaApiKeySecurityMiddlewareConfig {
    apiSecurityConfigSecretId?: string;
    secretsProvider: SecretsProvider;
    /** First matching path per rule group wins unless additive permissions are explicitly enabled. */
    matchMode?: "first" | "any";
}

type Rule = { path: RegExp, methods: HttpMethod[] };
type Permissions = Map<string, Rule[]>;

export class McmaApiKeySecurityMiddleware implements McmaApiMiddleware {
    private permissions?: Promise<Permissions>;

    constructor(private config: McmaApiKeySecurityMiddlewareConfig) {
    }

    private async loadPermissions(context: McmaApiRequestContext): Promise<Permissions> {
        const id = this.config.apiSecurityConfigSecretId || getApiSecurityConfigSecretId(context.configVariables);
        const config = await this.config.secretsProvider.getAs<McmaApiKeySecurityConfig>(id);
        const permissions: Permissions = new Map();
        const patterns = new Map<string, RegExp>();
        for (const [key, rules] of Object.entries(config)) {
            if (!rules) continue;
            const compiled: Rule[] = [];
            for (const [source, methods] of Object.entries(rules)) {
                let pattern = patterns.get(source);
                if (!pattern) {
                    // Group even explicitly anchored alternatives so ^/a|/b$ cannot match a substring.
                    pattern = new RegExp(`^(?:${source})$`);
                    patterns.set(source, pattern);
                    if (!source.startsWith("^") || !source.endsWith("$")) {
                        (await context.getLogger(false))?.warn("API security pattern now matches the full path: %s", source);
                    }
                }
                if (!Array.isArray(methods)) throw new Error("Expected an array of HTTP methods in API security rules");
                compiled.push({ path: pattern, methods });
            }
            permissions.set(key, compiled);
        }
        return permissions;
    }

    private allows(rules: Rule[] | undefined, path: string, method: HttpMethod) {
        for (const rule of rules ?? []) {
            if (!rule.path.test(path)) continue;
            if (rule.methods.includes(HttpMethod.ANY) || rule.methods.includes(method)) return true;
            if (this.config.matchMode !== "any") return false;
        }
        return false;
    }

    async execute(requestContext: McmaApiRequestContext, next: (requestContext: McmaApiRequestContext) => Promise<void>) {
        // Share concurrent initial loads, but retry after a transient secret-provider failure.
        this.permissions ??= this.loadPermissions(requestContext).catch(error => {
            this.permissions = undefined;
            throw error;
        });
        const permissions = await this.permissions;
        const path = requestContext.request.path;
        const httpMethod = requestContext.request.httpMethod as HttpMethod;
        const apiKey = requestContext.request.headers["x-mcma-api-key"];

        if (this.allows(permissions.get("no-auth"), path, httpMethod)) {
            return next(requestContext);
        }

        if (!apiKey || apiKey === "no-auth" || apiKey === "valid-auth" || !permissions.has(apiKey)) {
            requestContext.setResponseError(HttpStatusCode.Unauthorized);
            return;
        }

        if (this.allows(permissions.get("valid-auth"), path, httpMethod)) {
            return next(requestContext);
        }

        if (this.allows(permissions.get(apiKey), path, httpMethod)) {
            return next(requestContext);
        }

        requestContext.setResponseError(HttpStatusCode.Forbidden);
    };
}

