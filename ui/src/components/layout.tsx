// The layout of the approved mockups (Activity.dc.html, lines 48 to 73): the sidebar with the brand, the entries, the mode, who
// is signed in, the theme switch and sign-out (call 24), around the page in the main box (Task 10, rules 3 and 5 to 8). Settings
// is an admin's entry only, and the user block says how the person signed in (the password design 4.7).
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { MouseEvent, ReactNode } from 'react';
import { usePoll } from '../api.ts';
import type { Api } from '../api.ts';
import type { Me } from '../api-types.ts';
import { AppContext, reviewCounts } from '../context.tsx';
import type { AppContextValue } from '../context.tsx';
import { initials, plural } from '../format.ts';
import { Link, navigate, useLocation } from '../router.tsx';
import { chooseTheme, shownTheme, subscribeTheme } from '../theme.ts';
import {
  ActivityIcon, BrandMark, CloseIcon, MemoryIcon, MenuIcon, MoonIcon, OverviewIcon, RepositoriesIcon, SettingsIcon, SignInIcon, SignOutIcon,
} from './icons.tsx';
import { Badge } from './ui/badge.tsx';
import { Button } from './ui/button.tsx';

/** How often the layout reads the activity (call 23). */
export const ACTIVITY_MS = 5000;
/** The address of one review's page. */
export const REVIEW_PATH = /^\/ui\/reviews\/\d+$/;

// Each entry's classes, whole: the one on loses the muted colour and the hover of the others.
const ENTRY_OFF = 'flex min-h-10 items-center gap-2.5 rounded-lg px-2.5 py-2 text-sm font-medium text-muted no-underline hover:bg-subtle hover:text-text';
const ENTRY_ON =
  'flex min-h-10 items-center gap-2.5 rounded-lg px-2.5 py-2 text-sm font-medium no-underline bg-accent-soft text-accent-text hover:bg-accent-soft hover:text-accent-text';
// The card's classes without its shadow: cn keeps shadow-card beside shadow-none, so the mode card is not a Card.
const MODE_CARD = 'flex flex-col gap-1.5 rounded-[12px] border border-border bg-card p-3 shadow-none';
// The entries and the foot: always shown beside the page (from 820 pixels wide); on a narrow screen only once the menu is open.
const MENU_OPEN = 'flex grow flex-col gap-6';
const MENU_CLOSED = 'hidden grow flex-col gap-6 min-[820px]:flex';

// `admin`: listed only for a person whose role is admin (the API refuses a viewer the admin routes whatever is listed).
const ENTRIES: readonly { name: string; to: string; icon: ReactNode; on: (path: string) => boolean; admin?: true }[] = [
  { name: 'Overview', to: '/ui/', icon: <OverviewIcon />, on: (path) => path === '/ui/' },
  { name: 'Activity', to: '/ui/activity', icon: <ActivityIcon />, on: (path) => path === '/ui/activity' || REVIEW_PATH.test(path) },
  { name: 'Repositories', to: '/ui/repositories', icon: <RepositoriesIcon />, on: (path) => path === '/ui/repositories' },
  { name: 'Memory', to: '/ui/memory', icon: <MemoryIcon />, on: (path) => path === '/ui/memory' },
  { name: 'Settings', to: '/ui/settings', icon: <SettingsIcon />, on: (path) => path === '/ui/settings', admin: true },
];

export function Brand() {
  return (
    <div className="flex items-center gap-2.5 px-1.5">
      <BrandMark />
      <div className="flex flex-col">
        <strong className="text-[15px]">Visto AI</strong>
        <span className="text-xs text-muted">Review service</span>
      </div>
    </div>
  );
}

/** A page's header: its heading, a sub-line, and what the page puts on the right. */
export function PageHeader({ title, sub, children }: { title: string; sub?: string; children?: ReactNode }) {
  return (
    <header className="flex flex-wrap items-end justify-between gap-4">
      <div>
        <h1 className="m-0 text-2xl font-semibold tracking-[-0.01em]">{title}</h1>
        {sub === undefined ? null : <p className="mt-1 mb-0 text-sm text-muted">{sub}</p>}
      </div>
      {children}
    </header>
  );
}

function Mode({ me }: { me: Me }) {
  if (me.mode === 'live') {
    return (
      <div data-slot="card" className={MODE_CARD}>
        <Badge tone="ok" dot className="self-start">
          Live
        </Badge>
        <span className="text-xs text-muted">{`Posting reviews on ${plural(me.repositories.length, 'repository', 'repositories')}. Dry run is off.`}</span>
      </div>
    );
  }
  return (
    <div data-slot="card" className={MODE_CARD}>
      <Badge tone="warn" dot className="self-start">
        Dry run
      </Badge>
      <span className="text-xs text-muted">Reviews are recorded, nothing is posted.</span>
    </div>
  );
}

/**
 * The frame of a signed-in person. It reads the activity every 5 seconds (not while the page is hidden) and puts it, with the
 * API and who is signed in, in the app's context. Signing out sends the token for changes; a failure leaves the person here. A
 * guest (no account) reads "Not signed in" and leaves guest mode for the sign-in page through the same call; a refusal of that
 * (the browser signed in meanwhile in another tab) reads who is signed in again.
 */
