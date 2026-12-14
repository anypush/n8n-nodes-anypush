/**
 * The anypush channel address is a capability: anyone who has it can push to the owner's
 * phone. This module is the only place that turns the credential into a URL, and it never
 * puts the address into a message.
 */

const CHANNEL_ORIGIN = 'https://anypush.app/h/';

/**
 * The node builds every request against this URL. The credential's `authenticate`
 * function swaps it for the real channel address, so the address never passes
 * through the node's own code.
 */
export const CHANNEL_PLACEHOLDER = `${CHANNEL_ORIGIN}CHANNEL_FROM_CREDENTIAL`;

export const INVALID_ADDRESS_MESSAGE =
	'The anypush credential does not hold a channel address. Copy the address from the anypush app (https://anypush.app/h/ followed by the token) or paste the token alone.';

const ADDRESS_PATTERN = /^(?:https:\/\/anypush\.app\/h\/)?([a-z2-7]{24,52})\/?$/i;

/** The channel token in an address or bare token, or undefined when the value is neither. */
export function channelToken(address: unknown): string | undefined {
	if (typeof address !== 'string') {
		return undefined;
	}
	const match = ADDRESS_PATTERN.exec(address.trim());
	return match ? match[1].toLowerCase() : undefined;
}

/** Replaces the placeholder at the start of `url` with the channel address. */
export function resolveChannelUrl(url: string, address: unknown): string {
	const token = channelToken(address);
	if (token === undefined) {
		throw new Error(INVALID_ADDRESS_MESSAGE);
	}
	if (!url.startsWith(CHANNEL_PLACEHOLDER)) {
		throw new Error('The anypush credential only signs requests to an anypush channel.');
	}
	return `${CHANNEL_ORIGIN}${token}${url.slice(CHANNEL_PLACEHOLDER.length)}`;
}

/** Removes anything that looks like a channel address or token from a text. */
export function redact(text: string): string {
	return text
		.replace(/(anypush\.app\/h\/)[^\s/"'?#]+/gi, '$1[channel]')
		.replace(/\b[a-z2-7]{24,52}\b/gi, '[redacted]');
}

/** True when a value, at any depth, would reveal the channel address or a token. */
function revealsChannel(value: unknown): boolean {
	const text = JSON.stringify(value) ?? '';
	return /anypush\.app\/h\//i.test(text) || /\b[a-z2-7]{24,52}\b/i.test(text);
}

/**
 * The part of an anypush answer that is safe to put in workflow data. The 202 answer's
 * `status_url` contains the channel address, so it is left out, and so is any other field
 * that carries the address or a token, however deeply nested.
 */
export function publicAnswer(body: unknown): Record<string, unknown> {
	let parsed = body;
	if (typeof body === 'string') {
		if (body.trim() === '') {
			return {};
		}
		try {
			parsed = JSON.parse(body);
		} catch {
			return {};
		}
	}
	if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
		return {};
	}
	return withoutChannel(parsed as Record<string, unknown>);
}

/**
 * Copies an object without the fields that reveal the channel. A person's `answer` is kept
 * as it is: it is what they tapped or typed, and a long word in a typed reply must not make
 * the answer disappear. An object (the ask) is cleaned field by field for the same reason.
 */
function withoutChannel(source: Record<string, unknown>): Record<string, unknown> {
	const clean: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(source)) {
		if (key === 'answer') {
			clean[key] = value;
		} else if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
			const inner = withoutChannel(value as Record<string, unknown>);
			// An object that held nothing but the address goes entirely.
			if (Object.keys(inner).length > 0 || Object.keys(value).length === 0) {
				clean[key] = inner;
			}
		} else if (!revealsChannel(value)) {
			clean[key] = value;
		}
	}
	return clean;
}
