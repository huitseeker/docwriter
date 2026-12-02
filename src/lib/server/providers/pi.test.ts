import { describe, expect, it } from 'vitest';
import {
	findPiSessionPath,
	mergePiModelOptions,
	resolveSelectedPiModel,
	splitPiModelId
} from './pi';

const sessions = {
	list: async (_cwd: string, sessionDir?: string) => [
		{ id: 'session-a', path: `${sessionDir}/2026-10-10_session-a.jsonl` },
		{ id: 'session-b', path: `${sessionDir}/2026-10-10_session-b.jsonl` }
	]
};

describe('findPiSessionPath', () => {
	it('returns the saved file for a session id', async () => {
		expect(await findPiSessionPath(sessions, 'session-b', '/ws', '/ws/.docwriter/pi/sessions')).toBe(
			'/ws/.docwriter/pi/sessions/2026-10-10_session-b.jsonl'
		);
	});

	it('returns null when no saved session has that id', async () => {
		expect(await findPiSessionPath(sessions, 'missing', '/ws', '/ws/.docwriter/pi/sessions')).toBeNull();
	});
});

describe('splitPiModelId', () => {
	it('splits at the first slash only, so together serves moonshotai/Kimi-K2.6', () => {
		expect(splitPiModelId('together/moonshotai/Kimi-K2.6')).toEqual({
			provider: 'together',
			modelId: 'moonshotai/Kimi-K2.6'
		});
	});

	it('treats a bare id as an anthropic model', () => {
		expect(splitPiModelId('claude-opus-4-5')).toEqual({
			provider: 'anthropic',
			modelId: 'claude-opus-4-5'
		});
	});

	it('splits a custom provider id', () => {
		expect(splitPiModelId('acme/acme-chat')).toEqual({
			provider: 'acme',
			modelId: 'acme-chat'
		});
	});
});

describe('resolveSelectedPiModel', () => {
	const registryWithCustom = {
		find: (provider: string, modelId: string) =>
			provider === 'acme' && modelId === 'acme-chat'
				? { id: 'acme-chat', provider: 'acme', name: 'Acme Chat' }
				: undefined
	};
	const emptyRegistry = { find: () => undefined };
	const staticCatalog = (provider: string, modelId: string) =>
		provider === 'together' && modelId === 'zai-org/GLM-5.2'
			? { id: 'zai-org/GLM-5.2', provider: 'together', name: 'GLM-5.2' }
			: undefined;

	it('resolves a custom provider from the registry, which the static catalog cannot see', () => {
		const resolved = resolveSelectedPiModel('acme/acme-chat', registryWithCustom, staticCatalog);
		expect(resolved).toEqual({ id: 'acme-chat', provider: 'acme', name: 'Acme Chat' });
	});

	it('falls back to the static catalog when the registry misses', () => {
		const resolved = resolveSelectedPiModel('together/zai-org/GLM-5.2', emptyRegistry, staticCatalog);
		expect(resolved).toEqual({ id: 'zai-org/GLM-5.2', provider: 'together', name: 'GLM-5.2' });
	});

	it('returns undefined when neither source knows the id', () => {
		expect(resolveSelectedPiModel('acme/nope', registryWithCustom, staticCatalog)).toBeUndefined();
	});

	it('returns undefined when the static fallback throws', () => {
		const throwing = () => {
			throw new Error('catalog unavailable');
		};
		expect(resolveSelectedPiModel('together/x', emptyRegistry, throwing)).toBeUndefined();
	});
});

describe('mergePiModelOptions', () => {
	const fallback = [{ id: 'together/moonshotai/Kimi-K2.6', label: 'Kimi K2.6 (Together)', provider: 'pi' as const }];

	it('prefixes registry ids with their provider so request-time splitting resolves them', () => {
		const models = mergePiModelOptions(fallback, [
			{ provider: 'mocklab', id: 'smoke-model', name: 'Smoke Model' }
		]);
		expect(models.map((m) => m.id)).toContain('mocklab/smoke-model');
		const { provider, modelId } = splitPiModelId('mocklab/smoke-model');
		expect(provider).toBe('mocklab');
		expect(modelId).toBe('smoke-model');
	});

	it('does not duplicate an id the fallback list already has', () => {
		const models = mergePiModelOptions(fallback, [
			{ provider: 'together', id: 'moonshotai/Kimi-K2.6', name: 'Kimi K2.6' }
		]);
		expect(models.filter((m) => m.id === 'together/moonshotai/Kimi-K2.6')).toHaveLength(1);
	});

	it('falls back to the model name when the registry entry has no provider', () => {
		const models = mergePiModelOptions(fallback, [{ name: 'nameless' }]);
		expect(models.map((m) => m.id)).toContain('nameless');
	});

	it('keeps the fallback list when the registry returns nothing', () => {
		expect(mergePiModelOptions(fallback, [])).toEqual(fallback);
		expect(mergePiModelOptions(fallback, null)).toEqual(fallback);
	});
});
