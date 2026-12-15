// Runs against the built node in dist/ (npm test builds first). No n8n server, no network:
// the request helper is replaced by a fake that signs the request with the real
// credential's authenticate function and answers like anypush would.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { inspect } from 'node:util';

const require = createRequire(import.meta.url);
const pkg = require('../package.json');
const { Anypush, USER_AGENT } = require('../dist/nodes/Anypush/Anypush.node.js');
const { AnypushChannelApi } = require('../dist/credentials/AnypushChannelApi.credentials.js');
const { INVALID_ADDRESS_MESSAGE } = require('../dist/nodes/Anypush/channel.js');
const { NodeApiError, NodeHelpers, NodeOperationError } = require('n8n-workflow');

// A fake token: the right shape, no channel behind it.
const TOKEN = 'abcdefghijklmnopqrstuvwx';
const ADDRESS = `https://anypush.app/h/${TOKEN}`;
const FAKE_NODE = {
	id: 'node-1',
	name: 'Anypush',
	type: 'n8n-nodes-anypush.anypush',
	typeVersion: 1,
	position: [0, 0],
	parameters: {},
};

const anypush = new Anypush();
const credential = new AnypushChannelApi();

function assertNoToken(value, label) {
	const seen = inspect(value, { depth: 30, showHidden: true });
	assert.ok(!seen.includes(TOKEN), `${label} contains the channel token`);
}

function json(statusCode, body, headers = {}) {
	return { statusCode, headers, body };
}

/** Runs the node's execute() with a fake n8n context. */
async function run({ params, address = ADDRESS, reply, continueOnFail = false, items }) {
	const requests = [];
	const inputItems = items ?? [{ json: {} }];
	const context = {
		getInputData: () => inputItems,
		getNode: () => FAKE_NODE,
		continueOnFail: () => continueOnFail,
		getNodeParameter(name, itemIndex, fallback) {
			const values = Array.isArray(params) ? params[itemIndex] : params;
			if (name in values) return values[name];
			if (fallback !== undefined) return fallback;
			throw new Error(`No parameter ${name}`);
		},
		helpers: {
			async httpRequestWithAuthentication(type, options) {
				assert.equal(type, 'anypushChannelApi');
				let signed;
				try {
					signed = await credential.authenticate(
						{ channelToken: address },
						structuredClone(options),
					);
				} catch (error) {
					// n8n-core wraps whatever fails inside the helper in a NodeApiError.
					throw new NodeApiError(FAKE_NODE, error);
				}
				requests.push(signed);
				return reply(signed);
			},
		},
	};
	let output;
	let error;
	try {
		output = await anypush.execute.call(context);
	} catch (thrown) {
		error = thrown;
	}
	return { requests, output, error };
}

const SEND = { operation: 'sendMessage', message: 'Backup failed on nas' };
const ACCEPTED = json(202, {
	id: 1042,
	duplicate: false,
	status_url: `${ADDRESS}/messages/1042`,
});

test('description: one node, one credential, four operations', () => {
	const { description } = anypush;
	assert.equal(description.name, 'anypush');
	assert.equal(description.version, 1);
	assert.equal(description.usableAsTool, true);
	assert.deepEqual(description.credentials, [{ name: 'anypushChannelApi', required: true }]);
	const operation = description.properties.find((p) => p.name === 'operation');
	assert.deepEqual(operation.options.map((o) => o.value).sort(), [
		'askQuestion',
		'getAnswer',
		'reportJobStatus',
		'sendMessage',
	]);
	const priority = description.properties.find((p) => p.name === 'priority');
	assert.deepEqual(
		priority.options.map((o) => o.value),
		['low', 'normal', 'high'],
	);
});

test('credential: one password field', () => {
	assert.equal(credential.name, 'anypushChannelApi');
	assert.equal(credential.properties.length, 1);
	assert.equal(credential.properties[0].typeOptions.password, true);
});

test('User-Agent carries the package version', () => {
	assert.equal(USER_AGENT, `anypush-n8n/${pkg.version}`);
});

