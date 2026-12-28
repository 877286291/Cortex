import {Magnifier} from "@gravity-ui/icons";

interface CatalogSearchProps {
  label: string;
  query: string;
  onChange: (query: string) => void;
}

export function CatalogSearch({label, query, onChange}: CatalogSearchProps) {
  return (
    <label className="border-border bg-surface flex w-full min-w-0 items-center gap-2 rounded-xl border px-3 py-2 focus-within:border-[var(--cortex-ink)] focus-within:ring-2 focus-within:ring-[var(--cortex-tint)] @lg:w-60">
      <Magnifier aria-hidden className="text-muted size-4 shrink-0" />
      <input
        type="search"
        aria-label={label}
        className="min-w-0 flex-1 bg-transparent text-sm outline-none"
        placeholder={label}
        value={query}
        onChange={(event) => onChange(event.target.value)}
      />
    </label>
  );
}
