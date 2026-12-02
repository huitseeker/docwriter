#!/usr/bin/env node
/**
 * End-to-end smoke test for custom model providers (the Pi provider's
 * <workspace>/.docwriter/pi/models.json).
 *
 * Given any OpenAI- or Anthropic-compatible endpoint, this script starts the
 * real app against a scratch workspace, declares the endpoint as a custom
 * provider, and checks the whole path:
 *
 *   1. the model appears in the picker with its provider prefix,
 *   2. a chat render through the custom model streams an assistant reply,
 *   3. an unresolvable model id fails with a visible error, and
 *   4. editing models.json refreshes the picker without a restart.
 *
 * Two ways to define the provider under test:
 *
 *   a) Copy a provider entry verbatim from an existing pi models.json
 *      (read-only; nothing in that file is modified):
 *
 *        SMOKE_PROVIDER_FILE=$HOME/.pi/agent/models.json \
 *        SMOKE_MODEL_ID=hf:moonshotai/Kimi-K3.1-Pro \
 *        node scripts/smoke-custom-provider.mjs
 *
 *      SMOKE_PROVIDER_HEADERS (a JSON object) is merged into the copied
 *      entry's headers, for gateways that require extra request headers
 *      (e.g. OpenCode Go's x-opencode-session).
 *
 *      SMOKE_PROVIDER_NAME picks the entry (default "aperture"). This
 *      preserves compat flags and thinking level maps. A literal apiKey in
 *      the source is swapped for an environment reference, so the secret is
 *      never written to the scratch workspace.
 *
 *   b) Build a minimal entry from scratch:
 *
 *        SMOKE_BASE_URL=https://your-gateway.example/v1 \
 *        SMOKE_MODEL_ID=the-model-id SMOKE_API_KEY=your-key \
 *        node scripts/smoke-custom-provider.mjs
 *
 * The key is passed to the app as DOCWRITER_SMOKE_KEY and referenced from
 * models.json as "$DOCWRITER_SMOKE_KEY", so the secret is never written to
 * the scratch workspace.
 *
 * Optional overrides: SMOKE_PROVIDER_NAME (default "smoke" in mode b,
 * "aperture" in mode a), SMOKE_API (default "openai-completions"),
 * SMOKE_MODEL_NAME, SMOKE_PORT (default 5199), SMOKE_CONTEXT_WINDOW
 * (default 128000), SMOKE_MAX_TOKENS (default 4096), SMOKE_TIMEOUT_MS
 * (default 120000).
 */
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const port = Number(process.env.SMOKE_PORT || 5199);
const contextWindow = Number(process.env.SMOKE_CONTEXT_WINDOW || 128000);
const maxTokens = Number(process.env.SMOKE_MAX_TOKENS || 4096);
const timeoutMs = Number(process.env.SMOKE_TIMEOUT_MS || 120000);
const providerFile = process.env.SMOKE_PROVIDER_FILE;
let baseUrl = process.env.SMOKE_BASE_URL;
let modelId = process.env.SMOKE_MODEL_ID;
const apiKeyFromEnv = process.env.SMOKE_API_KEY;
let providerName = process.env.SMOKE_PROVIDER_NAME || 'smoke';
let providerConfig;
// A literal key read from the source file, passed to the app process via env
// only. Never logged, never written to the scratch workspace.
let injectedKey;