test('authenticate accepts the address or the bare token, and nothing else', async () => {
	const placeholder = 'https://anypush.app/h/CHANNEL_FROM_CREDENTIAL';
	for (const value of [ADDRESS, `${ADDRESS}/`, `  ${TOKEN}\n`, TOKEN.toUpperCase()]) {
		const signed = await credential.authenticate(
			{ channelToken: value },
			{ url: `${placeholder}/7` },
		);
		assert.equal(signed.url, `${ADDRESS}/7`);
	}
	for (const value of [
		'',
		'http://anypush.app/h/' + TOKEN,
		'https://example.com/h/' + TOKEN,
		TOKEN + '1',
		'abc',
	]) {
		await assert.rejects(
			credential.authenticate({ channelToken: value }, { url: placeholder }),
			(error) => {
				assert.equal(error.message, INVALID_ADDRESS_MESSAGE);
				assertNoToken(error, 'invalid-address error');
				return true;
			},
		);
	}
	await assert.rejects(
		credential.authenticate({ channelToken: ADDRESS }, { url: 'https://example.com/' }),
		/only signs requests to an anypush channel/,
	);
});

test('credential test reads a message status: no effect, and an unknown channel fails it', async () => {
	const { request, rules } = credential.test;
	assert.equal(request.method, 'GET');
	assert.equal(request.ignoreHttpStatusErrors, true);
	// It goes through authenticate like every request, so the address is put in the URL there.
	const signed = await credential.authenticate({ channelToken: ADDRESS }, { ...request });
	assert.equal(signed.url, `${ADDRESS}/messages/1`);
	assert.equal(rules.length, 1);
	assert.deepEqual(rules[0].properties.key, 'code');
	assert.equal(rules[0].type, 'responseSuccessBody');
	assert.equal(rules[0].properties.value, 'app_channel_unknown');
	// The rule's message carries no address.
	assert.doesNotMatch(JSON.stringify(credential.test), new RegExp(TOKEN));
	// An address that is not a channel address never reaches the network.
	await assert.rejects(
		credential.authenticate({ channelToken: 'https://example.com/' }, { ...request }),
		(error) => error.message === INVALID_ADDRESS_MESSAGE,
	);
});

test('Send Message posts JSON to the channel and leaves the address out of the output', async () => {
	const { requests, output, error } = await run({
		params: {
			...SEND,
			priority: 'high',
			options: {
				title: 'nightly-backup',
				url: 'https://example.com/logs/42',
				idempotencyKey: 'backup-2026-11-25',
			},
		},
		reply: () => ACCEPTED,
	});
	assert.equal(error, undefined);
	assert.equal(requests.length, 1);
	const [request] = requests;
	assert.equal(request.method, 'POST');
	assert.equal(request.url, ADDRESS);
	assert.equal(request.json, true);
	assert.deepEqual(request.body, {
		message: 'Backup failed on nas',
		title: 'nightly-backup',
		priority: 'high',
		url: 'https://example.com/logs/42',
	});
	assert.equal(request.headers['User-Agent'], `anypush-n8n/${pkg.version}`);
	assert.equal(request.headers['Idempotency-Key'], 'backup-2026-11-25');
	assert.equal(request.returnFullResponse, true);
	assert.equal(request.ignoreHttpStatusErrors, true);
	assert.deepEqual(output, [[{ json: { id: 1042, duplicate: false }, pairedItem: { item: 0 } }]]);
	assertNoToken(output, 'output');
});

test('the output leaves out any field that carries the address or a token, at any depth', async () => {
	const { output } = await run({
		params: SEND,
		reply: () =>
			json(202, {
				id: 1,
				duplicate: false,
				links: { status: `${ADDRESS}/messages/1` },
				channel: TOKEN,
				note: 'kept',
			}),
	});
	assert.deepEqual(output[0][0].json, { id: 1, duplicate: false, note: 'kept' });
});

