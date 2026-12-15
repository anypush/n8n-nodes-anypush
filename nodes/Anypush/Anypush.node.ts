import type {
	IDataObject,
	IExecuteFunctions,
	IHttpRequestOptions,
	IN8nHttpFullResponse,
	INode,
	INodeExecutionData,
	INodeType,
	INodeTypeDescription,
	JsonObject,
} from 'n8n-workflow';
import { NodeApiError, NodeConnectionTypes, NodeOperationError } from 'n8n-workflow';
import { version } from '../../package.json';
import { CHANNEL_PLACEHOLDER, INVALID_ADDRESS_MESSAGE, publicAnswer, redact } from './channel';

export const USER_AGENT = `anypush-n8n/${version}`;

const REQUEST_TIMEOUT_MS = 15000;
/** A held request (an ask with a wait, or a read with a wait) gets its wait and this margin. */
const HELD_MARGIN_MS = 30000;
const MAX_WAIT_SECONDS = 900;

interface ChannelRequest {
	method: 'GET' | 'POST';
	path: string;
	headers: IDataObject;
	body?: IDataObject | string;
	qs?: IDataObject;
	json: boolean;
	jobStatus: boolean;
	timeoutMs: number;
}

function header(headers: IDataObject, name: string): string | undefined {
	const value = headers[name] ?? headers[name.toLowerCase()];
	return typeof value === 'string' || typeof value === 'number' ? String(value) : undefined;
}

/** anypush's own sentence for a refused request, with any address removed. */
function serverMessage(body: unknown): string | undefined {
	let parsed = body;
	if (typeof body === 'string') {
		try {
			parsed = JSON.parse(body);
		} catch {
			return undefined;
		}
	}
	if (parsed === null || typeof parsed !== 'object') {
		return undefined;
	}
	const flat = (parsed as IDataObject).message;
	const nested = ((parsed as IDataObject).error as IDataObject | undefined)?.message;
	const message = typeof flat === 'string' ? flat : nested;
	return typeof message === 'string' && message !== '' ? redact(message) : undefined;
}

function retryHint(headers: IDataObject): string {
	const seconds = header(headers, 'Retry-After');
	return seconds ? ` Retry after ${seconds} seconds.` : '';
}

/** The error for an answer outside 2xx. Never includes the channel address. */
function answerError(
	node: INode,
	response: IN8nHttpFullResponse,
	itemIndex: number,
	jobStatus: boolean,
): NodeApiError {
	const { statusCode, headers } = response;
	let message: string;
	let description: string;
	switch (statusCode) {
		case 404:
			message = 'No anypush channel at this address';
			description =
				'The channel address in the credential is wrong, or the channel was deleted. Copy the address from the anypush app again. For Get Answer: the message ID may be wrong, or the question was deleted.';
			break;
		case 409:
			if (jobStatus) {
				message = 'This anypush channel does not take job statuses';
				description = 'A check-in channel answers 409 to a job status.';
			} else {
				message = 'anypush answered with HTTP status 409';
				description = serverMessage(response.body) ?? 'The request was not accepted.';
			}
			break;
		case 413:
			message = 'The message is too large for anypush';
			description = 'The whole request may be at most 64 KiB.';
			break;
		case 422:
			message = 'anypush refused the message';
			description =
				serverMessage(response.body) ??
				'A field is not accepted: the message must be 1 to 4096 characters, the title at most 256, and the URL http or https.';
			break;
		case 429:
			message = 'Too many messages to this anypush channel';
			description = `anypush takes 60 messages a minute per channel, and the app has a daily cap.${retryHint(headers)}`;
			break;
		case 503:
			message = 'anypush is briefly unavailable';
			description = `Try again shortly.${retryHint(headers)}`;
			break;
		default:
			message = `anypush answered with HTTP status ${statusCode}`;
			description = serverMessage(response.body) ?? 'The request was not accepted.';
	}
	return new NodeApiError(node, { message, description } as JsonObject, {
		message,
		description,
		httpCode: String(statusCode),
		itemIndex,
	});
}

/**
 * A text field of the Options collection. Before 0.3.0 the title and the job log were fields
 * of their own: a workflow saved then keeps its value in the hidden field named `legacyKey`,
 * and it still applies until the option is set.
 */
