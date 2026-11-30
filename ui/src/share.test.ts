import { expect, test } from 'vitest';

const { process } = globalThis as unknown as {
  process: { getBuiltinModule(id: 'node:fs'): { readFileSync(path: string): Uint8Array & { toString(encoding: 'utf8'): string } } };
};
/** A file of this package, given by its path from the folder of this file. */
function packageFile(path: string): Uint8Array & { toString(encoding: 'utf8'): string } {
  const here = decodeURIComponent(new URL(import.meta.url).pathname);
  return process.getBuiltinModule('node:fs').readFileSync(here.slice(0, here.lastIndexOf('/') + 1) + path);
}

test("a shared link's preview: the page names its image by the deployment's full address, and the image is a 1200x630 PNG", () => {
  const page = packageFile('../index.html').toString('utf8');
  const head = page.slice(page.indexOf('<head>'), page.indexOf('</head>'));
  expect(head).toContain('<meta property="og:image" content="%PUBLIC_URL%/ui/share.png">');
  expect(head).toContain('<meta property="og:image:width" content="1200">');
  expect(head).toContain('<meta property="og:image:height" content="630">');
  expect(head).toContain('<meta name="twitter:card" content="summary_large_image">');
  for (const tag of ['og:title', 'og:description', 'og:image:alt']) expect(head).toMatch(new RegExp(`<meta property="${tag}" content="[^"%]+">`));

  const image = packageFile('../public/share.png');
  const view = new DataView(image.buffer, image.byteOffset, image.byteLength);
  expect([...image.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  expect([view.getUint32(16), view.getUint32(20)]).toEqual([1200, 630]);
  // small enough for every preview to fetch
  expect(image.byteLength).toBeLessThan(300_000);
});