test('409 names the check-in channel only for a job status', async () => {
	const { error } = await run({
		params: { operation: 'reportJobStatus', status: 1, options: {} },
		reply: () => json(409, {}),
	});
	assert.ok(error instanceof NodeApiError);
	assert.equal(error.message, 'This anypush channel does not take job statuses');
	assert.equal(error.httpCode, '409');
});

test('Send Message leaves out empty optional fields', async () => {
	const { requests } = await run({
		params: { ...SEND, options: { title: '' } },
		reply: () => ACCEPTED,
	});
	assert.deepEqual(requests[0].body, { message: 'Backup failed on nas', priority: 'normal' });
	assert.equal(requests[0].headers['Idempotency-Key'], undefined);
});

test('Send Message checks the message and the URL before sending', async () => {
	for (const params of [
		{ ...SEND, message: '   ' },
		{ ...SEND, options: { url: 'ftp://example.com/x' } },
		{ ...SEND, priority: 'urgent' },
	]) {
		const { requests, error } = await run({ params, reply: () => ACCEPTED });
		assert.equal(requests.length, 0);
		assert.ok(error instanceof NodeOperationError, error?.message);
	}
});

test('Report Job Status posts to /<status> with the log as plain text', async () => {
	const { requests, output } = await run({
		params: {
			operation: 'reportJobStatus',
			status: 3,
			options: { log: 'rsync: connection refused' },
		},
		reply: () => json(202, { id: 7, duplicate: false }),
	});
	assert.equal(requests[0].url, `${ADDRESS}/3`);
	assert.equal(requests[0].body, 'rsync: connection refused');
	assert.equal(requests[0].headers['Content-Type'], 'text/plain; charset=utf-8');
	assert.equal(requests[0].json, false);
	assert.deepEqual(output[0][0].json, { id: 7, duplicate: false });

	const heartbeat = await run({
		params: { operation: 'reportJobStatus', status: 0, options: {} },
		reply: () => json(200, ''),
	});
	assert.equal(heartbeat.requests[0].url, `${ADDRESS}/0`);
	assert.equal(heartbeat.requests[0].body, undefined);
	assert.deepEqual(heartbeat.output[0][0].json, {});

	const fromExpression = await run({
		params: { operation: 'reportJobStatus', status: '255', options: {} },
		reply: () => json(202, '{}'),
	});
	assert.equal(fromExpression.requests[0].url, `${ADDRESS}/255`);
});

test('Report Job Status refuses a status outside 0 to 255', async () => {
	for (const status of [-1, 256, 1.5, 'abc']) {
		const { requests, error } = await run({
			params: { operation: 'reportJobStatus', status, options: {} },
			reply: () => json(202, {}),
		});
		assert.equal(requests.length, 0);
		assert.ok(error instanceof NodeOperationError);
		assert.match(error.message, /0 to 255/);
	}
});

const REFUSALS = [
	[404, {}, {}, /No anypush channel at this address/],
	[409, {}, {}, /HTTP status 409/],
	[413, {}, {}, /too large/],
	[
		422,
		{ code: 'app_message_invalid', message: 'The message is required.' },
		{},
		/refused the message/,
	],
	[429, {}, { 'retry-after': '30' }, /Too many messages/],
	[503, {}, { 'retry-after': '5' }, /briefly unavailable/],
	[500, {}, {}, /HTTP status 500/],
];

test('refusals become NodeApiErrors with clear messages and no address', async () => {
	for (const [statusCode, body, headers, pattern] of REFUSALS) {
		const { error } = await run({ params: SEND, reply: () => json(statusCode, body, headers) });
		assert.ok(error instanceof NodeApiError, `${statusCode}: ${error}`);
		assert.match(error.message, pattern);
		assert.equal(error.httpCode, String(statusCode));
		assertNoToken(error, `${statusCode} error`);
	}
	const { error: invalid } = await run({
		params: SEND,
		reply: () => json(422, { code: 'app_message_invalid', message: 'The message is required.' }),
	});
	assert.equal(invalid.description, 'The message is required.');
	const { error: limited } = await run({
		params: SEND,
		reply: () => json(429, {}, { 'retry-after': '30' }),
	});
	assert.match(limited.description, /Retry after 30 seconds/);
});