function optionText(
	context: IExecuteFunctions,
	itemIndex: number,
	options: IDataObject,
	key: string,
	legacyKey?: string,
): string {
	const own = options[key];
	if (typeof own === 'string') {
		return own;
	}
	if (legacyKey !== undefined) {
		const older = context.getNodeParameter(legacyKey, itemIndex, '') as unknown;
		if (typeof older === 'string') {
			return older;
		}
	}
	return '';
}

function messageRequest(context: IExecuteFunctions, itemIndex: number): ChannelRequest {
	const node = context.getNode();
	const message = context.getNodeParameter('message', itemIndex) as string;
	const priority = context.getNodeParameter('priority', itemIndex, 'normal') as string;
	const options = context.getNodeParameter('options', itemIndex, {}) as IDataObject;
	const title = optionText(context, itemIndex, options, 'title', 'title');
	const url = typeof options.url === 'string' ? options.url.trim() : '';
	const idempotencyKey =
		typeof options.idempotencyKey === 'string' ? options.idempotencyKey.trim() : '';
	const image = typeof options.image === 'string' ? options.image.trim() : '';

	if (typeof message !== 'string' || message.trim() === '') {
		throw new NodeOperationError(node, 'The message is empty', {
			itemIndex,
			description: 'anypush needs a message of 1 to 4096 characters.',
		});
	}
	if (!['low', 'normal', 'high'].includes(priority)) {
		throw new NodeOperationError(node, 'The priority must be low, normal or high', { itemIndex });
	}
	if (url !== '' && !/^https?:\/\/\S+$/i.test(url)) {
		throw new NodeOperationError(node, 'The URL must start with http:// or https://', {
			itemIndex,
		});
	}

	checkImage(node, image, itemIndex);

	const body: IDataObject = { message, priority };
	if (title !== '') {
		body.title = title;
	}
	if (url !== '') {
		body.url = url;
	}
	if (options.ring === true) {
		body.ring = true;
	}
	if (image !== '') {
		body.image = image;
	}
	const headers: IDataObject = {};
	if (idempotencyKey !== '') {
		headers['Idempotency-Key'] = idempotencyKey;
	}
	return {
		method: 'POST',
		path: '',
		headers,
		body,
		json: true,
		jobStatus: false,
		timeoutMs: REQUEST_TIMEOUT_MS,
	};
}

function checkImage(node: INode, image: string, itemIndex: number): void {
	if (image !== '' && !/^https:\/\/\S+$/i.test(image)) {
		throw new NodeOperationError(node, 'The picture must be an https address', {
			itemIndex,
			description:
				'A PNG, JPEG or WebP file of at most 5 MB, at an address starting with https://.',
		});
	}
}

function waitSeconds(context: IExecuteFunctions, itemIndex: number): number {
	const raw = context.getNodeParameter('wait', itemIndex, 0) as unknown;
	const wait = typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : raw;
	if (typeof wait !== 'number' || !Number.isInteger(wait) || wait < 0 || wait > MAX_WAIT_SECONDS) {
		throw new NodeOperationError(
			context.getNode(),
			`The wait must be a whole number of seconds from 0 to ${MAX_WAIT_SECONDS}`,
			{ itemIndex },
		);
	}
	return wait;
}

