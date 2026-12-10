import {
  Switch as SwitchPrimitive,
  SwitchThumb,
  createSwitchController,
} from "@ui-sdk/react/switch";
import { useId, useState } from "react";

export function Switch({
  label,
  checked,
  defaultChecked,
  disabled,
  describedBy,
  onCheckedChange,
}: {
  label: string;
  checked?: boolean;
  defaultChecked?: boolean;
  disabled?: boolean;
  describedBy?: string;
  onCheckedChange?: (checked: boolean) => void;
}) {
  const id = useId();
  const [uncontrolled, setUncontrolled] = useState(defaultChecked ?? false);
  const current = checked ?? uncontrolled;
  return (
    <div className="setting-switch">
      <label id={`${id}-label`} htmlFor={id}>
        {label}
      </label>
      <div className="setting-switch-control">
        <span className="setting-switch-state" aria-hidden="true">
          {current ? "On" : "Off"}
        </span>
        <SwitchPrimitive
          id={id}
          className="fm-toggle"
          aria-labelledby={`${id}-label`}
          aria-describedby={describedBy}
          checked={checked}
          defaultChecked={defaultChecked}
          disabled={disabled}
          onCheckedChange={(next) => {
            if (checked === undefined) setUncontrolled(next);
            onCheckedChange?.(next);
          }}
        >
          <SwitchThumb className="fm-toggle-lever" aria-hidden="true" />
        </SwitchPrimitive>
      </div>
    </div>
  );
}

export { SwitchPrimitive, SwitchThumb, createSwitchController };
