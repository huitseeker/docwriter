import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { statSync } from 'node:fs';
import { join } from 'node:path';
import { getProvider, listAllModels } from '$lib/server/providers';
import type { ProviderId } from '$lib/server/providers/types';
import { getEffectiveDocwriterDir } from '$lib/server/document-files';
import { DEFAULT_CLAUDE_MODEL_PREFIX, pickDefaultClaudeModel } from '$lib/shared/claude-models';

export type ModelOption = { id: string; label: string; provider?: string };

const cache = new Map<string, { models: ModelOption[]; defaultModel: string }>();

function defaultModelFor(models: ModelOption[]): string {
	return pickDefaultClaudeModel(models.map((m) => m.id));
}

/** Cache key for a model list. When the list includes Pi models, the mtime
 * of <workspace>/.docwriter/pi/models.json is part of the key, so editing
 * that file (custom providers) refreshes the picker without a server
 * restart. Changed keys in ~/.docwriter/keys.env still need a restart. */
function modelsCacheKey(providerParam: string | null, allProviders: boolean): string {
	const includesPi = allProviders || providerParam === 'pi';
	let suffix = '';
	if (includesPi) {
		try {
			suffix = `:${statSync(join(getEffectiveDocwriterDir(), 'pi', 'models.json')).mtimeMs}`;
		} catch {
			suffix = ':0';
		}
	}
	return (allProviders ? '__all__' : providerParam || 'claude') + suffix;
}

export const GET: RequestHandler = async ({ url }) => {
	const providerParam = url.searchParams.get('provider');
	const allProviders = url.searchParams.get('all') === 'true';
	const cacheKey = modelsCacheKey(providerParam, allProviders);

	if (cache.has(cacheKey)) return json(cache.get(cacheKey));

	try {
		let models: ModelOption[];
		if (allProviders) {
			const allModels = await listAllModels();
			models = allModels.map(({ id, label, provider }) => ({ id, label, provider }));
		} else {
			const providerId = (providerParam || 'claude') as ProviderId;
			const provider = await getProvider(providerId);
			const providerModels = await provider.listModels();
			models = providerModels.map(({ id, label, provider: p }) => ({ id, label, provider: p }));
		}

		if (models.length === 0) {
			return json({ models: [], defaultModel: DEFAULT_CLAUDE_MODEL_PREFIX });
		}

		const result = { models, defaultModel: defaultModelFor(models) };
		cache.set(cacheKey, result);
		return json(result);
	} catch {
		return json({ models: [], defaultModel: DEFAULT_CLAUDE_MODEL_PREFIX });
	}
};