/** A question: answers to tap and/or a typed reply, and optionally a wait for the answer. */
function askRequest(context: IExecuteFunctions, itemIndex: number): ChannelRequest {
	const node = context.getNode();
	const message = context.getNodeParameter('message', itemIndex) as string;
	const options = context.getNodeParameter('options', itemIndex, {}) as IDataObject;
	const title = optionText(context, itemIndex, options, 'title', 'title');
	const choicesText = optionText(context, itemIndex, options, 'choices');
	const reply = options.reply === true;
	const defaultAnswer = optionText(context, itemIndex, options, 'defaultAnswer');
	const expires = optionText(context, itemIndex, options, 'expires');
	const wait = waitSeconds(context, itemIndex);

	if (typeof message !== 'string' || message.trim() === '') {
		throw new NodeOperationError(node, 'The question is empty', {
			itemIndex,
			description: 'anypush needs a question of 1 to 4096 characters.',
		});
	}
	const choices = (typeof choicesText === 'string' ? choicesText : '')
		.split(',')
		.map((choice) => choice.trim())
		.filter((choice) => choice !== '');
	if (choices.length === 0 && reply !== true) {
		throw new NodeOperationError(node, 'The question needs answers to tap or a typed reply', {
			itemIndex,
			description: 'Add Answers (2 to 8, separated by commas), Typed Reply, or both under Options.',
		});
	}
	if (choices.length > 0 && (choices.length < 2 || choices.length > 8)) {
		throw new NodeOperationError(node, 'A question takes 2 to 8 answers', {
			itemIndex,
			description: 'Separate the answers with commas; each is at most 32 characters.',
		});
	}
	if (choices.some((choice) => choice.length > 32)) {
		throw new NodeOperationError(node, 'An answer is at most 32 characters', { itemIndex });
	}
	if (defaultAnswer !== '' && !choices.includes(defaultAnswer)) {
		throw new NodeOperationError(node, 'The default answer must be one of the answers', {
			itemIndex,
		});
	}
	const image = typeof options.image === 'string' ? options.image.trim() : '';
	const callback = typeof options.callback === 'string' ? options.callback.trim() : '';
	checkImage(node, image, itemIndex);
	if (callback !== '' && !/^https:\/\/\S+$/i.test(callback)) {
		throw new NodeOperationError(node, 'The callback must be an https address', { itemIndex });
	}

	const ask: IDataObject = {};
	if (choices.length > 0) {
		ask.choices = choices;
	}
	if (reply === true) {
		ask.reply = true;
	}
	if (defaultAnswer !== '') {
		ask.default = defaultAnswer;
	}
	if (expires !== '') {
		ask.expires = expires;
	}
	if (options.sensitive === true) {
		ask.sensitive = true;
	}
	if (callback !== '') {
		ask.callback = callback;
	}
	if (wait > 0) {
		ask.wait = wait;
	}
	const body: IDataObject = { message, ask };
	if (title !== '') {
		body.title = title;
	}
	if (options.ring === true) {
		body.ring = true;
	}
	if (image !== '') {
		body.image = image;
	}
	const headers: IDataObject = {};
	const idempotencyKey =
		typeof options.idempotencyKey === 'string' ? options.idempotencyKey.trim() : '';
	if (idempotencyKey !== '') {
		headers['Idempotency-Key'] = idempotencyKey;
	}
	return {
		method: 'POST',
		path: '',
		headers,
		body,
		json: true,
		jobStatus: false,
		timeoutMs: wait > 0 ? wait * 1000 + HELD_MARGIN_MS : REQUEST_TIMEOUT_MS,
	};
}

/** Reads a question's answer later, optionally holding the read for up to 15 minutes. */
function answerRequest(context: IExecuteFunctions, itemIndex: number): ChannelRequest {
	const raw = context.getNodeParameter('messageId', itemIndex) as unknown;
	const id = typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : raw;
	if (typeof id !== 'number' || !Number.isInteger(id) || id < 1) {
		throw new NodeOperationError(
			context.getNode(),
			'The message ID is the id the Ask a Question operation returned',
			{ itemIndex },
		);
	}
	const wait = waitSeconds(context, itemIndex);
	return {
		method: 'GET',
		path: `/messages/${id}`,
		headers: {},
		qs: wait > 0 ? { wait } : undefined,
		json: true,
		jobStatus: false,
		timeoutMs: wait > 0 ? wait * 1000 + HELD_MARGIN_MS : REQUEST_TIMEOUT_MS,
	};
}

function jobStatusRequest(context: IExecuteFunctions, itemIndex: number): ChannelRequest {
	const raw = context.getNodeParameter('status', itemIndex) as unknown;
	const status = typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : raw;
	if (typeof status !== 'number' || !Number.isInteger(status) || status < 0 || status > 255) {
		throw new NodeOperationError(
			context.getNode(),
			'The exit status must be a whole number from 0 to 255',
			{
				itemIndex,
			},
		);
	}
	const options = context.getNodeParameter('options', itemIndex, {}) as IDataObject;
	const log = optionText(context, itemIndex, options, 'log', 'log');
	const headers: IDataObject = {};
	let body: string | undefined;
	if (log !== '') {
		headers['Content-Type'] = 'text/plain; charset=utf-8';
		body = log;
	}
	return {
		method: 'POST',
		path: `/${status}`,
		headers,
		body,
		json: false,
		jobStatus: true,
		timeoutMs: REQUEST_TIMEOUT_MS,
	};
}

