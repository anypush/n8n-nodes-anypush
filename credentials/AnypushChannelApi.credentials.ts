import type {
	IAuthenticate,
	Icon,
	ICredentialTestRequest,
	ICredentialType,
	INodeProperties,
} from 'n8n-workflow';
import { CHANNEL_PLACEHOLDER, resolveChannelUrl } from '../nodes/Anypush/channel';

export class AnypushChannelApi implements ICredentialType {
	name = 'anypushChannelApi';

	displayName = 'Anypush Channel API';

	icon: Icon = { light: 'file:../icons/anypush.svg', dark: 'file:../icons/anypush.dark.svg' };

	documentationUrl = 'https://github.com/anypush/n8n-nodes-anypush#credentials';

	properties: INodeProperties[] = [
		{
			displayName: 'Channel Address',
			name: 'channelToken',
			type: 'string',
			typeOptions: { password: true },
			required: true,
			default: '',
			placeholder: 'e.g. https://anypush.app/h/YOUR_CHANNEL_TOKEN',
			description:
				'The channel address from the anypush app (https://anypush.app/h/ followed by the token), or the token alone. Anyone who has it can push to your phone: keep it secret.',
		},
	];

	// Reading a message's status has no effect: nothing is sent and nobody is notified. A channel that
	// exists answers 404 app_message_unknown for a message that is not in its history; an address that is
	// not a channel answers 404 app_channel_unknown, which the rule turns into a failed test.
	test: ICredentialTestRequest = {
		request: {
			method: 'GET',
			url: `${CHANNEL_PLACEHOLDER}/messages/1`,
			json: true,
			ignoreHttpStatusErrors: true,
		},
		rules: [
			{
				type: 'responseSuccessBody',
				properties: {
					key: 'code',
					value: 'app_channel_unknown',
					message:
						'There is no channel at this address. Copy the address from the anypush app again.',
				},
			},
		],
	};

	// The address is the request URL itself, so authentication puts it in the URL:
	// the node sends to a placeholder and this swaps in the channel address.
	authenticate: IAuthenticate = async (credentials, requestOptions) => ({
		...requestOptions,
		url: resolveChannelUrl(requestOptions.url, credentials.channelToken),
	});
}
