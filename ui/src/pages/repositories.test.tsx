import { act, render, screen, within } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { afterEach, expect, test, vi } from 'vitest';
import { RequestFailed } from '../api.ts';
import type { Api } from '../api.ts';
import type { Activity, ApprovalCard, ApprovalShort, Me, Quality, QualityAnswer, Reviews } from '../api-types.ts';
import { App } from '../app.tsx';
import { saveFile } from '../download.ts';
import { QUALITY_RETRY_MS } from './repositories.tsx';

vi.mock('../download.ts', () => ({ saveFile: vi.fn() }));

const NOW = '2026-03-01T10:00:00.000Z';
const ME: Me = { name: 'octo-lead', kind: 'github', role: 'admin', csrf: 'csrf-token-for-tests', mode: 'live', repositories: ['acme/shop', 'acme/web'] };
const ACTIVITY: Activity = { now: NOW, places: { reviews: 2, withdrawals: 2 }, paused: null, jobs: [], withdrawals: [] };
const REVIEWS: Reviews = { now: NOW, windowDays: 30, total: 0, reviews: [], next: null };

/** An API that answers what `over` says for a method, canned values for the layout's reads, and rejects any other; records each call. */
function fakeApi(over: Partial<Record<keyof Api, (...args: never[]) => Promise<unknown>>> = {}) {
  const calls: unknown[][] = [];
  const api = new Proxy({}, {
    get: (_target, name: string) => (...args: unknown[]) => {
      calls.push([name, ...args]);
      const given = over[name as keyof Api] as ((...a: unknown[]) => Promise<unknown>) | undefined;
      if (given) return given(...args);
      if (name === 'me') return Promise.resolve(ME);
      if (name === 'activity') return Promise.resolve(ACTIVITY);
      if (name === 'reviews') return Promise.resolve(REVIEWS);
      return Promise.reject(new RequestFailed(500, 'not_expected'));
    },
  }) as Api;
  return { api, calls };
}

const measure = (part: number, of: number) => ({ share: of === 0 ? null : Math.round((part / of) * 1000) / 1000, part, of });
const row = (threshold: number, current: boolean, blocks: [number, number], files: [number, number], benefit: [number, number], focus: [number, number]) => ({
  threshold, current, safetyBlocks: measure(...blocks), safetyFiles: measure(...files), benefit: measure(...benefit), focus: measure(...focus),
});

function quality(over: Partial<Quality> = {}): Quality {
  return {
    repository: 'acme/shop', window: 30, threshold: 70, closed: 127, pullRequests: 127, unreadable: 0, cut: { pulls: false, comments: false, runs: false },
    rows: [
      row(20, false, [0, 74], [0, 71], [8, 127], [5753, 9412]),
      row(70, true, [3, 74], [5, 71], [52, 127], [1694, 9412]),
      row(90, false, [16, 74], [18, 71], [99, 127], [376, 9412]),
    ],
    stepped: [], reverts: { merged: 2, approved: 0 }, audits: { drawn: 6, needed: 1 },
    feedback: { helpful: 31, notHelpful: 5, reasons: [{ reason: 'repeats a settled thread', count: 3 }, { reason: 'too long', count: 1 }] },
    ...over,
  };
}
const ready = (over: Partial<Quality> = {}): QualityAnswer => ({ now: NOW, state: 'ready', quality: quality(over) });
const LIST = { now: NOW, repositories: ['acme/shop', 'acme/web'] };

function open(api: Api, search = '') {
  window.history.replaceState(null, '', `/ui/repositories${search}`);
  return render(<App api={api} />);
}
const settle = () => act(() => vi.advanceTimersByTimeAsync(0));
const classes = (element: Element | null | undefined): string[] => [...(element?.classList ?? [])].sort();
const cardOf = (heading: string): HTMLElement => screen.getByRole('heading', { level: 2, name: heading }).closest('[data-slot="card"]') as HTMLElement;

afterEach(() => {
  vi.useRealTimers();
  window.history.replaceState(null, '', '/');
});

