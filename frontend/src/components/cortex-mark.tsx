/** The same three strokes on the app icon and the account screens. */
export function CortexMark({className}: {className?: string}) {
  return (
    <svg aria-hidden="true" viewBox="0 0 32 32" className={className} fill="none"
      stroke="currentColor" strokeWidth="5" strokeLinecap="round">
      <path d="M4 19 10 7M11 26 21 6M22 25 28 13" />
    </svg>
  );
}