async function postToChannel(
	context: IExecuteFunctions,
	itemIndex: number,
	request: ChannelRequest,
): Promise<IDataObject> {
	const options: IHttpRequestOptions = {
		method: request.method,
		url: `${CHANNEL_PLACEHOLDER}${request.path}`,
		headers: { 'User-Agent': USER_AGENT, Accept: 'application/json', ...request.headers },
		body: request.body,
		qs: request.qs,
		json: request.json,
		returnFullResponse: true,
		ignoreHttpStatusErrors: true,
		timeout: request.timeoutMs,
	};

	let response: IN8nHttpFullResponse;
	try {
		response = (await context.helpers.httpRequestWithAuthentication.call(
			context,
			'anypushChannelApi',
			options,
		)) as IN8nHttpFullResponse;
	} catch (error) {
		// The request library's error carries the request URL, which is the channel
		// address. Only a cleaned message goes on; the original error is dropped.
		const reason = error instanceof Error ? redact(error.message) : 'no reason given';
		const message = reason.includes(INVALID_ADDRESS_MESSAGE)
			? INVALID_ADDRESS_MESSAGE
			: `Could not reach anypush: ${reason}`;
		throw new NodeOperationError(context.getNode(), message, { itemIndex });
	}

	if (response.statusCode >= 200 && response.statusCode < 300) {
		return publicAnswer(response.body) as IDataObject;
	}
	throw answerError(context.getNode(), response, itemIndex, request.jobStatus);
}