test('the headline cards and the table say each number with its count at the threshold, the current row marked', async () => {
  const { api } = fakeApi({ repositories: () => Promise.resolve(LIST), quality: () => Promise.resolve(ready()) });
  open(api);

  expect(await screen.findByRole('heading', { level: 1, name: 'Repositories' })).toBeInTheDocument();
  expect(screen.getByText('How well the score tells what needs a person, measured from what people did')).toBeInTheDocument();
  const headline = await screen.findByRole('region', { name: 'Headline numbers at the threshold' });
  expect(classes(headline)).toEqual(['gap-4', 'grid', 'grid-cols-[repeat(auto-fit,minmax(210px,1fr))]']);
  expect(within(headline).getByText('Safety, by block')).toBeInTheDocument();
  expect(within(headline).getByText('4%')).toBeInTheDocument();
  expect(within(headline).getByText('3 of 74 blocks that needed a person were under 70%. Lower is better.')).toBeInTheDocument();
  expect(within(headline).getByText('41%')).toBeInTheDocument();
  expect(within(headline).getByText('In 52 of 127 pull requests nothing reached 70%.')).toBeInTheDocument();
  expect(within(headline).getByText('18%')).toBeInTheDocument();
  expect(within(headline).getByText('of 9,412 changed lines in pull requests that needed a person were flagged for them.')).toBeInTheDocument();
  expect(within(headline).getByText('2')).toBeInTheDocument();
  expect(within(headline).getByText('reverts')).toBeInTheDocument();
  expect(classes(within(headline).getByText('reverts'))).toEqual(['font-medium', 'text-base', 'text-muted']);
  expect(within(headline).getByText('0 of them approved by the bot. Audit: 6 drawn, 1 needed a person.')).toBeInTheDocument();

  const table = cardOf('At each threshold');
  expect(within(table).getByText("The highlighted row is the repository's own threshold")).toBeInTheDocument();
  expect(within(table).getAllByRole('columnheader').map((cell) => cell.textContent)).toEqual(['Threshold', 'Safety, by block', 'Safety, by file', 'Benefit', 'Focus']);
  const rows = within(table).getAllByRole('row').slice(1);
  expect(rows).toHaveLength(3);
  expect(within(rows[0]!).getAllByRole('cell').map((cell) => cell.textContent)).toEqual(['20%', '0% 0 of 74', '0% 0 of 71', '6% 8 of 127', '61%']);
  const current = within(rows[1]!).getAllByRole('cell');
  expect(current.map((cell) => cell.textContent)).toEqual(['70%current', '4% 3 of 74', '7% 5 of 71', '41% 52 of 127', '18%']);
  expect(within(current[0]!).getByText('current')).toHaveAttribute('data-slot', 'badge');
  for (const cell of current) expect(cell).toHaveClass('bg-accent-soft');
  for (const cell of within(rows[0]!).getAllByRole('cell')) expect(cell).not.toHaveClass('bg-accent-soft');
  expect(
    within(table).getByText(
      'A block needed a person when someone other than the author commented on its lines and the lines changed in a later commit, as the pull request\'s last review saw them: the diff at the merge is not stored. Labels per block are fewer than per file, so the block numbers need more history before they mean much.',
    ),
  ).toBeInTheDocument();
  expect(screen.getByRole('combobox', { name: 'Window' })).toHaveValue('30');
});

test('a tab and the window choose what is read, and ?repo= opens that repository', async () => {
  const user = userEvent.setup();
  const { api, calls } = fakeApi({ repositories: () => Promise.resolve(LIST), quality: (repository: never) => Promise.resolve(ready({ repository })) });
  open(api, '?repo=ACME/Web');

  const tabs = await screen.findByRole('tablist', { name: 'Repository' });
  expect(within(tabs).getAllByRole('tab').map((tab) => tab.textContent)).toEqual(['acme/shop', 'acme/web']);
  expect(within(tabs).getByRole('tab', { name: 'acme/web' })).toHaveAttribute('aria-selected', 'true');
  expect(within(tabs).getByRole('tab', { name: 'acme/shop' })).toHaveAttribute('aria-selected', 'false');
  expect(classes(within(tabs).getByRole('tab', { name: 'acme/web' }))).toContain('border-accent');
  expect(calls.filter(([name]) => name === 'repositories')).toHaveLength(1);
  expect(calls.filter(([name]) => name === 'quality')).toEqual([['quality', 'acme/web', 30]]);

  await user.click(within(tabs).getByRole('tab', { name: 'acme/shop' }));
  expect(window.location.search).toBe('?repo=acme%2Fshop');
  expect(within(tabs).getByRole('tab', { name: 'acme/shop' })).toHaveAttribute('aria-selected', 'true');
  expect(calls.filter(([name]) => name === 'quality')).toEqual([['quality', 'acme/web', 30], ['quality', 'acme/shop', 30]]);

  const select = screen.getByRole('combobox', { name: 'Window' });
  expect([...select.querySelectorAll('option')].map((option) => option.textContent)).toEqual(['Last 30 days', 'Last 90 days', 'Since install']);
  await user.selectOptions(select, 'Since install');
  expect(calls.filter(([name]) => name === 'quality').at(-1)).toEqual(['quality', 'acme/shop', 'all']);
  await user.selectOptions(select, 'Last 90 days');
  expect(calls.filter(([name]) => name === 'quality').at(-1)).toEqual(['quality', 'acme/shop', 90]);
});

test('a repository the list does not hold opens the first one', async () => {
  const { api, calls } = fakeApi({ repositories: () => Promise.resolve(LIST), quality: () => Promise.resolve(ready()) });
  open(api, '?repo=acme/none');
  expect(await screen.findByRole('tab', { name: 'acme/shop', selected: true })).toBeInTheDocument();
  expect(calls.filter(([name]) => name === 'quality')).toEqual([['quality', 'acme/shop', 30]]);
});

