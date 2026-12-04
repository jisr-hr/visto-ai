import { isSecretPath } from './secret.ts';
import { hasHidden } from './untrusted.ts';

/**
 * Whether a path may be read as an instruction file: a configured entry, or a file a listed directory names.
 * 1 to 200 characters; no leading slash, backslash, C0 or C1 control or DEL; no empty, '.' or '..' segment; none of '*', '?', '[',
 * '<', '>', the backtick; no hidden or default-ignorable character; no space at either end; not a secret path.
 */
export function isInstructionPath(path: string): boolean {
  if (path.length < 1 || path.length > 200 || path.startsWith('/')) return false;
  if (/[\\*?[\u0000-\u001F\u007F-\u009F]/.test(path)) return false;
  // The path read, the label the model is shown and the card's row must agree: no hidden or
  // default-ignorable character, no space at either end, and none of < > and the backtick.
  if (path.trim() !== path || /[<>`]/.test(path) || hasHidden(path) || /\p{Default_Ignorable_Code_Point}/u.test(path)) return false;
  if (path.split('/').some((segment) => segment === '' || segment === '.' || segment === '..')) return false;
  return !isSecretPath(path);
}
