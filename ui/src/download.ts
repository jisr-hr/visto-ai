// Saves a file the page holds: an object URL on a temporary link with `download`, clicked, then revoked. No inline script and
// no remote origin, which the page's content security policy forbids.

/** Saves `file` under `name`: an object URL on a temporary <a download>, clicked, then revoked. */
export function saveFile(name: string, file: Blob): void {
  const url = URL.createObjectURL(file);
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.hidden = true;
  document.body.append(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}