test('the blocks stepped in on and the feedback are listed, and their absence said', async () => {
  const stepped = [{ path: 'src/cart/discount.ts', number: 119, score: 55 }, { path: 'src/checkout/address.ts', number: 112, score: 48 }];
  let answer = ready({ stepped });
  const { api } = fakeApi({ repositories: () => Promise.resolve(LIST), quality: () => Promise.resolve(answer) });
  const user = userEvent.setup();
  open(api);

  const blocks = (await screen.findByRole('heading', { level: 2, name: 'Blocks a person stepped in on, under the threshold' })).closest('[data-slot="card"]') as HTMLElement;
  expect(classes(blocks)).toContain('basis-[360px]');
  expect(within(blocks).getByText('src/cart/discount.ts')).toHaveClass('font-mono');
  expect(within(blocks).getByText('#119')).toBeInTheDocument();
  expect(within(blocks).getByText('scored 55%')).toBeInTheDocument();
  expect(within(blocks).getByText('scored 48%')).toBeInTheDocument();
  const feedback = cardOf('Reviewer feedback');
  expect(within(feedback).getByText('86%')).toBeInTheDocument();
  expect(within(feedback).getByText('helpful, 31 of 36 answers')).toBeInTheDocument();
  expect(within(feedback).getByText('Reasons given when not helpful')).toBeInTheDocument();
  // Each reason is a person's text, in a <bdi> of its own.
  const reasons = within(feedback).getByText('Repeats a settled thread').parentElement!;
  expect(reasons.textContent).toBe('Repeats a settled thread (3), too long (1)');
  expect([...reasons.querySelectorAll('bdi')].map((one) => one.textContent)).toEqual(['Repeats a settled thread', 'too long']);

  answer = ready({ feedback: { helpful: 1, notHelpful: 0, reasons: [] } });
  await user.selectOptions(screen.getByRole('combobox', { name: 'Window' }), 'Last 90 days');
  expect(await screen.findByText('None in this window.')).toBeInTheDocument();
  expect(screen.getByText('helpful, 1 of 1 answer')).toBeInTheDocument();
  expect(screen.getByText('None given.')).toBeInTheDocument();

  answer = ready({ feedback: { helpful: 0, notHelpful: 0, reasons: [] } });
  await user.selectOptions(screen.getByRole('combobox', { name: 'Window' }), 'Since install');
  expect(await screen.findByText('No answer in this window.')).toBeInTheDocument();
  expect(within(cardOf('Reviewer feedback')).getByText('None')).toBeInTheDocument();
});

test('the settings link is an admin\'s only', async () => {
  const user = userEvent.setup();
  const { api } = fakeApi({ repositories: () => Promise.resolve(LIST), quality: () => Promise.resolve(ready()) });
  const { unmount } = open(api);
  const link = await screen.findByRole('link', { name: 'Settings of acme/shop' });
  expect(link).toHaveAttribute('href', '/ui/settings');
  await user.click(link);
  expect(window.location.pathname).toBe('/ui/settings');
  unmount();

  const viewer = fakeApi({
    me: () => Promise.resolve({ ...ME, role: 'viewer' }), repositories: () => Promise.resolve(LIST), quality: () => Promise.resolve(ready()),
  });
  open(viewer.api);
  expect(await screen.findByRole('tab', { name: 'acme/shop' })).toBeInTheDocument();
  expect(screen.queryByRole('link', { name: /^Settings of/ })).toBeNull();
});

test('a repository being measured is read again every five seconds until it is ready, and a failure says so', async () => {
  vi.useFakeTimers();
  const answers: QualityAnswer[] = [{ now: NOW, state: 'computing', quality: null }, { now: NOW, state: 'computing', quality: null }, ready()];
  const { api, calls } = fakeApi({ repositories: () => Promise.resolve(LIST), quality: () => Promise.resolve(answers.shift()!) });
  const reads = (): number => calls.filter(([name]) => name === 'quality').length;
  open(api);
  await settle();

  expect(QUALITY_RETRY_MS).toBe(5000);
  expect(screen.getByText("Measuring this repository's pull requests.")).toBeInTheDocument();
  expect(screen.getByRole('heading', { level: 1, name: 'Repositories' })).toBeInTheDocument();
  expect(reads()).toBe(1);
  await act(() => vi.advanceTimersByTimeAsync(4999));
  expect(reads()).toBe(1);
  await act(() => vi.advanceTimersByTimeAsync(1));
  expect(reads()).toBe(2);
  expect(screen.getByText("Measuring this repository's pull requests.")).toBeInTheDocument();
  await act(() => vi.advanceTimersByTimeAsync(5000));
  expect(reads()).toBe(3);
  expect(screen.getByText('3 of 74 blocks that needed a person were under 70%. Lower is better.')).toBeInTheDocument();
  expect(screen.queryByText("Measuring this repository's pull requests.")).toBeNull();
  await act(() => vi.advanceTimersByTimeAsync(30000));
  expect(reads()).toBe(3);
});

