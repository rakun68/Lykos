import { fileURLToPath } from "node:url";
import { defineConfig, mergeConfig } from "vitest/config";
import baseConfig from "../../vitest.base.ts";

const telemetrySrcIndex = fileURLToPath(new URL("../telemetry/src/index.ts", import.meta.url));
const aiSrcIndex = fileURLToPath(new URL("../ai/src/index.ts", import.meta.url));
const aiSrcCompat = fileURLToPath(new URL("../ai/src/compat.ts", import.meta.url));
const agentSrcIndex = fileURLToPath(new URL("./src/index.ts", import.meta.url));

export default mergeConfig(
	baseConfig,
	defineConfig({
		test: {
			globals: true,
			environment: "node",
			testTimeout: 30000, // 30 seconds for API calls
			reporters: process.env.GITHUB_ACTIONS ? ["dot", "github-actions"] : ["dot"],
			silent: "passed-only",
		},
		resolve: {
			conditions: ["source"],
			alias: [
				{ find: /^@lykos\/telemetry$/, replacement: telemetrySrcIndex },
				{ find: /^@lykos\/agent-core$/, replacement: agentSrcIndex },
				{ find: /^@lykos\/ai$/, replacement: aiSrcIndex },
				{ find: /^@lykos\/ai\/compat$/, replacement: aiSrcCompat },
			],
		},
		ssr: { resolve: { conditions: ["source"] } },
	}),
);
