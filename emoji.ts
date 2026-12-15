// Slack sends names without colons. Unset and blank both disable a reaction.
export function emojiName(env: NodeJS.ProcessEnv, key: string): string | undefined {
  const raw = env[key]?.trim();
  if (!raw) return;
  const name = raw.replace(/^:|:$/g, '');
  if (!/^[a-z0-9_+-]{1,100}$/.test(name)) throw new Error(`${key} must be a valid Slack emoji name.`);
  return name;
}

export function warningText(text: string, emoji?: string) {
  return emoji ? `:${emoji}: ${text}` : text;
}