export class Anypush implements INodeType {
	description: INodeTypeDescription = {
		displayName: 'Anypush',
		name: 'anypush',
		icon: { light: 'file:../../icons/anypush.svg', dark: 'file:../../icons/anypush.dark.svg' },
		group: ['output'],
		version: 1,
		subtitle:
			'={{({reportJobStatus: "Report job status", askQuestion: "Ask a question", getAnswer: "Get answer"})[$parameter["operation"]] ?? "Send message"}}',
		description:
			'Send push notifications and job statuses to an anypush channel on your Android phone or iPhone',
		defaults: {
			name: 'Anypush',
		},
		inputs: [NodeConnectionTypes.Main],
		outputs: [NodeConnectionTypes.Main],
		usableAsTool: true,
		credentials: [
			{
				name: 'anypushChannelApi',
				required: true,
			},
		],
		properties: [
			{
				displayName: 'Operation',
				name: 'operation',
				type: 'options',
				noDataExpression: true,
				options: [
					{
						name: 'Ask a Question',
						value: 'askQuestion',
						description:
							'Ask the person a question on their phone, and optionally wait for the answer',
						action: 'Ask a question',
					},
					{
						name: 'Get Answer',
						value: 'getAnswer',
						description: "Read a question's answer, optionally waiting for it",
						action: 'Get the answer to a question',
					},
					{
						name: 'Report Job Status',
						value: 'reportJobStatus',
						description:
							"Report a job's exit status: 0 is a silent heartbeat, 1 to 255 sends an alert",
						action: 'Report a job status',
					},
					{
						name: 'Send Message',
						value: 'sendMessage',
						description: 'Push a notification to the channel',
						action: 'Send a message',
					},
				],
				default: 'sendMessage',
			},
			{
				displayName: 'Message',
				name: 'message',
				type: 'string',
				typeOptions: { rows: 4 },
				required: true,
				default: '',
				description: 'The text of the notification or the question, 1 to 4096 characters',
				displayOptions: { show: { operation: ['sendMessage', 'askQuestion'] } },
			},
			{
				displayName:
					'A question needs answers to tap or a typed reply: add Answers, Typed Reply or both under Options',
				name: 'askNotice',
				type: 'notice',
				default: '',
				displayOptions: { show: { operation: ['askQuestion'] } },
			},
			{
				displayName: 'Wait (Seconds)',
				name: 'wait',
				type: 'number',
				typeOptions: { minValue: 0, maxValue: 900, numberPrecision: 0 },
				required: true,
				default: 60,
				description:
					"How long the node waits for the answer, 0 to 900. With 0 it returns at once with the message ID: read the answer later with Get Answer, or set a Callback in the options. A wait keeps the execution running, so mind your n8n plan's execution time limit.",
				displayOptions: { show: { operation: ['askQuestion'] } },
			},
			{
				displayName: 'Message ID',
				name: 'messageId',
				type: 'number',
				typeOptions: { minValue: 1, numberPrecision: 0 },
				required: true,
				default: 0,
				description: 'The ID that the Ask a Question operation returned in its output',
				displayOptions: { show: { operation: ['getAnswer'] } },
			},
			{
				displayName: 'Wait (Seconds)',
				name: 'wait',
				type: 'number',
				typeOptions: { minValue: 0, maxValue: 900, numberPrecision: 0 },
				required: true,
				default: 0,
				description:
					'How long to hold the read for an answer that has not come yet, 0 to 900. With 0 it answers at once.',
				displayOptions: { show: { operation: ['getAnswer'] } },
			},
			{
				displayName: 'Priority',
				name: 'priority',
				type: 'options',
				options: [
					{ name: 'Low', value: 'low' },
					{ name: 'Normal', value: 'normal' },
					{ name: 'High', value: 'high' },
				],
				required: true,
				default: 'normal',
				description: 'How strongly the phone announces the notification',
				displayOptions: { show: { operation: ['sendMessage'] } },
			},
			{
				displayName: 'Options',
				name: 'options',
				type: 'collection',
				placeholder: 'Add option',
				default: {},
				displayOptions: { show: { operation: ['sendMessage'] } },
				options: [
					{
						displayName: 'Idempotency Key',
						name: 'idempotencyKey',
						type: 'string',
						default: '',
						description:
							'The same key on the same channel within a day sends once. Set one per message when the node retries.',
					},
					{
						displayName: 'Picture',
						name: 'image',
						type: 'string',
						default: '',
						placeholder: 'e.g. https://example.com/snapshots/door.png',
						description:
							'The https address of a PNG, JPEG or WebP picture of at most 5 MB, shown with the message',
					},
					{
						displayName: 'Ring',
						name: 'ring',
						type: 'boolean',
						default: false,
						description:
							'Whether the phone rings, for what cannot wait. It rings where the channel allows it.',
					},
					{
						displayName: 'Title',
						name: 'title',
						type: 'string',
						default: '',
						description: 'Optional title, at most 256 characters',
					},
					{
						displayName: 'URL',
						name: 'url',
						type: 'string',
						default: '',
						placeholder: 'e.g. https://example.com/logs/42',
						description: 'Opened when the notification is tapped (http or https)',
					},
				],
			},
			{
				displayName: 'Options',
				name: 'options',
				type: 'collection',
				placeholder: 'Add option',
				default: {},
				displayOptions: { show: { operation: ['askQuestion'] } },
				options: [
					{
						displayName: 'Answers',
						name: 'choices',
						type: 'string',
						default: '',
						placeholder: 'e.g. Deploy, Hold',
						description:
							'Answers to tap, separated by commas: 2 to 8, each at most 32 characters. Leave it out and add Typed Reply for a written answer only.',
					},
					{
						displayName: 'Callback URL',
						name: 'callback',
						type: 'string',
						default: '',
						placeholder: 'e.g. https://example.com/hooks/answer',
						description:
							"An https address that gets the question's outcome in a signed POST once it ends. Use it with Wait 0, for example the resume URL of a Wait node.",
					},
					{
						displayName: 'Default Answer',
						name: 'defaultAnswer',
						type: 'string',
						default: '',
						description:
							'One of the answers: it is the answer when the wait runs out or the question expires and nobody answered. Choose the safe one.',
					},
					{
						displayName: 'Expires After',
						name: 'expires',
						type: 'string',
						default: '',
						placeholder: 'e.g. 30m',
						description:
							'How long the question stays open, such as 30m or 2h. Empty means 24 hours; at most 7 days.',
					},
					{
						displayName: 'Idempotency Key',
						name: 'idempotencyKey',
						type: 'string',
						default: '',
						description:
							'The same key within a day sends the question once: a retry waits on the same question',
					},
					{
						displayName: 'Picture',
						name: 'image',
						type: 'string',
						default: '',
						placeholder: 'e.g. https://example.com/snapshots/door.png',
						description:
							'The https address of a PNG, JPEG or WebP picture of at most 5 MB, shown with the question',
					},
					{
						displayName: 'Ring',
						name: 'ring',
						type: 'boolean',
						default: false,
						description:
							'Whether the phone rings, for what cannot wait. It rings where the channel allows it.',
					},
					{
						displayName: 'Sensitive',
						name: 'sensitive',
						type: 'boolean',
						default: false,
						description: 'Whether the question is answered only in the app, signed in',
					},
					{
						displayName: 'Title',
						name: 'title',
						type: 'string',
						default: '',
						description: 'Optional title, at most 256 characters',
					},
					{
						displayName: 'Typed Reply',
						name: 'reply',
						type: 'boolean',
						default: false,
						description:
							'Whether the person may type an answer, alone or beside the answers to tap. A typed reply is free text: do not run it as code.',
					},
				],
			},
			{
				displayName: 'Exit Status',
				name: 'status',
				type: 'number',
				typeOptions: { minValue: 0, maxValue: 255, numberPrecision: 0 },
				required: true,
				default: 0,
				description:
					"The job's exit status as a shell prints it ($?). 0 is a silent heartbeat with no notification; 1 to 255 sends a high-priority alert, at most once an hour per status.",
				displayOptions: { show: { operation: ['reportJobStatus'] } },
			},
			{
				displayName: 'Options',
				name: 'options',
				type: 'collection',
				placeholder: 'Add option',
				default: {},
				displayOptions: { show: { operation: ['reportJobStatus'] } },
				options: [
					{
						displayName: 'Log Text',
						name: 'log',
						type: 'string',
						typeOptions: { rows: 4 },
						default: '',
						description: "Optional end of the job's log, shown as the alert's text",
					},
				],
			},
			// Fields of versions before 0.3.0, kept hidden so that a saved workflow keeps its Title
			// and Log Text: n8n drops a saved value whose field the node no longer has.
			{
				displayName: 'Legacy Title',
				name: 'title',
				type: 'hidden',
				default: '',
				displayOptions: { show: { operation: ['sendMessage', 'askQuestion'] } },
			},
			{
				displayName: 'Legacy Log Text',
				name: 'log',
				type: 'hidden',
				default: '',
				displayOptions: { show: { operation: ['reportJobStatus'] } },
			},
		],
	};

