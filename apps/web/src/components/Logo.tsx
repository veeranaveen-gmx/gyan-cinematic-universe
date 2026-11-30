import { useId } from 'react';

/**
 * The GCU mark: a dark lens cut by a warm S-shaped light path (story → shot → screen).
 * Pure SVG, so it stays sharp at any size and needs no image request.
 */
export function LogoMark({ size = 28, title }: { size?: number; title?: string }) {
  const id = useId().replace(/:/g, '');
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 64 64"
      role={title ? 'img' : undefined}
      aria-hidden={title ? undefined : true}
      focusable="false"
      className="logo-mark"
    >
      {title && <title>{title}</title>}
      <defs>
        <linearGradient id={`${id}-ring`} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#f3cf7a" />
          <stop offset="0.55" stopColor="#e9a04b" />
          <stop offset="1" stopColor="#c4552a" />
        </linearGradient>
        <linearGradient id={`${id}-path`} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#fff6e3" />
          <stop offset="0.5" stopColor="#f3cf7a" />
          <stop offset="1" stopColor="#e9a04b" />
        </linearGradient>
        <radialGradient id={`${id}-lens`} cx="0.35" cy="0.3" r="0.8">
          <stop offset="0" stopColor="#3a332c" />
          <stop offset="1" stopColor="#15120f" />
        </radialGradient>
        <clipPath id={`${id}-clip`}>
          <circle cx="32" cy="32" r="25" />
        </clipPath>
      </defs>
      <circle cx="32" cy="32" r="29" fill="none" stroke={`url(#${id}-ring)`} strokeWidth="4" />
      <circle cx="32" cy="32" r="25" fill={`url(#${id}-lens)`} />
      <g clipPath={`url(#${id}-clip)`}>
        <path
          d="M8 20 C 22 12, 40 18, 32 31 C 24 44, 42 52, 58 44"
          fill="none"
          stroke={`url(#${id}-path)`}
          strokeWidth="11"
          strokeLinecap="round"
        />
      </g>
      <circle cx="23" cy="18" r="3" fill="#ffffff" opacity="0.35" />
    </svg>
  );
}

/**
 * Glass brand badge: the mark and "GCU"; on hover or keyboard focus it opens to the full name.
 * `sub` adds a quiet second line (the sidebar's "Story & shot planner").
 */
export function BrandBadge({ sub }: { sub?: string }) {
  return (
    <div className="gcu-brand">
      <span className="gcu-badge" tabIndex={0} aria-label="GMX Cinematic Universe">
        <LogoMark size={30} />
        <span className="gcu-words" aria-hidden="true">
          <span className="gcu-short">GCU</span>
          <span className="gcu-full">GMX Cinematic Universe</span>
        </span>
      </span>
      {sub && <span className="gcu-sub">{sub}</span>}
    </div>
  );
}
