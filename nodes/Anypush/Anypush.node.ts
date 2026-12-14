import type {
	ICredentialsDecrypted,
	ICredentialTestFunctions,
	IDataObject,
	IExecuteFunctions,
	IHttpRequestOptions,
	IN8nHttpFullResponse,
	INode,
	INodeCredentialTestResult,
	INodeExecutionData,
	INodeType,
	INodeTypeDescription,
	JsonObject,
} from 'n8n-workflow';
import { NodeApiError, NodeConnectionTypes, NodeOperationError } from 'n8n-workflow';
import { version } from '../../package.json';
import {
	CHANNEL_PLACEHOLDER,
	channelToken,
	INVALID_ADDRESS_MESSAGE,
	publicAnswer,
	redact,
} from './channel';

export const USER_AGENT = `anypush-n8n/${version}`;

const REQUEST_TIMEOUT_MS = 15000;

interface ChannelRequest {
	path: string;
	headers: IDataObject;
	body?: IDataObject | string;
	json: boolean;
	jobStatus: boolean;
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
				'The channel address in the credential is wrong, or the channel was deleted. Copy the address from the anypush app again.';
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
				'A field is wrong: the message must be 1 to 4096 characters, the title at most 256, and the URL http or https.';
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

function messageRequest(context: IExecuteFunctions, itemIndex: number): ChannelRequest {
	const node = context.getNode();
	const message = context.getNodeParameter('message', itemIndex) as string;
	const title = context.getNodeParameter('title', itemIndex, '') as string;
	const priority = context.getNodeParameter('priority', itemIndex, 'normal') as string;
	const options = context.getNodeParameter('options', itemIndex, {}) as IDataObject;
	const url = typeof options.url === 'string' ? options.url.trim() : '';
	const idempotencyKey =
		typeof options.idempotencyKey === 'string' ? options.idempotencyKey.trim() : '';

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

	const body: IDataObject = { message, priority };
	if (title !== '') {
		body.title = title;
	}
	if (url !== '') {
		body.url = url;
	}
	const headers: IDataObject = {};
	if (idempotencyKey !== '') {
		headers['Idempotency-Key'] = idempotencyKey;
	}
	return { path: '', headers, body, json: true, jobStatus: false };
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
	const log = context.getNodeParameter('log', itemIndex, '') as string;
	const headers: IDataObject = {};
	let body: string | undefined;
	if (typeof log === 'string' && log !== '') {
		headers['Content-Type'] = 'text/plain; charset=utf-8';
		body = log;
	}
	return { path: `/${status}`, headers, body, json: false, jobStatus: true };
}

async function postToChannel(
	context: IExecuteFunctions,
	itemIndex: number,
	request: ChannelRequest,
): Promise<IDataObject> {
	const options: IHttpRequestOptions = {
		method: 'POST',
		url: `${CHANNEL_PLACEHOLDER}${request.path}`,
		headers: { 'User-Agent': USER_AGENT, Accept: 'application/json', ...request.headers },
		body: request.body,
		json: request.json,
		returnFullResponse: true,
		ignoreHttpStatusErrors: true,
		timeout: REQUEST_TIMEOUT_MS,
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
		const reason = error instanceof Error ? redact(error.message) : 'unknown error';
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
			'={{$parameter["operation"] === "reportJobStatus" ? "Report job status" : "Send message"}}',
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
				testedBy: 'anypushChannelAddress',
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
				description: 'The text of the notification, 1 to 4096 characters',
				displayOptions: { show: { operation: ['sendMessage'] } },
			},
			{
				displayName: 'Title',
				name: 'title',
				type: 'string',
				default: '',
				description: 'Optional title, at most 256 characters',
				displayOptions: { show: { operation: ['sendMessage'] } },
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
						displayName: 'URL',
						name: 'url',
						type: 'string',
						default: '',
						placeholder: 'https://example.com/logs/42',
						description: 'Opened when the notification is tapped (http or https)',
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
				displayName: 'Log Text',
				name: 'log',
				type: 'string',
				typeOptions: { rows: 4 },
				default: '',
				description: "Optional end of the job's log, shown as the alert's text",
				displayOptions: { show: { operation: ['reportJobStatus'] } },
			},
		],
	};

	methods = {
		credentialTest: {
			// anypush has no check that leaves a channel untouched: a message pushes, and a
			// status of 0 restarts the channel's quiet clock. So the test checks the address
			// shape only and sends nothing.
			async anypushChannelAddress(
				this: ICredentialTestFunctions,
				credential: ICredentialsDecrypted,
			): Promise<INodeCredentialTestResult> {
				if (channelToken(credential.data?.channelToken) === undefined) {
					return { status: 'Error', message: INVALID_ADDRESS_MESSAGE };
				}
				return {
					status: 'OK',
					message:
						'The address has the shape of an anypush channel address. Nothing was sent, so it is not checked online.',
				};
			},
		},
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