	async execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
		const items = this.getInputData();
		const returnData: INodeExecutionData[] = [];

		for (let itemIndex = 0; itemIndex < items.length; itemIndex++) {
			try {
				const operation = this.getNodeParameter('operation', itemIndex) as string;
				const request =
					operation === 'reportJobStatus'
						? jobStatusRequest(this, itemIndex)
						: operation === 'askQuestion'
							? askRequest(this, itemIndex)
							: operation === 'getAnswer'
								? answerRequest(this, itemIndex)
								: messageRequest(this, itemIndex);
				const answer = await postToChannel(this, itemIndex, request);
				returnData.push({ json: answer, pairedItem: { item: itemIndex } });
			} catch (error) {
				const nodeError =
					error instanceof NodeApiError || error instanceof NodeOperationError
						? error
						: new NodeOperationError(this.getNode(), error as Error, { itemIndex });
				if (this.continueOnFail()) {
					const json: IDataObject = { error: nodeError.message };
					if (nodeError.description) {
						json.description = nodeError.description;
					}
					if (nodeError instanceof NodeApiError && nodeError.httpCode) {
						json.httpCode = nodeError.httpCode;
					}
					returnData.push({ json, pairedItem: { item: itemIndex } });
					continue;
				}
				throw nodeError;
			}
		}

		return [returnData];
	}
}
