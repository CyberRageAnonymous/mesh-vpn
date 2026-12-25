import type { CSSProperties, ReactNode } from "react";

/* Glass switch used across Settings and Mesh. */
export function Switch({
  checked,
  onChange,
  label,
  disabled,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  label: string;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      className={`switch${checked ? " is-on" : ""}`}
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
    >
      <span className="switch-knob" aria-hidden="true" />
    </button>
  );
}

export interface SegmentOption<T extends string> {
  value: T;
  label: ReactNode;
  hint?: string;
}

/* Segmented glass control with a sliding pill. */
export function Segmented<T extends string>({
  options,
  value,
  onChange,
  ariaLabel,
}: {
  options: SegmentOption<T>[];
  value: T;
  onChange: (next: T) => void;
  ariaLabel: string;
}) {
  const index = Math.max(0, options.findIndex((o) => o.value === value));
  const style = {
    "--seg-n": options.length,
    "--seg-i": index,
  } as CSSProperties;
  return (
    <div className="segmented" role="tablist" aria-label={ariaLabel} style={style}>
      <span className="seg-pill" aria-hidden="true" />
      {options.map((opt) => (
        <button
          key={opt.value}
          type="button"
          role="tab"
          aria-selected={opt.value === value}
          className={`seg-btn${opt.value === value ? " is-active" : ""}`}
          onClick={() => onChange(opt.value)}
        >
          <span className="seg-btn-row">{opt.label}</span>
          {opt.hint ? <span className="seg-hint tnum">{opt.hint}</span> : null}
        </button>
      ))}
    </div>
  );
}