if (providerFile) {
	// Mode a: copy the provider entry verbatim from an existing pi
	// models.json. That file is read once and never modified.
	const entryName = process.env.SMOKE_PROVIDER_NAME || 'aperture';
	const source = JSON.parse(readFileSync(providerFile, 'utf8'));
	const entry = source.providers?.[entryName];
	if (!entry) {
		console.error(`No provider "${entryName}" in ${providerFile}`);
		process.exit(1);
	}
	providerName = entryName;
	providerConfig = { ...entry };
	providerConfig.models = modelId
		? entry.models.filter((m) => m.id === modelId)
		: entry.models;
	if (!providerConfig.models || providerConfig.models.length === 0) {
		console.error(`No model "${modelId}" under provider "${entryName}" in ${providerFile}`);
		process.exit(1);
	}
	if (!modelId) modelId = providerConfig.models[0].id;
	baseUrl = entry.baseUrl;
	const extraHeaders = process.env.SMOKE_PROVIDER_HEADERS
		? JSON.parse(process.env.SMOKE_PROVIDER_HEADERS)
		: undefined;
	if (extraHeaders) providerConfig.headers = { ...providerConfig.headers, ...extraHeaders };
	const key = entry.apiKey;
	if (typeof key === 'string' && !key.startsWith('$') && !key.startsWith('!')) {
		// Swap the literal for an env reference so the scratch workspace
		// never contains the secret.
		providerConfig.apiKey = '$DOCWRITER_SMOKE_KEY';
		injectedKey = key;
	}
} else {
	// Mode b: build a minimal provider entry from the SMOKE_* variables.
	if (!baseUrl || !modelId || !apiKeyFromEnv) {
		console.error(
			'Set either SMOKE_PROVIDER_FILE, or SMOKE_BASE_URL + SMOKE_MODEL_ID + SMOKE_API_KEY. Examples:\n' +
				'  SMOKE_PROVIDER_FILE=$HOME/.pi/agent/models.json SMOKE_MODEL_ID=<id> \\\n' +
				'  node scripts/smoke-custom-provider.mjs\n' +
				'  SMOKE_BASE_URL=https://your-gateway.example/v1 \\\n' +
				'  SMOKE_MODEL_ID=the-model-id SMOKE_API_KEY=your-key \\\n' +
				'  node scripts/smoke-custom-provider.mjs'
		);
		process.exit(1);
	}
	providerConfig = {
		baseUrl,
		api: process.env.SMOKE_API || 'openai-completions',
		apiKey: '$DOCWRITER_SMOKE_KEY',
		models: [
			{
				id: modelId,
				name: process.env.SMOKE_MODEL_NAME || modelId,
				reasoning: false,
				input: ['text'],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow,
				maxTokens
			}
		]
	};
}
const failures = [];
const passes = [];
function pass(name) {
	passes.push(name);
	console.log(`  ok  ${name}`);
}
function fail(name, detail) {
	failures.push(name);
	console.error(`FAIL  ${name}${detail ? `: ${detail}` : ''}`);
}

const workspace = await mkdtemp(join(tmpdir(), 'dw-smoke-'));
const piDir = join(workspace, '.docwriter', 'pi');
await mkdir(piDir, { recursive: true });
await writeFile(
	join(piDir, 'models.json'),
	JSON.stringify(
		{ $schema: 'https://pi.dev/schemas/models.schema.json', providers: { [providerName]: providerConfig } },
		null,
		'\t'
	)
);
const pickerId = `${providerName}/${modelId}`;
console.log(`smoke provider: ${pickerId} at ${baseUrl} (${providerConfig.api})`);
console.log(`scratch workspace: ${workspace}`);

const app = spawn(
	process.execPath,
	[join(repoRoot, 'bin', 'docwriter-dev.js'), workspace, '--no-open', '--port', String(port)],
	{
		env: { ...process.env, DOCWRITER_SMOKE_KEY: injectedKey ?? apiKeyFromEnv },
		stdio: ['ignore', 'pipe', 'pipe'],
		detached: true
	}
);
const appLog = [];
app.stdout.on('data', (chunk) => appLog.push(String(chunk)));
app.stderr.on('data', (chunk) => appLog.push(String(chunk)));

async function stopApp() {
	try {
		process.kill(-app.pid, 'SIGTERM');
	} catch {}
}