test('a failed measure and a failed read say so, with no alert, and Try again reads once more', async () => {
  const user = userEvent.setup();
  let answer: () => Promise<QualityAnswer> = () => Promise.resolve({ now: NOW, state: 'failed', quality: null });
  const { api, calls } = fakeApi({ repositories: () => Promise.resolve(LIST), quality: () => answer() });
  open(api);

  expect(await screen.findByText('The numbers could not be measured. They are measured again a minute after the failure.')).toBeInTheDocument();
  expect(screen.queryByRole('alert')).toBeNull();
  answer = () => Promise.reject(new RequestFailed(500, 'internal_error'));
  await user.click(screen.getByRole('button', { name: 'Try again' }));
  expect(await screen.findByText('The numbers could not be read.')).toBeInTheDocument();
  expect(screen.queryByRole('alert')).toBeNull();
  answer = () => Promise.resolve(ready());
  await user.click(screen.getByRole('button', { name: 'Try again' }));
  expect(await screen.findByText('3 of 74 blocks that needed a person were under 70%. Lower is better.')).toBeInTheDocument();
  expect(calls.filter(([name]) => name === 'quality')).toHaveLength(3);
});

test('a failed list of repositories says so and reads again', async () => {
  const user = userEvent.setup();
  let list: () => Promise<typeof LIST> = () => Promise.reject(new RequestFailed(500, 'internal_error'));
  const { api } = fakeApi({ repositories: () => list(), quality: () => Promise.resolve(ready()) });
  open(api);
  expect(await screen.findByText('The numbers could not be read.')).toBeInTheDocument();
  expect(screen.getByRole('heading', { level: 1, name: 'Repositories' })).toBeInTheDocument();
  list = () => Promise.resolve(LIST);
  await user.click(screen.getByRole('button', { name: 'Try again' }));
  expect(await screen.findByText('3 of 74 blocks that needed a person were under 70%. Lower is better.')).toBeInTheDocument();
});

test('too few labels, a cut, unreadable runs and no repository are said', async () => {
  let answer = ready({ rows: [row(70, true, [1, 4], [1, 4], [52, 127], [1, 10])], cut: { pulls: true, comments: false, runs: true }, unreadable: 1 });
  const { api } = fakeApi({ repositories: () => Promise.resolve(LIST), quality: () => Promise.resolve(answer) });
  const user = userEvent.setup();
  open(api);

  expect(await screen.findByText('1 of 4 blocks that needed a person were under 70%. Lower is better. Not enough labels yet to mean much.')).toBeInTheDocument();
  expect(screen.getByText('Measured on the newest 300 pull requests closed in this window.')).toBeInTheDocument();
  expect(screen.getByText('Some comments or runs were past what one measure reads, and were left out.')).toBeInTheDocument();
  expect(screen.getByText('1 pull request left out: their stored scores could not be read.')).toBeInTheDocument();

  // Closed, but none measured: the unreadable ones are said, and not that none closed.
  answer = ready({ closed: 3, pullRequests: 0, unreadable: 3, rows: [row(70, true, [0, 0], [0, 0], [0, 0], [0, 0])] });
  await user.selectOptions(screen.getByRole('combobox', { name: 'Window' }), 'Last 90 days');
  expect(await screen.findByText('3 pull requests left out: their stored scores could not be read.')).toBeInTheDocument();
  expect(screen.queryByText('No pull request closed in this window.')).toBeNull();
  expect(screen.queryByText(/newest 300/)).toBeNull();

  answer = ready({ closed: 0, pullRequests: 0, rows: [row(70, true, [0, 0], [0, 0], [0, 0], [0, 0])] });
  await user.selectOptions(screen.getByRole('combobox', { name: 'Window' }), 'Since install');
  expect(await screen.findByText('No pull request closed in this window.')).toBeInTheDocument();
});

test('two blocks of one file of one pull request are both listed, each its own row', async () => {
  const errors = vi.spyOn(console, 'error');
  const twice = { path: 'src/cart/discount.ts', number: 119, score: 55 };
  const { api } = fakeApi({ repositories: () => Promise.resolve(LIST), quality: () => Promise.resolve(ready({ stepped: [twice, { ...twice, score: 48 }, twice] })) });
  open(api);
  const blocks = (await screen.findByRole('heading', { level: 2, name: 'Blocks a person stepped in on, under the threshold' })).closest('[data-slot="card"]') as HTMLElement;
  expect(within(blocks).getAllByText('src/cart/discount.ts')).toHaveLength(3);
  expect(within(blocks).getAllByText('scored 55%')).toHaveLength(2);
  expect(errors.mock.calls.some((call) => String(call[0]).includes('same key'))).toBe(false);
  errors.mockRestore();
});

