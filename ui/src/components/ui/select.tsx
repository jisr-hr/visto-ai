import type { ComponentProps } from 'react';
import { cn } from '../../lib/utils.ts';
import { ChevronDownIcon } from '../icons.tsx';
import { fieldClasses } from './input.tsx';

// A native select, as the mockup draws the repository filter: shadcn's Select adds a style element, which the policy refuses.
// The browser's own arrow sits flush against the right edge, so it is hidden and our chevron drawn 12px in, with room
// left for it in the padding.
export function Select({ className, ...props }: ComponentProps<'select'>) {
  return (
    <span data-slot="select-wrap" className="relative inline-flex">
      <select data-slot="select" className={cn(fieldClasses, 'w-full appearance-none pr-9', className)} {...props} />
      <span className="pointer-events-none absolute inset-y-0 right-3 flex items-center text-muted">
        <ChevronDownIcon />
      </span>
    </span>
  );
}
