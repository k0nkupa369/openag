# Telegram

Telegram lets the owner message the agents from a phone. It is off by default and set up in Connectors (Telegram card). Full access devices and the owner can change it; Limited devices can view its status.

## Set up

1. In Telegram, message @BotFather, send /newbot and follow the prompts to get a bot token.
2. Set TELEGRAM_BOT_TOKEN to that token in the daemon environment and restart the daemon. The token never goes in the desk, the database, settings, logs or agent processes. Without it the card shows Needs setup.
3. Message @userinfobot in Telegram to get your numeric user id, and add it to Allowed Telegram user ids in the card.
4. Choose a destination (default: where pings and the morning brief go, normally the default bot's direct chat; or any visible chat or room), turn on Enable Telegram and save. Send your bot a message.

The card shows Connected, the bot username, the time of the last message received and any error. Off means the switch is off. Error means something is failing now, for example a rejected token, a destination that no longer exists or a reply Telegram refused; it clears when the next attempt succeeds.

## What reaches agents

- Only text from private chats with your bot, sent by a Telegram user id on the allow-list. An empty list allows nobody.
- Messages from anyone else, group chats, channels and edited messages are ignored without a reply. Photos, voice notes, files and stickers get a short note that only text is supported.
- Accepted messages arrive in the destination conversation as ordinary owner messages marked [Telegram], and go through the same permission gate as desk messages. They are rate limited per user and redacted before agents see them. Agents see the earlier conversation, so follow-up questions work.

## Replies and approvals

- Only replies to messages that came from Telegram are sent back to Telegram, as plain text split into several messages when long. Desk conversations are not copied there.
- Approvals are never decided in Telegram. When an agent is waiting for a decision, Telegram only says "Waiting for your decision in the OpenAg desk." with no tool name or details. Open the desk to accept, edit, respond or ignore.
- An agent's open question appears in Telegram as text. Your Telegram reply is posted as an ordinary message; it does not answer the question. Answer it in the desk.

## Privacy

Telegram does not end-to-end encrypt bot chats, so Telegram can read these messages. Keep sensitive requests in the desk. OpenAg reaches Telegram outbound only (long polling); no public address or tunnel is needed.

Not supported: deciding approvals in Telegram, group chats, media in either direction and proactive pings or the morning brief. See [Telegram behaviour](../notes/telegram.md) for exact limits and verified API facts.