test('with no repository reviewed, it says so and reads no quality', async () => {
  const { api, calls } = fakeApi({ repositories: () => Promise.resolve({ now: NOW, repositories: [] }) });
  open(api);
  expect(await screen.findByText('No repository has been reviewed yet.')).toBeInTheDocument();
  expect(screen.getByRole('heading', { level: 1, name: 'Repositories' })).toBeInTheDocument();
  expect(calls.filter(([name]) => name === 'quality')).toHaveLength(0);
});

const SHADOW = { mode: 'shadow', threads: 'strict', auditShare: 5 } as const;
function card(over: Partial<ApprovalCard> = {}): ApprovalCard {
  return {
    shown: 'shadow', decided: 96, approved: 41, steppedIn: 3, commented: 3, merged: 39, reverted: 1, neither: 37, audit: null,
    reasons: [{ code: 'needs_human', count: 34 }, { code: 'blocking_finding', count: 11 }, { code: 'open_thread', count: 5 }, { code: 'draft', count: 3 }, { code: 'from_fork', count: 2 }],
    needed: [
      { number: 482, run: 9001, title: 'Cache the price list for an hour', what: 'stepped_in', by: null, score: 38 },
      { number: 431, run: 9002, title: 'Retry failed webhook deliveries', what: 'reverted', by: 436, score: 44 },
    ],
    otherMode: 0, rule: { state: 'off', code: null, branch: 'main' },
    ...over,
  };
}
const withCard = (over: Partial<ApprovalCard> = {}, short: ApprovalShort = SHADOW): QualityAnswer => ({ ...ready({ approval: card(over) }), approval: short });
const approvalCard = (): HTMLElement => cardOf('Automatic approval');