process.on('exit', stopApp);
try {
	// Wait for the dev server to accept requests.
	let up = false;
	const deadline = Date.now() + 60_000;
	while (Date.now() < deadline) {
		try {
			const response = await fetch(`http://127.0.0.1:${port}/`);
			if (response.ok) {
				up = true;
				break;
			}
		} catch {}
		await new Promise((r) => setTimeout(r, 1000));
	}
	if (!up) {
		fail('app started', 'dev server did not come up within 60s');
		process.exit(1);
	}

	// 1. The picker lists the custom model with its provider prefix.
	const modelsResponse = await fetch(`http://127.0.0.1:${port}/api/models?provider=pi`);
	const modelsJson = await modelsResponse.json();
	const listed = (modelsJson.models || []).some((m) => m.id === pickerId);
	listed
		? pass(`picker lists ${pickerId}`)
		: fail('picker lists the custom model', `ids seen: ${(modelsJson.models || []).map((m) => m.id).join(', ')}`);

	// 2. A render through the custom model streams an assistant reply.
	const renderResponse = await fetch(`http://127.0.0.1:${port}/api/render`, {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({
			provider: 'pi',
			model: pickerId,
			userMessage: 'Reply with one short sentence confirming you can read this. Do not edit anything.'
		}),
		signal: AbortSignal.timeout(timeoutMs)
	});
	const assistantText = [];
	let sawSession = false;
	let renderError = null;
	// Read the SSE stream until done or error.
	const reader = renderResponse.body.getReader();
	const decoder = new TextDecoder();
	let buffer = '';
	outer: while (true) {
		const { done, value } = await reader.read();
		if (done) break;
		buffer += decoder.decode(value, { stream: true });
		let sep;
		while ((sep = buffer.indexOf('\n\n')) !== -1) {
			const frame = buffer.slice(0, sep);
			buffer = buffer.slice(sep + 2);
			let eventType = '';
			let data = '';
			for (const line of frame.split('\n')) {
				if (line.startsWith('event: ')) eventType = line.slice(7).trim();
				else if (line.startsWith('data: ')) data += line.slice(6);
			}
			if (!eventType) continue;
			let payload = {};
			try {
				payload = JSON.parse(data);
			} catch {}
			if (eventType === 'session') sawSession = true;
			if (eventType === 'assistant_text') assistantText.push(payload.text || '');
			if (eventType === 'error') {
				renderError = payload.error || 'unknown error';
				break outer;
			}
			if (eventType === 'done') break outer;
		}
	}
	if (renderError) {
		fail('render through the custom model', renderError);
	} else if (sawSession && assistantText.join('').trim().length > 0) {
		pass(`render streamed a reply: ${JSON.stringify(assistantText.join('').slice(0, 120))}`);
	} else {
		fail('render streamed an assistant reply', `session=${sawSession} text=${assistantText.join('')}`);
	}

	// 3. An unresolvable id fails loudly instead of using the default model.
	const missingResponse = await fetch(`http://127.0.0.1:${port}/api/render`, {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({
			provider: 'pi',
			model: `${providerName}/definitely-missing-model`,
			userMessage: 'hello'
		}),
		signal: AbortSignal.timeout(30_000)
	});
	let missingError = null;
	const missingReader = missingResponse.body.getReader();
	let missingBuffer = '';
	missing: while (true) {
		const { done, value } = await missingReader.read();
		if (done) break;
		missingBuffer += decoder.decode(value, { stream: true });
		let sep;
		while ((sep = missingBuffer.indexOf('\n\n')) !== -1) {
			const frame = missingBuffer.slice(0, sep);
			missingBuffer = missingBuffer.slice(sep + 2);
			for (const line of frame.split('\n')) {
				if (line.startsWith('event: error')) {
					missingError = frame;
					break missing;
				}
			}
		}
	}
	missingError && missingError.includes(pickerId.split('/')[0])
		? pass('unresolvable model id reports a visible error')
		: fail('unresolvable model id reports a visible error', missingError ?? 'no error event seen');

	// 4. Editing models.json refreshes the picker without a restart.
	const modelsPath = join(piDir, 'models.json');
	const modelsJson2 = JSON.parse(readFileSync(modelsPath, 'utf-8'));
	modelsJson2.providers[providerName].models.push({
		id: `${modelId}-second`,
		name: `${providerConfig.models[0].name || modelId} (second)`,
		reasoning: false,
		input: ['text'],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow,
		maxTokens
	});
	writeFileSync(modelsPath, JSON.stringify(modelsJson2, null, '\t'));
	await new Promise((r) => setTimeout(r, 500));
	const refreshed = await (await fetch(`http://127.0.0.1:${port}/api/models?provider=pi`)).json();
	(refreshed.models || []).some((m) => m.id === `${pickerId}-second`)
		? pass('picker refreshes after models.json is edited, no restart')
		: fail('picker refreshes after models.json is edited', 'second model not listed');
} catch (error) {
	fail('smoke run', String(error));
} finally {
	await stopApp();
}

console.log(`\n${passes.length} passed, ${failures.length} failed`);
if (failures.length > 0) {
	console.error('app log tail:');
	console.error(appLog.join('').split('\n').slice(-20).join('\n'));
	process.exit(1);
}
