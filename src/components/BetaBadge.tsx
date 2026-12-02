/** Small "Beta" pill for features still being tried out (e.g. Pick'ems). */
export default function BetaBadge({ className = "" }: { className?: string }) {
  return (
    <span
      className={`inline-flex items-center rounded-full border border-accent/40 bg-accent/10 px-1.5 py-px align-middle text-[10px] font-semibold uppercase leading-4 tracking-wide text-accent ${className}`}
    >
      Beta
    </span>
  );
}