test('in shadow the card says what approval would have done', async () => {
  const { api } = fakeApi({ repositories: () => Promise.resolve(LIST), quality: () => Promise.resolve(withCard()) });
  open(api);

  const shown = await screen.findByRole('heading', { level: 2, name: 'Automatic approval' });
  const box = approvalCard();
  expect(within(box).getByText('Shadow')).toHaveAttribute('data-slot', 'badge');
  expect(within(box).getByText('Decided on every review, posted on none.')).toBeInTheDocument();
  expect(within(box).getByText('Would have approved')).toBeInTheDocument();
  expect(within(box).getByText('41')).toBeInTheDocument();
  expect(within(box).getByText('of 96 pull requests reviewed and closed, 43%')).toBeInTheDocument();
  expect(within(box).getByText('A person stepped in')).toBeInTheDocument();
  expect(
    within(box).getByText('of the 41, 7%. They commented and the lines changed afterwards, or asked for changes. On 3 more a person commented and nothing changed.'),
  ).toBeInTheDocument();
  expect(within(box).getByText('of the 39 merged, 3%')).toBeInTheDocument();
  expect(within(box).getByText('37 of the 41').tagName).toBe('STRONG');
  expect(within(box).getByText('went through with neither.', { exact: false })).toBeInTheDocument();
  const notice = within(box).getByText('Setup still to do before real approval.').parentElement!;
  expect(notice.textContent).toContain('The branch main does not dismiss stale approvals when new commits are pushed, nor require the merge gate\'s check.');
  expect(notice.textContent).toContain('so the numbers above already show what you would get once it is set.');
  expect(classes(notice)).toContain('bg-warn-bg');
  expect(within(box).getByText('Why the other 55 would not be approved')).toBeInTheDocument();
  expect(within(box).getByText('Something needs a person')).toBeInTheDocument();
  expect(within(box).getByText('needs_human')).toBeInTheDocument();
  expect(within(box).getByText('34')).toBeInTheDocument();
  expect(within(box).getByText('Would-be approvals that needed a person')).toBeInTheDocument();
  const link = within(box).getByRole('link', { name: '#482' });
  expect(link).toHaveAttribute('href', '/ui/reviews/9001');
  expect(within(box).getByText('Cache the price list for an hour')).toBeInTheDocument();
  expect(within(box).getByText('Stepped in')).toHaveAttribute('data-slot', 'badge');
  expect(within(box).getByText('Reverted by #436')).toHaveAttribute('data-slot', 'badge');
  expect(within(box).getByText('38%')).toBeInTheDocument();
  expect(within(box).queryByText(/more pull requests of this window/)).toBeNull();
  expect(within(box).getByText(/each by its first would-be approval/)).toBeInTheDocument();
  expect(within(box).queryByText(/Fewer than 20/)).toBeNull();

  // In the page: after the headline numbers, before the thresholds.
  const headline = screen.getByRole('region', { name: 'Headline numbers at the threshold' });
  const thresholds = cardOf('At each threshold');
  expect(headline.compareDocumentPosition(shown) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(shown.compareDocumentPosition(thresholds) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});

test('with approval on the card says Approved, Audit sample and Reverted', async () => {
  const on: ApprovalShort = { mode: 'on', threads: 'strict', auditShare: 5 };
  const { api } = fakeApi({
    repositories: () => Promise.resolve(LIST),
    quality: () => Promise.resolve(withCard({
      shown: 'on', audit: { drawn: 4, needed: 0, of: 60 }, otherMode: 7, rule: null, approved: 60, decided: 100, merged: 58, reverted: 2,
      needed: [{ number: 12, run: 55, title: null, what: 'stepped_in', by: null, score: 20 }],
    }, on)),
  });
  open(api);
  await screen.findByRole('heading', { level: 2, name: 'Automatic approval' });
  const box = approvalCard();
  expect(within(box).getByText('On, strict, 5% audit')).toHaveAttribute('data-slot', 'badge');
  expect(within(box).queryByText('Decided on every review, posted on none.')).toBeNull();
  expect(within(box).getByText('Approved')).toBeInTheDocument();
  expect(within(box).getByText('of 100 pull requests reviewed and closed, 60%')).toBeInTheDocument();
  expect(within(box).getByText('Audit sample')).toBeInTheDocument();
  expect(within(box).getByText('drawn for a person out of 60 it would approve. None needed one.')).toBeInTheDocument();
  expect(within(box).getByText('of the 58 merged under an approval, 3%. Counted only while the approval was never withdrawn.')).toBeInTheDocument();
  expect(within(box).queryByText('Setup still to do before real approval.')).toBeNull();
  expect(within(box).getByText('Why the other 40 were not approved')).toBeInTheDocument();
  expect(within(box).getByText('Approved pull requests that needed a person')).toBeInTheDocument();
  expect(within(box).getByText('7 more pull requests of this window were decided in shadow, and are not counted here.')).toBeInTheDocument();
  expect(within(box).getByText(/each by its first approval/)).toBeInTheDocument();
});

test('the card reads right for a count of one, in shadow and with approval on', async () => {
  const on: ApprovalShort = { mode: 'on', threads: 'strict', auditShare: 5 };
  const one = open(fakeApi({
    repositories: () => Promise.resolve(LIST),
    quality: () => Promise.resolve(withCard({ decided: 2, approved: 1, otherMode: 1, merged: 1, steppedIn: 0, commented: 1 })),
  }).api);
  await screen.findByRole('heading', { level: 2, name: 'Automatic approval' });
  let box = approvalCard();
  expect(within(box).getByText('Why the other 1 would not be approved')).toBeInTheDocument();
  expect(within(box).getByText('of 2 pull requests reviewed and closed, 50%')).toBeInTheDocument();
  expect(within(box).getByText('1 more pull request of this window was decided with approval on, and is not counted here.')).toBeInTheDocument();
  expect(within(box).getByText(/On 1 more a person commented and nothing changed\./)).toBeInTheDocument();
  one.unmount();

  const single = open(fakeApi({
    repositories: () => Promise.resolve(LIST),
    quality: () => Promise.resolve(withCard({ decided: 1, approved: 0, otherMode: 1, merged: 0, steppedIn: 0, commented: 0, neither: 0 })),
  }).api);
  await screen.findByRole('heading', { level: 2, name: 'Automatic approval' });
  box = approvalCard();
  expect(within(box).getByText('of 1 pull request reviewed and closed, 0%')).toBeInTheDocument();
  single.unmount();

  const onView = open(fakeApi({
    repositories: () => Promise.resolve(LIST),
    quality: () => Promise.resolve(withCard({ shown: 'on', audit: null, otherMode: 1, rule: null, decided: 2, approved: 1, merged: 1, reverted: 0 }, on)),
  }).api);
  await screen.findByRole('heading', { level: 2, name: 'Automatic approval' });
  box = approvalCard();
  expect(within(box).getByText('Why the other 1 was not approved')).toBeInTheDocument();
  expect(within(box).getByText('1 more pull request of this window was decided in shadow, and is not counted here.')).toBeInTheDocument();
  onView.unmount();
});

test('the card draws a divider between its three numbers and between its two lists, wherever they sit side by side or stacked', async () => {
  const { api } = fakeApi({ repositories: () => Promise.resolve(LIST), quality: () => Promise.resolve(withCard()) });
  open(api);
  await screen.findByRole('heading', { level: 2, name: 'Automatic approval' });
  const box = approvalCard();
  // The columns sit on the border colour with a one pixel gap, so the gap shows as a vertical line beside each other and a horizontal one stacked.
  const stats = within(box).getByText('Would have approved').parentElement!.parentElement!;
  expect(stats.children).toHaveLength(3);
  expect(classes(stats)).toEqual(expect.arrayContaining(['flex', 'flex-wrap', 'gap-px', 'bg-border']));
  for (const stat of stats.children) expect(classes(stat)).toContain('bg-card');
  const lists = within(box).getByText('Would-be approvals that needed a person').parentElement!.parentElement!;
  expect(lists.children).toHaveLength(2);
  expect(classes(lists)).toEqual(expect.arrayContaining(['flex', 'flex-wrap', 'gap-px', 'bg-border']));
  for (const list of lists.children) expect(classes(list)).toContain('bg-card');
});

test('an audit that needed a person says how many, and an empty list says None in this window', async () => {
  const on: ApprovalShort = { mode: 'on', threads: 'strict', auditShare: 5 };
  const { api } = fakeApi({
    repositories: () => Promise.resolve(LIST),
    quality: () => Promise.resolve(withCard({ shown: 'on', audit: { drawn: 4, needed: 2, of: 60 }, approved: 60, reasons: [], needed: [], rule: null }, on)),
  });
  open(api);
  await screen.findByRole('heading', { level: 2, name: 'Automatic approval' });
  const box = approvalCard();
  expect(within(box).getByText('drawn for a person out of 60 it would approve. 2 needed one.')).toBeInTheDocument();
  expect(within(box).getAllByText('None in this window.')).toHaveLength(2);
});

test('with no card nothing of it shows', async () => {
  const { api } = fakeApi({ repositories: () => Promise.resolve(LIST), quality: () => Promise.resolve(ready()) });
  open(api);
  await screen.findByRole('region', { name: 'Headline numbers at the threshold' });
  expect(screen.queryByRole('heading', { level: 2, name: 'Automatic approval' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Export decisions (CSV)' })).toBeNull();
});

test('mode off with shadow decisions in the window says it is off now', async () => {
  const { api } = fakeApi({
    repositories: () => Promise.resolve(LIST), quality: () => Promise.resolve(withCard({}, { mode: 'off', threads: 'strict', auditShare: 0 })),
  });
  open(api);
  await screen.findByRole('heading', { level: 2, name: 'Automatic approval' });
  const box = approvalCard();
  expect(within(box).getByText('Off')).toHaveAttribute('data-slot', 'badge');
  expect(within(box).getByText('Off now. These are the shadow decisions of this window.')).toBeInTheDocument();
});

test('below twenty the card says the numbers are too few, and still shows them', async () => {
  const shadow = fakeApi({ repositories: () => Promise.resolve(LIST), quality: () => Promise.resolve(withCard({ approved: 19, decided: 40 })) });
  const { unmount } = open(shadow.api);
  await screen.findByRole('heading', { level: 2, name: 'Automatic approval' });
  expect(within(approvalCard()).getByText('Fewer than 20 would-be approvals in this window: too few for these numbers to mean much.')).toBeInTheDocument();
  expect(within(approvalCard()).getByText('19')).toBeInTheDocument();
  unmount();

  const on = fakeApi({
    repositories: () => Promise.resolve(LIST),
    quality: () => Promise.resolve(withCard({ shown: 'on', approved: 3, decided: 10, audit: { drawn: 0, needed: 0, of: 3 }, rule: null }, { mode: 'on', threads: 'strict', auditShare: 5 })),
  });
  open(on.api);
  await screen.findByRole('heading', { level: 2, name: 'Automatic approval' });
  expect(within(approvalCard()).getByText('Fewer than 20 approvals in this window: too few for these numbers to mean much.')).toBeInTheDocument();
});

test('a rule that could not be read is said with its code', async () => {
  const { api } = fakeApi({
    repositories: () => Promise.resolve(LIST),
    quality: () => Promise.resolve(withCard({ rule: { state: 'unreadable', code: 'github_403', branch: 'main' } })),
  });
  open(api);
  await screen.findByRole('heading', { level: 2, name: 'Automatic approval' });
  const notice = within(approvalCard()).getByText('Setup still to do before real approval.').parentElement!;
  expect(notice.textContent).toContain('The rule of the branch main could not be read (github_403). Shadow decisions leave this condition out');
  expect(notice.textContent).toContain('once it can be read.');
});

test('a notice with no branch names the base branch', async () => {
  const { api } = fakeApi({
    repositories: () => Promise.resolve(LIST), quality: () => Promise.resolve(withCard({ rule: { state: 'off', code: null, branch: null } })),
  });
  open(api);
  await screen.findByRole('heading', { level: 2, name: 'Automatic approval' });
  expect(within(approvalCard()).getByText('Setup still to do before real approval.').parentElement!.textContent).toContain('The base branch does not dismiss');
});

test('only an admin sees Export decisions, and it saves the window shown', async () => {
  const user = userEvent.setup();
  vi.mocked(saveFile).mockClear();
  const file = new Blob(['x']);
  const { api, calls } = fakeApi({
    repositories: () => Promise.resolve(LIST), quality: () => Promise.resolve(withCard()), decisions: () => Promise.resolve({ name: 'decisions-acme-shop.csv', file }),
  });
  const { unmount } = open(api);
  await user.click(await screen.findByRole('button', { name: 'Export decisions (CSV)' }));
  await screen.findByRole('button', { name: 'Export decisions (CSV)' });
  expect(calls.filter(([name]) => name === 'decisions')).toEqual([['decisions', 'acme/shop', { from: '2026-01-31', to: '2026-03-01' }]]);
  expect(saveFile).toHaveBeenCalledWith('decisions-acme-shop.csv', file);

  await user.selectOptions(screen.getByRole('combobox', { name: 'Window' }), 'Since install');
  await user.click(await screen.findByRole('button', { name: 'Export decisions (CSV)' }));
  expect(calls.filter(([name]) => name === 'decisions').at(-1)).toEqual(['decisions', 'acme/shop', null]);
  await user.selectOptions(screen.getByRole('combobox', { name: 'Window' }), 'Last 90 days');
  await user.click(await screen.findByRole('button', { name: 'Export decisions (CSV)' }));
  expect(calls.filter(([name]) => name === 'decisions').at(-1)).toEqual(['decisions', 'acme/shop', { from: '2025-12-02', to: '2026-03-01' }]);
  unmount();

  for (const me of [{ ...ME, role: 'viewer' as const }, { ...ME, role: 'viewer' as const, kind: 'guest' as const, csrf: '' }]) {
    const other = fakeApi({ me: () => Promise.resolve(me), repositories: () => Promise.resolve(LIST), quality: () => Promise.resolve(withCard()) });
    const view = open(other.api);
    await screen.findByRole('heading', { level: 2, name: 'Automatic approval' });
    expect(screen.queryByRole('button', { name: 'Export decisions (CSV)' })).toBeNull();
    view.unmount();
  }
});

test('the button is disabled until the export is answered', async () => {
  const user = userEvent.setup();
  let answer: (value: { name: string; file: Blob }) => void = () => undefined;
  const { api } = fakeApi({
    repositories: () => Promise.resolve(LIST), quality: () => Promise.resolve(withCard()), decisions: () => new Promise((resolve) => { answer = resolve; }),
  });
  open(api);
  const button = await screen.findByRole('button', { name: 'Export decisions (CSV)' });
  await user.click(button);
  expect(button).toBeDisabled();
  await act(async () => answer({ name: 'x.csv', file: new Blob([]) }));
  expect(button).toBeEnabled();
});

test('a refused export says why', async () => {
  const user = userEvent.setup();
  const sentences: Array<[RequestFailed, string]> = [
    [new RequestFailed(422, 'range_too_large'), 'This window holds too many decisions to export at once. Choose a shorter window, or use the command with dates.'],
    [new RequestFailed(503, 'busy'), 'Another export is running. Try again when it has ended.'],
    [new RequestFailed(500, 'boom'), 'The export failed.'],
  ];
  let next = 0;
  const { api } = fakeApi({
    repositories: () => Promise.resolve(LIST), quality: () => Promise.resolve(withCard()), decisions: () => Promise.reject(sentences[next++]![0]),
  });
  open(api);
  const button = await screen.findByRole('button', { name: 'Export decisions (CSV)' });
  for (const [, text] of sentences) {
    await user.click(button);
    expect(await screen.findByText(text)).toBeInTheDocument();
    expect(button).toBeEnabled();
  }
  expect(screen.queryByText('Another export is running. Try again when it has ended.')).toBeNull();
});

test('an export whose file cannot be saved says it failed, and the button is enabled again', async () => {
  const user = userEvent.setup();
  vi.mocked(saveFile).mockClear();
  vi.mocked(saveFile).mockImplementationOnce(() => { throw new Error('no download'); });
  const { api } = fakeApi({
    repositories: () => Promise.resolve(LIST), quality: () => Promise.resolve(withCard()), decisions: () => Promise.resolve({ name: 'x.csv', file: new Blob([]) }),
  });
  open(api);
  const button = await screen.findByRole('button', { name: 'Export decisions (CSV)' });
  await user.click(button);
  expect(await screen.findByText('The export failed.')).toBeInTheDocument();
  expect(button).toBeEnabled();
});

test('a refused export is not said again for another window or another repository', async () => {
  const user = userEvent.setup();
  const { api } = fakeApi({
    repositories: () => Promise.resolve(LIST), quality: (repository: never) => Promise.resolve({ ...withCard(), quality: quality({ repository, approval: withCard().quality!.approval }) }),
    decisions: () => Promise.reject(new RequestFailed(503, 'busy')),
  });
  open(api);
  const busy = 'Another export is running. Try again when it has ended.';
  await user.click(await screen.findByRole('button', { name: 'Export decisions (CSV)' }));
  expect(await screen.findByText(busy)).toBeInTheDocument();
  await user.selectOptions(screen.getByRole('combobox', { name: 'Window' }), 'Last 90 days');
  await screen.findByRole('button', { name: 'Export decisions (CSV)' });
  expect(screen.queryByText(busy)).toBeNull();

  await user.click(await screen.findByRole('button', { name: 'Export decisions (CSV)' }));
  expect(await screen.findByText(busy)).toBeInTheDocument();
  await user.click(within(screen.getByRole('tablist', { name: 'Repository' })).getByRole('tab', { name: 'acme/web' }));
  await screen.findByRole('button', { name: 'Export decisions (CSV)' });
  expect(screen.queryByText(busy)).toBeNull();
});
