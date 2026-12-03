// Saves a file the page holds: an object URL on a temporary link with `download`, clicked, then revoked a few seconds later. No
// inline script and no remote origin, which the page's content security policy forbids.

/** How long the object URL outlives the click: some browsers cancel a download whose URL is revoked at once. */
const REVOKE_AFTER_MS = 10_000;

/** Saves `file` under `name`: an object URL on a temporary <a download>, clicked, the link removed, the URL revoked on a timer. */
export function saveFile(name: string, file: Blob): void {
  const url = URL.createObjectURL(file);
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.hidden = true;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), REVOKE_AFTER_MS);
}
