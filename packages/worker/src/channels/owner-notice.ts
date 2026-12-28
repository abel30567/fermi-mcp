import { sendSlackMessage } from './slack.ts'
import { sendTelegramMessage } from './telegram.ts'
import { sendWhatsAppMessage } from './whatsapp.ts'

/** Post to the owner's configured chat (KV `config:daily_brief:*`); a no-op when none is set. */
export async function sendOwnerNotice(env: Env, text: string): Promise<void> {
	const channel = (await env.FERMI_KV.get('config:daily_brief:channel')) || 'tg'
	const chatId = await env.FERMI_KV.get('config:daily_brief:chat_id')

	if (channel === 'tg' && chatId) {
		await sendTelegramMessage(env, chatId, text)
	} else if (channel === 'wa' && chatId) {
		await sendWhatsAppMessage(env, chatId, text)
	} else if (channel === 'slack' || channel === 'sl') {
		const slackChannel = (await env.FERMI_KV.get('config:daily_brief:slack_channel')) || chatId
		if (slackChannel) {
			await sendSlackMessage(env, slackChannel, text)
		}
	}
}