export function Layout({
  api,
  me,
  readMe,
  onSignedOut,
  children,
}: {
  api: Api;
  me: Me;
  readMe?: () => void;
  onSignedOut: () => void;
  children: ReactNode;
}) {
  const { path } = useLocation();
  const polled = usePoll(() => api.activity(), ACTIVITY_MS, 'activity');
  const value = useMemo<AppContextValue>(
    () => ({ api, me, activity: polled.data, activityFailed: polled.failed, ...(readMe === undefined ? {} : { readMe }) }),
    [api, me, readMe, polled.data, polled.failed],
  );
  const running = polled.data === null ? 0 : reviewCounts(polled.data.jobs).running;
  const theme = useSyncExternalStore(subscribeTheme, shownTheme);
  // The narrow screen's menu: closed at first, and closed again by any link in it, the page's own included. Opening leaves the
  // focus on the button, and Tab goes on into the menu.
  const [open, setOpen] = useState(false);
  const bar = useRef<HTMLElement>(null);
  const menuButton = useRef<HTMLButtonElement>(null);
  function menuClicked(event: MouseEvent<HTMLDivElement>): void {
    if (event.target instanceof Element && event.target.closest('a') !== null) setOpen(false);
  }
  // While it is open, Escape closes it wherever the focus is, unless a field of the page took the key to close itself. From
  // inside the bar the focus goes back to the button; on the page it stays where it is.
  useEffect(() => {
    if (!open) return undefined;
    function escape(event: KeyboardEvent): void {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      setOpen(false);
      if (bar.current?.contains(document.activeElement) === true) menuButton.current?.focus();
    }
    document.addEventListener('keydown', escape);
    return () => document.removeEventListener('keydown', escape);
  }, [open]);

  function signOut(): void {
    api.signOut(me.csrf).then(
      () => {
        navigate('/ui/signin');
        onSignedOut();
      },
      () => {
        // Still signed in: the layout stays. A guest's refusal means the browser has a session now: read who it is.
        if (me.kind === 'guest') readMe?.();
      },
    );
  }

  return (
    <AppContext.Provider value={value}>
      <div className="flex min-h-screen flex-wrap content-start bg-bg font-sans text-text">
        {/* The sidebar stays in view while the page scrolls. Beside the page from 820 pixels wide (past the 792 where the two
            wrap, scrollbar included); below that it takes its own row above the page (so it never sits beside it as a closed bar),
            a bar with a line under it whose entries wait behind the menu button. It scrolls itself when taller than the screen,
            and sits over the page's own layers (the chart's hover card is z-10). The rows keep their own height (content-start):
            a short page does not stretch the closed bar. */}
        <aside
          className="sticky top-0 z-20 flex max-h-dvh max-w-full shrink grow basis-[232px] flex-col gap-6 overflow-y-auto border-r border-border bg-card px-3.5 py-5 max-[819px]:basis-full max-[819px]:border-b min-[820px]:h-screen min-[820px]:self-start"
          ref={bar}
        >
          <div className="flex items-center justify-between gap-2">
            <Brand />
            <Button
              ref={menuButton}
              type="button"
              size="icon"
              className="min-[820px]:hidden"
              aria-label="Menu"
              aria-expanded={open}
              aria-controls="main-menu"
              onClick={() => setOpen(!open)}
            >
              {open ? <CloseIcon /> : <MenuIcon />}
            </Button>
          </div>
          <div id="main-menu" className={open ? MENU_OPEN : MENU_CLOSED} onClick={menuClicked}>
            <nav aria-label="Main" className="flex flex-col gap-0.5">
              {ENTRIES.filter((entry) => entry.admin !== true || me.role === 'admin').map((entry) => {
                const on = entry.on(path);
                return (
                  <Link key={entry.to} to={entry.to} className={on ? ENTRY_ON : ENTRY_OFF} aria-current={on ? 'page' : undefined}>
                    {entry.icon}
                    {entry.name}
                    {entry.name === 'Activity' && running > 0 ? (
                      <Badge tone="accent" className="ml-auto">
                        {running}
                      </Badge>
                    ) : null}
                  </Link>
                );
              })}
            </nav>
            <div className="mt-auto flex flex-col gap-3">
              <Mode me={me} />
              <div className="flex items-center gap-2.5 px-1.5">
                <div aria-hidden="true" className="flex size-[30px] items-center justify-center rounded-full bg-subtle text-xs font-semibold">
                  {initials(me.name)}
                </div>
                <div className="flex min-w-0 flex-col">
                  <span className="text-[13px] font-medium">{me.name}</span>
                  {me.kind === 'guest' ? (
                    <span className="text-xs text-muted">Not signed in</span>
                  ) : me.kind === 'password' ? (
                    <>
                      <span className="text-xs text-muted">Signed in with a password</span>
                      <Link to="/ui/password" className="text-xs">
                        Change password
                      </Link>
                    </>
                  ) : (
                    <span className="text-xs text-muted">Signed in with GitHub</span>
                  )}
                </div>
                <Button
                  type="button"
                  size="icon"
                  className="ml-auto"
                  aria-label={theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'}
                  onClick={() => chooseTheme(theme === 'dark' ? 'light' : 'dark')}
                >
                  <MoonIcon />
                </Button>
                {me.kind === 'guest' ? (
                  <Button type="button" size="icon" aria-label="Sign in" onClick={signOut}>
                    <SignInIcon />
                  </Button>
                ) : (
                  <Button type="button" size="icon" aria-label="Sign out" onClick={signOut}>
                    <SignOutIcon />
                  </Button>
                )}
              </div>
            </div>
          </div>
        </aside>
        <main className="flex min-w-0 shrink grow-[999] basis-[560px] flex-col gap-6 px-8 pb-12 pt-7">{children}</main>
      </div>
    </AppContext.Provider>
  );
}
