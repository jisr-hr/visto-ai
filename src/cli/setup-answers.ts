import { APP_NAME, ORG_LOGIN } from '../forge/github/create-app.ts';

/** A typed answer that passed (`value`, cleaned) or one sentence saying what to type instead (`problem`). */
export type Checked = { value: string } | { problem: string };

const OPENROUTER = 'https://openrouter.ai/api/v1';
const SECRET = /^[^\s$'"`\\]+$/;
const SELF_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]', '0.0.0.0']);

function parse(text: string): URL | undefined {
  return URL.canParse(text) ? new URL(text) : undefined;
}

/** The public address of this server: an https origin and nothing after it. */
export function checkPublicUrl(text: string): Checked {
  const url = parse(text.trim());
  if (url === undefined || url.protocol !== 'https:') return { problem: 'Give a public address that starts with https://, for example https://reviews.example.test.' };
  if (url.username !== '' || url.password !== '') return { problem: 'Leave out the username and password; give only the address, for example https://reviews.example.test.' };
  if (url.pathname !== '/' || url.search !== '' || url.hash !== '') return { problem: 'Give only the address, with no path, query or fragment, for example https://reviews.example.test.' };
  return { value: url.origin };
}

export function checkAppName(text: string): Checked {
  const name = text.trim();
  return APP_NAME.test(name) ? { value: name } : { problem: 'Use 1 to 34 letters, digits, spaces, dots, dashes or underscores.' };
}

/** Empty means the app belongs to the person, not an organisation. */
export function checkOrg(text: string): Checked {
  const org = text.trim();
  if (org === '') return { value: '' };
  return ORG_LOGIN.test(org) ? { value: org } : { problem: 'Give the organisation login (letters, digits and dashes, up to 39), or leave it empty for none.' };
}

export function checkModel(text: string): Checked {
  const model = text.trim();
  return model !== '' && !/\s/.test(model) ? { value: model } : { problem: 'Give the model name as one word, for example vendor/model-a.' };
}

/** Empty means OpenRouter. */
export function checkBaseUrl(text: string): Checked {
  const raw = text.trim();
  if (raw === '') return { value: OPENROUTER };
  // URL alone would take http:foo, with no slashes, and the raw text is what is written.
  const url = /^https?:\/\//.test(raw) ? parse(raw) : undefined;
  if (url === undefined || url.hostname === '') return { problem: 'Give an address that starts with http:// or https://, or leave it empty for OpenRouter.' };
  // fetch refuses a URL with credentials, so every model call would fail; the key goes in .env instead.
  if (url.username !== '' || url.password !== '') return { problem: 'Leave out the username and password; the model key is asked for next.' };
  return { value: raw.replace(/\/+$/, '') };
}

/** A value that goes into a generated file unquoted, so it must contain nothing a shell or compose would change. */
export function checkSecretValue(text: string): Checked {
  const value = text.trim();
  return SECRET.test(value) ? { value } : { problem: 'Give a value that is not empty and has no spaces, quotes, backslashes, backticks or dollar signs.' };
}

export function checkDatabaseUrl(text: string): Checked {
  const checked = checkSecretValue(text);
  if ('problem' in checked) return checked;
  const url = /^postgres(ql)?:\/\//.test(checked.value) ? parse(checked.value) : undefined;
  if (url === undefined || url.hostname === '') return { problem: 'Give a database address that starts with postgres:// or postgresql:// and names a host.' };
  if (SELF_HOSTS.has(url.hostname)) {
    return { problem: 'Inside the container that address is the container itself; give an address the container can reach, such as the server\'s own address.' };
  }
  return checked;
}

export function webhookUrlOf(publicUrl: string): string {
  return `${publicUrl}/webhooks/github`;
}
