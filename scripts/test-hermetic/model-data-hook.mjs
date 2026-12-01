import { registerHooks } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { pinnedModelDataPath } from "./model-data-match.mjs";

registerHooks({
	resolve(specifier, context, nextResolve) {
		const parentURL = context.parentURL;
		if (!parentURL?.startsWith("file:")) return nextResolve(specifier, context);
		const pinned = pinnedModelDataPath(specifier, fileURLToPath(parentURL));
		if (!pinned) return nextResolve(specifier, context);
		return { url: pathToFileURL(pinned).href, shortCircuit: true };
	},
});
