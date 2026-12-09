import { useId } from "react";

/** A lever: the side its brass knob rests on says on or off, and the word sits beside it. */
export function Switch({
  label,
  checked,
  disabled,
  describedBy,
  onCheckedChange,
}: {
  label: string;
  checked: boolean;
  disabled?: boolean;
  describedBy?: string;
  onCheckedChange: (checked: boolean) => void;
}) {
  const id = useId();
  return (
    <div className="setting-switch">
      <label id={`${id}-label`} htmlFor={id}>
        {label}
      </label>
      <div className="setting-switch-control">
        <span className="setting-switch-state" aria-hidden="true">
          {checked ? "On" : "Off"}
        </span>
        <button
          id={id}
          type="button"
          className="fm-toggle"
          role="switch"
          aria-labelledby={`${id}-label`}
          aria-describedby={describedBy}
          aria-checked={checked}
          disabled={disabled}
          onClick={() => onCheckedChange(!checked)}
        >
          <span className="fm-toggle-lever" aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}