test('a network failure is reported without the address the request library put in it', async () => {
	const { error } = await run({
		params: SEND,
		reply: (signed) => {
			const axiosLike = Object.assign(
				new Error(`connect ECONNREFUSED while posting to ${signed.url}`),
				{
					code: 'ECONNREFUSED',
					isAxiosError: true,
					config: { url: signed.url, headers: signed.headers },
				},
			);
			throw new NodeApiError(FAKE_NODE, axiosLike);
		},
	});
	assert.ok(error instanceof NodeOperationError);
	assert.match(error.message, /^Could not reach anypush/);
	assertNoToken(error, 'network error');
});

test('a wrong address in the credential is reported without echoing it', async () => {
	const { error, requests } = await run({
		params: SEND,
		address: `https://example.com/h/${TOKEN}`,
		reply: () => ACCEPTED,
	});
	assert.equal(requests.length, 0);
	assert.ok(error instanceof NodeOperationError);
	assert.equal(error.message, INVALID_ADDRESS_MESSAGE);
	assertNoToken(error, 'credential error');
});

test('continueOnFail turns each failure into an item and goes on', async () => {
	const answers = [json(404, {}), ACCEPTED, json(429, {}, { 'retry-after': '12' })];
	const { output, error } = await run({
		params: [SEND, SEND, SEND],
		items: [{ json: {} }, { json: {} }, { json: {} }],
		continueOnFail: true,
		reply: () => answers.shift(),
	});
	assert.equal(error, undefined);
	assert.equal(output[0].length, 3);
	assert.equal(output[0][0].json.error, 'No anypush channel at this address');
	assert.equal(output[0][0].json.httpCode, '404');
	assert.deepEqual(output[0][0].pairedItem, { item: 0 });
	assert.deepEqual(output[0][1].json, { id: 1042, duplicate: false });
	assert.match(output[0][2].json.description, /Retry after 12 seconds/);
	assertNoToken(output, 'continueOnFail output');

	const network = await run({
		params: SEND,
		continueOnFail: true,
		reply: (signed) => {
			throw new NodeApiError(FAKE_NODE, new Error(`socket hang up ${signed.url}`));
		},
	});
	assert.match(network.output[0][0].json.error, /^Could not reach anypush/);
	assertNoToken(network.output, 'continueOnFail network output');
});

test('Send Message posts a ring and a picture only when they are set', async () => {
	const { requests, error } = await run({
		params: {
			...SEND,
			options: { ring: true, image: 'https://example.com/snapshots/door.png' },
		},
		reply: () => ACCEPTED,
	});
	assert.equal(error, undefined);
	assert.deepEqual(requests[0].body, {
		message: 'Backup failed on nas',
		priority: 'normal',
		ring: true,
		image: 'https://example.com/snapshots/door.png',
	});
});

test('Send Message refuses a picture that is not an https address', async () => {
	const { requests, error } = await run({
		params: { ...SEND, options: { image: 'http://example.com/a.png' } },
		reply: () => ACCEPTED,
	});
	assert.ok(error instanceof NodeOperationError);
	assert.equal(requests.length, 0);
});

const ASK = { operation: 'askQuestion', message: 'Deploy build 412?', wait: 120 };
const ASK_OPTIONS = { choices: 'Deploy, Hold', defaultAnswer: 'Hold', expires: '30m' };

/** An Ask with the usual answers; `options` adds to or overrides them, `extra` the top-level fields. */
function ask(options = {}, extra = {}) {
	return { ...ASK, ...extra, options: { ...ASK_OPTIONS, ...options } };
}

