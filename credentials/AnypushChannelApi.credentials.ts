import type { IAuthenticate, Icon, ICredentialType, INodeProperties } from 'n8n-workflow';
import { resolveChannelUrl } from '../nodes/Anypush/channel';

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

	// The address is the request URL itself, so authentication puts it in the URL:
	// the node sends to a placeholder and this swaps in the channel address.
	authenticate: IAuthenticate = async (credentials, requestOptions) => ({
		...requestOptions,
		url: resolveChannelUrl(requestOptions.url, credentials.channelToken),
	});
}
