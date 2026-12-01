const SDK = new URL("./index.js", import.meta.url).href;

export const resolve = (specifier, context, next) => (
	specifier === "@shelly/sdk" ? { url: SDK, shortCircuit: true } : next(specifier, context)
);