test('Ask a Question posts the ask, waits as long as asked, and returns the answer', async () => {
	const { requests, output, error } = await run({
		params: ask({ ring: true, idempotencyKey: 'build-412' }),
		reply: () =>
			json(200, {
				id: 77,
				answer: 'Deploy',
				timed_out: false,
				status_url: `${ADDRESS}/messages/77`,
				ask: { status: 'answered', answer: 'Deploy', choices: ['Deploy', 'Hold'] },
			}),
	});
	assert.equal(error, undefined);
	const [request] = requests;
	assert.equal(request.method, 'POST');
	assert.equal(request.url, ADDRESS);
	assert.deepEqual(request.body, {
		message: 'Deploy build 412?',
		ask: { choices: ['Deploy', 'Hold'], default: 'Hold', expires: '30m', wait: 120 },
		ring: true,
	});
	assert.equal(request.headers['Idempotency-Key'], 'build-412');
	// The request stays open for the wait and a margin.
	assert.equal(request.timeout, 150000);
	assert.deepEqual(output[0][0].json, {
		id: 77,
		answer: 'Deploy',
		timed_out: false,
		ask: { status: 'answered', answer: 'Deploy', choices: ['Deploy', 'Hold'] },
	});
	assertNoToken(output, 'output');
});

test('a typed reply that looks like a token still reaches the output', async () => {
	const { output } = await run({
		params: { operation: 'askQuestion', message: 'Why?', wait: 0, options: { reply: true } },
		reply: () =>
			json(200, {
				id: 5,
				answer: 'electroencephalographically',
				ask: { answer: 'electroencephalographically', status: 'answered' },
			}),
	});
	assert.equal(output[0][0].json.answer, 'electroencephalographically');
	assert.equal(output[0][0].json.ask.answer, 'electroencephalographically');
});

test('Ask a Question with no wait returns at once and sends a callback', async () => {
	const { requests, output, error } = await run({
		params: {
			operation: 'askQuestion',
			message: 'Restart the server?',
			wait: 0,
			options: {
				choices: 'Yes, No',
				callback: 'https://example.com/hooks/answer',
				sensitive: true,
			},
		},
		reply: () => ACCEPTED,
	});
	assert.equal(error, undefined);
	assert.deepEqual(requests[0].body.ask, {
		choices: ['Yes', 'No'],
		sensitive: true,
		callback: 'https://example.com/hooks/answer',
	});
	assert.equal(requests[0].timeout, 15000);
	assert.deepEqual(output[0][0].json, { id: 1042, duplicate: false });
});

test('Ask a Question checks the question before sending', async () => {
	const refused = [
		ask({}, { message: '  ' }),
		ask({ choices: '', reply: false }),
		ask({ choices: 'Only one', defaultAnswer: '' }),
		ask({ choices: 'a,b,c,d,e,f,g,h,i', defaultAnswer: '' }),
		ask({ choices: `x${'y'.repeat(32)}, ok`, defaultAnswer: '' }),
		ask({ defaultAnswer: 'Maybe' }),
		ask({}, { wait: 901 }),
		ask({ callback: 'http://example.com/hook' }),
	];
	for (const params of refused) {
		const { requests, error } = await run({ params, reply: () => ACCEPTED });
		assert.ok(error instanceof NodeOperationError, JSON.stringify(params));
		assert.equal(requests.length, 0);
	}
});

test('Get Answer reads the answer of a question, holding the read when asked to', async () => {
	const { requests, output, error } = await run({
		params: { operation: 'getAnswer', messageId: 77, wait: 300 },
		reply: () =>
			json(200, {
				id: 77,
				delivered: true,
				ask: { status: 'answered', answer: 'Hold' },
				status_url: `${ADDRESS}/messages/77`,
			}),
	});
	assert.equal(error, undefined);
	const [request] = requests;
	assert.equal(request.method, 'GET');
	assert.equal(request.url, `${ADDRESS}/messages/77`);
	assert.deepEqual(request.qs, { wait: 300 });
	assert.equal(request.timeout, 330000);
	assert.deepEqual(output[0][0].json, {
		id: 77,
		delivered: true,
		ask: { status: 'answered', answer: 'Hold' },
	});
	assertNoToken(output, 'output');
});

