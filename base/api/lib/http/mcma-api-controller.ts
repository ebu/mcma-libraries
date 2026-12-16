import { HttpStatusCode } from "./http-statuses.js";
import { McmaApiRouteCollection } from "../routing/index.js";
import { McmaApiRequestContext } from "./mcma-api-request-context.js";
import { McmaApiError } from "./mcma-api-error.js";
import { McmaApiMiddleware } from "./mcma-api-middleware.js";
import { Logger, Utils, sanitizeHttpHeaders, sanitizeHttpUrl } from "@mcma/core";

export interface McmaRequestLog {
    id: string;
    httpMethod: string;
    path: string;
    headers: Record<string, string>;
}

/** Default: debug logging. A callback replaces the default and receives only diagnostic fields. */
export type McmaRequestLogging = boolean | ((logger: Logger, request: McmaRequestLog) => void | Promise<void>);

function getDefaultResponseHeaders() {
    return {
        "Date": new Date().toUTCString(),
        "Content-Type": "application/json",
        "Access-Control-Allow-Origin": "*"
    };
}

export class McmaApiController {
    private readonly pipeline: (requestContext: McmaApiRequestContext) => Promise<void>;

    constructor(private readonly routes?: McmaApiRouteCollection, middleware?: McmaApiMiddleware[],
                private readonly requestLogging: McmaRequestLogging = true) {
        this.routes = this.routes || new McmaApiRouteCollection();

        this.pipeline = this.processRoute.bind(this);
        if (Array.isArray(middleware)) {
            for (let i = middleware.length - 1; i >= 0; i--) {
                const mw = middleware[i];
                const pipeline = this.pipeline;
                this.pipeline = async (requestContext: McmaApiRequestContext) => {
                    await mw.execute(requestContext, pipeline);
                };
            }
        }
    }

    async handleRequest(requestContext: McmaApiRequestContext): Promise<void> {
        const request = requestContext.request;
        const response = requestContext.response;

        response.headers = getDefaultResponseHeaders();
        await this.logRequest(requestContext);

        try {
            await this.pipeline(requestContext);
        } catch (error) {
            const logger = await requestContext.getLogger();
            logger?.error(error);

            response.statusCode = HttpStatusCode.InternalServerError;
            response.headers = getDefaultResponseHeaders();
            response.body = new McmaApiError({
                status: response.statusCode,
                message: error.message,
                path: request.path
            });
        }
    }

    private async logRequest(context: McmaApiRequestContext): Promise<void> {
        if (!this.requestLogging) return;
        try {
            // Tracker metadata can contain arbitrary values from the body or headers.
            const logger = await context.getLogger(false);
            if (!logger) return;
            const { id, httpMethod, path, headers } = context.request;
            const details = { id, httpMethod, path: sanitizeHttpUrl(path), headers: sanitizeHttpHeaders(headers) };
            if (typeof this.requestLogging === "function") {
                await this.requestLogging(logger, details);
            } else {
                logger.debug(details);
            }
        } catch {
            // Logging must not interrupt routing or expose the failed callback's input.
        }
    }

    private async processRoute(requestContext: McmaApiRequestContext): Promise<void> {
        const request = requestContext.request;
        const response = requestContext.response;

        let pathMatched = false;
        let methodMatched = false;
        let requestBodyOK = true;

        if (request.body && typeof request.body === "string" && request.headers[Object.keys(request.headers).find(h => h.toLowerCase() === "content-type")]?.toLowerCase().startsWith("application/json")) {
            try {
                request.body = JSON.parse(request.body, Utils.reviver);
            } catch (error) {
                response.statusCode = HttpStatusCode.BadRequest;
                response.body = new McmaApiError({
                    status: response.statusCode,
                    message: error.message,
                    path: request.path
                });
                requestBodyOK = false;
            }
        }

        if (requestBodyOK) {
            let methodsAllowed = "";

            for (const route of this.routes) {
                if (route.template.test(request.path, { strict: true })) {
                    pathMatched = true;

                    if (methodsAllowed) {
                        methodsAllowed += ", ";
                    }
                    methodsAllowed += route.httpMethod;

                    if (route.httpMethod === request.httpMethod) {
                        methodMatched = true;

                        request.pathVariables = route.template.fromUri(request.path, { strict: true });

                        await route.handler(requestContext);
                        break;
                    }
                }
            }

            if (!pathMatched) {
                response.statusCode = HttpStatusCode.NotFound;
                response.headers = getDefaultResponseHeaders();
                response.body = new McmaApiError({
                    status: response.statusCode,
                    message: "Resource not found on path '" + request.path + "'.",
                    path: request.path
                });
            } else if (!methodMatched) {
                if (!methodsAllowed.includes("OPTIONS")) {
                    if (methodsAllowed) {
                        methodsAllowed += ", ";
                    }
                    methodsAllowed += "OPTIONS";
                }

                if (request.httpMethod === "OPTIONS") {
                    response.statusCode = HttpStatusCode.OK;
                    response.headers = getDefaultResponseHeaders();

                    let corsMethod;
                    let corsHeaders;

                    // checking if its a CORS pre-flight request
                    for (const prop in request.headers) {
                        if (request.headers.hasOwnProperty(prop)) {
                            if (prop.toLowerCase() === "access-control-request-method") {
                                corsMethod = request.headers[prop];
                            }
                            if (prop.toLowerCase() === "access-control-request-headers") {
                                corsHeaders = request.headers[prop];
                            }
                        }
                    }

                    if (corsMethod) { // handling CORS pre-flight request
                        response.headers["Access-Control-Allow-Methods"] = methodsAllowed;

                        if (corsHeaders) {
                            response.headers["Access-Control-Allow-Headers"] = corsHeaders;
                        }
                    } else { // handling regular OPTIONS request
                        response.headers["Allow"] = methodsAllowed;
                    }
                } else {
                    response.statusCode = HttpStatusCode.MethodNotAllowed;
                    response.headers = getDefaultResponseHeaders();
                    response.headers["Allow"] = methodsAllowed;
                    response.body = new McmaApiError({
                        status: response.statusCode,
                        message: "Method '" + request.httpMethod + "' not allowed on path '" + request.path + "'.",
                        path: request.path
                    });
                }
            } else if ((response.statusCode / 200 << 0) * 200 === 400) {
                if (!response.body) {
                    response.body = new McmaApiError({
                        status: response.statusCode,
                        message: response.errorMessage,
                        path: request.path
                    });
                }
            } else if (response.statusCode === 0) {
                response.statusCode = HttpStatusCode.OK;
            }
        }
    }
}
