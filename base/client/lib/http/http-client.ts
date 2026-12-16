import { McmaException, Utils, sanitizeHttpHeaders, sanitizeHttpUrl } from "@mcma/core";
import { default as axios, AxiosResponse, Method, AxiosRequestConfig, AxiosInstance } from "axios";

import { Authenticator } from "../auth/index.js";
import { McmaHeaders } from "./headers.js";
import { Http } from "./http.js";
import { HttpRequestConfig } from "./http-request-config.js";

// Keep the transport error accessible to callers without exposing it through
// JSON serialization, Node formatting, or the stack of a wrapping McmaException.
class HttpRequestError extends McmaException {
    constructor(message: string, cause: Error, context: unknown) {
        super(message, cause, context, true);
        Object.defineProperty(this, "cause", { enumerable: false });
    }

    toJSON() {
        return { message: this.message, context: this.context };
    }

    [Symbol.for("nodejs.util.inspect.custom")]() {
        return this.stack;
    }
}

export type HttpClientConfig = {
    maxAttempts?: number,
    retryInterval?: number,
    axiosConfig?: AxiosRequestConfig,
    sanitizeHeadersOnError?: (config: HttpRequestConfig) => HttpRequestConfig,
}

export class HttpClient implements Http {
    private client: AxiosInstance;

    constructor(private authenticator?: Authenticator, private readonly config?: HttpClientConfig) {
        if (authenticator) {
            if (typeof authenticator.sign !== "function") {
                throw new McmaException("HttpClient: Provided authenticator does not define the required sign() function.");
            }
        }

        this.config = Object.assign({}, config);

        if (isNaN(this.config.maxAttempts) || this.config.maxAttempts < 1) {
            this.config.maxAttempts = 3;
        }
        if (isNaN(this.config.retryInterval) || this.config.retryInterval < 0) {
            this.config.retryInterval = 5000;
        }
        this.client = axios.create(Object.assign({}, this.config.axiosConfig));
    }

    private errorConfig(config: HttpRequestConfig) {
        const diagnostic = { method: config.method, url: sanitizeHttpUrl(config.url) };
        try {
            const custom = this.config.sanitizeHeadersOnError;
            const copy = custom ? custom(JSON.parse(JSON.stringify(config))) : config;
            return { ...diagnostic, headers: sanitizeHttpHeaders(copy.headers) };
        } catch {
            // Never fall back to the original config if a custom sanitizer fails.
            return diagnostic;
        }
    }

    async get<TResp = any>(urlOrConfig?: string | HttpRequestConfig, config?: HttpRequestConfig): Promise<AxiosResponse<TResp>> {
        return await this.request<TResp>(this.prepareRequest("GET", urlOrConfig, config));
    };

    async post<TResp = any, TReq = any>(body: TReq, urlOrConfig?: string | HttpRequestConfig, config?: HttpRequestConfig): Promise<AxiosResponse<TResp>> {
        return await this.request<TResp>(this.prepareRequest("POST", urlOrConfig, config, body));
    };

    async put<TResp = any, TReq = any>(body: TReq, urlOrConfig?: string | HttpRequestConfig, config?: HttpRequestConfig): Promise<AxiosResponse<TResp>> {
        return await this.request<TResp>(this.prepareRequest("PUT", urlOrConfig, config, body));
    };

    async patch<TResp = any, TReq = any>(body: Partial<TReq>, urlOrConfig?: string | HttpRequestConfig, config?: HttpRequestConfig): Promise<AxiosResponse<TResp>> {
        return await this.request<TResp>(this.prepareRequest("PATCH", urlOrConfig, config, body));
    };

    async delete<TResp = any>(urlOrConfig?: string | HttpRequestConfig, config?: HttpRequestConfig): Promise<AxiosResponse<TResp>> {
        return await this.request<TResp>(this.prepareRequest("DELETE", urlOrConfig, config));
    };

    private prepareRequest(method: Method, urlOrConfig: string | HttpRequestConfig, config?: HttpRequestConfig, body?: any) {
        let url: string;
        if (typeof urlOrConfig === "string") {
            url = urlOrConfig;
        } else if (!config) {
            config = urlOrConfig;
            url = "";
        }

        if (!url && body?.id) {
            url = body.id;
        }

        url = url || "";

        config = Object.assign({}, config);
        config.method = method;
        if (!config.baseURL && this.config?.axiosConfig?.baseURL) {
            config.baseURL = this.config?.axiosConfig?.baseURL;
        }
        config.url = url;
        config.data = body;
        config.transformResponse = (data) => {
            if (data) {
                try {
                    return JSON.parse(data, Utils.reviver);
                } catch {
                }
            }
            return data;
        };

        return config;
    }

    private async request<TResp = any>(config: HttpRequestConfig): Promise<AxiosResponse<TResp>> {
        if (!config) {
            throw new McmaException("HttpClient: Missing configuration for making HTTP request");
        }

        if (config.method === undefined) {
            config.method = "GET";
        }

        if (config.baseURL) {
            if (!config.url) {
                config.url = config.baseURL;
            } else if (config.url.indexOf("http://") !== 0 && config.url.indexOf("https://") !== 0) {
                config.url = config.baseURL.replace(/\/?\/$/, "") + "/" + config.url.replace(/^\/+/, "");
            } else if (!config.url.startsWith(config.baseURL)) {
                throw new McmaException("HttpClient: Making " + config.method + " request to URL '" + sanitizeHttpUrl(config.url) + "' which does not match baseURL '" + sanitizeHttpUrl(config.baseURL) + "'");
            }
        }

        if (!config.url) {
            throw new McmaException("HttpClient: Missing url in request config");
        }

        // add tracker header, if a tracker is present
        if (config.tracker) {
            if (!config.headers) {
                config.headers = {};
            }
            config.headers[McmaHeaders.tracker] = Utils.toBase64(JSON.stringify(config.tracker));
            delete config.tracker;
        }

        // try copying original headers so we can safely run the authentication signer multiple times
        let headers = config.headers;
        if (headers) {
            try {
                headers = JSON.parse(JSON.stringify(headers));
            } catch {
                console.error("HttpClient: Failed to copy headers.");
            }
        }

        // send request using axios
        for (let attempts = 0; attempts < this.config.maxAttempts; attempts++) {
            try {
                config.headers = headers;

                if (this.authenticator) {
                    await this.authenticator.sign(config);
                }

                return await this.client.request(config) as AxiosResponse<TResp>;
            } catch (error) {
                // retrying 404 errors as well as 5xx errors. 404 errors can be caused by eventual consistency issues as a resource might be created but not yet available.
                if ((error?.response?.status === 404 || error?.response?.status >= 500) && attempts < this.config.maxAttempts - 1) {
                    await Utils.sleep(this.config.retryInterval);
                } else {
                    const response = error?.response;
                    const details = {
                        config: this.errorConfig(config),
                        status: typeof response?.status === "number" ? response.status : undefined
                    };
                    // Preserve response data for callers without serializing echoed credentials into the stack.
                    Object.defineProperty(details, "response", { value: response ? response.data : "none" });
                    throw new HttpRequestError("HttpClient: " + config.method + " request to " + sanitizeHttpUrl(config.url) + " failed!", error, details);
                }
            }
        }

        // Though it never arrives here compiler complains about "TS7030: Not all code paths return a value."
        throw new McmaException("HttpClient: " + config.method + " request to " + sanitizeHttpUrl(config.url) + " failed!");
    };
}