test('Get Answer needs a message ID and a wait in range', async () => {
	for (const params of [
		{ operation: 'getAnswer', messageId: 0, wait: 0 },
		{ operation: 'getAnswer', messageId: 1.5, wait: 0 },
		{ operation: 'getAnswer', messageId: 3, wait: 1000 },
	]) {
		const { requests, error } = await run({ params, reply: () => ACCEPTED });
		assert.ok(error instanceof NodeOperationError, JSON.stringify(params));
		assert.equal(requests.length, 0);
	}
});

test('Ask a Question takes a title and a typed reply from the options', async () => {
	const { requests, error } = await run({
		params: ask({ title: 'Deploy', reply: true }),
		reply: () => ACCEPTED,
	});
	assert.equal(error, undefined);
	assert.equal(requests[0].body.title, 'Deploy');
	assert.deepEqual(requests[0].body.ask, {
		choices: ['Deploy', 'Hold'],
		reply: true,
		default: 'Hold',
		expires: '30m',
		wait: 120,
	});
});

test('a workflow saved before 0.3.0 keeps its Title and Log Text', async () => {
	// The old top-level fields, now hidden, still apply until the option is set.
	const send = await run({ params: { ...SEND, title: 'old title' }, reply: () => ACCEPTED });
	assert.equal(send.requests[0].body.title, 'old title');
	const asked = await run({
		params: { ...ASK, title: 'old title', options: { choices: 'Yes, No' } },
		reply: () => ACCEPTED,
	});
	assert.equal(asked.requests[0].body.title, 'old title');
	const job = await run({
		params: { operation: 'reportJobStatus', status: 2, log: 'old log' },
		reply: () => json(202, {}),
	});
	assert.equal(job.requests[0].body, 'old log');

	// The option wins over the old field, and an empty option clears it.
	const wins = await run({
		params: { ...SEND, title: 'old title', options: { title: 'new title' } },
		reply: () => ACCEPTED,
	});
	assert.equal(wins.requests[0].body.title, 'new title');
	const cleared = await run({
		params: { ...SEND, title: 'old title', options: { title: '' } },
		reply: () => ACCEPTED,
	});
	assert.equal(cleared.requests[0].body.title, undefined);
});

test('n8n keeps a saved Title and Log Text: n8n drops a saved value whose field is gone', () => {
	const load = (parameters) =>
		NodeHelpers.getNodeParameters(
			anypush.description.properties,
			structuredClone(parameters),
			false,
			false,
			{ ...FAKE_NODE, parameters },
		);
	const send = load({ operation: 'sendMessage', message: 'm', title: 'Backups', priority: 'high' });
	assert.equal(send.title, 'Backups');
	assert.equal(send.priority, 'high');
	const job = load({ operation: 'reportJobStatus', status: 2, log: 'tail of the log' });
	assert.equal(job.log, 'tail of the log');
	// A workflow saved with the new fields keeps them in the options.
	const saved = load({ operation: 'sendMessage', message: 'm', options: { title: 'Backups' } });
	assert.deepEqual(saved.options, { title: 'Backups' });
});

test('every optional field is in an Options collection: n8n review rule', () => {
	// n8n's review flags a top-level field that is neither required, a selector, a collection,
	// a notice nor hidden (@n8n/community-nodes/non-required-fields-in-collection).
	const exempt = new Set(['collection', 'fixedCollection', 'notice', 'callout', 'hidden']);
	const loose = anypush.description.properties
		.filter((p) => p.name !== 'operation' && !exempt.has(p.type) && p.required !== true)
		.map((p) => p.name);
	assert.deepEqual(loose, []);
	// What the collections hold.
	const options = (operation) =>
		anypush.description.properties
			.find((p) => p.name === 'options' && p.displayOptions.show.operation.includes(operation))
			.options.map((o) => o.name);
	assert.deepEqual(options('sendMessage'), ['idempotencyKey', 'image', 'ring', 'title', 'url']);
	assert.deepEqual(options('askQuestion'), [
		'choices',
		'callback',
		'defaultAnswer',
		'expires',
		'idempotencyKey',
		'image',
		'ring',
		'sensitive',
		'title',
		'reply',
	]);
	assert.deepEqual(options('reportJobStatus'), ['log']);
});
