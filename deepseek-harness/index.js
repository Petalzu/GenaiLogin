import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createHost } = require('./src/host.cjs');

export const name = 'genai-deepseek';

/** Every service the plugin uses is part of the shipped DSH composition. */
export const inject = ['piAiProviders', 'connection', 'credentials', 'agentDefaultModel'];

/**
 * Start the GENAI DeepSeek host: local bridge, UMPASS session, usage history,
 * and the DeepSeek-only DSH model route.
 * @param ctx - the Host plugin context.
 */
export function apply(ctx) {
	const logger = ctx.logger;
	const hostPromise = createHost({ ctx, logger });
	ctx.effect(() => () => hostPromise.then(host => host.dispose(), () => {}), 'genai-deepseek: host');
	void hostPromise.then(host => host.start()).catch(error => {
		logger?.error?.('genai-deepseek: host failed to start', error);
	});
}
