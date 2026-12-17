import { ConfigVariables, McmaException } from "@mcma/core";
import { mergeConfig } from "axios";

import { AuthProvider } from "../auth/index.js";
import { ResourceManagerConfig } from "./resource-manager-config.js";
import { ResourceManager } from "./resource-manager.js";

export class ResourceManagerProvider {
    constructor(private authProvider: AuthProvider, private defaultConfig?: Partial<ResourceManagerConfig>) {
    }

    get(config?: Partial<ResourceManagerConfig> | ConfigVariables) {
        const overrides: Partial<ResourceManagerConfig> = config instanceof ConfigVariables ? {
            serviceRegistryUrl: config.getOptional("MCMA_SERVICE_REGISTRY_URL"),
            serviceRegistryAuthType: config.getOptional("MCMA_SERVICE_REGISTRY_AUTH_TYPE")
        } : config;
        const defaults = this.defaultConfig;
        const baseHttp = defaults?.httpClientConfig;
        const http = overrides?.httpClientConfig;

        const serviceRegistryUrl = overrides?.serviceRegistryUrl ?? defaults?.serviceRegistryUrl;
        if (config instanceof ConfigVariables && serviceRegistryUrl === undefined) {
            throw new McmaException("Missing MCMA_SERVICE_REGISTRY_URL in supplied configuration");
        }
        // A provider with only HTTP options can be reused across registries.
        const changedRegistry = defaults?.serviceRegistryUrl !== undefined && serviceRegistryUrl !== defaults.serviceRegistryUrl;
        return new ResourceManager({
            serviceRegistryUrl,
            serviceRegistryAuthType: overrides?.serviceRegistryAuthType ?? (changedRegistry ? undefined : defaults?.serviceRegistryAuthType),
            httpClientConfig: baseHttp && http ? {
                ...baseHttp,
                ...http,
                axiosConfig: baseHttp.axiosConfig && http.axiosConfig
                    ? mergeConfig(baseHttp.axiosConfig, http.axiosConfig)
                    : http.axiosConfig ?? baseHttp.axiosConfig
            } : http ?? baseHttp
        }, this.authProvider);
    }
}
