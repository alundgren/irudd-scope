import * as React from "react";
import { cn } from "cn";

type NativeSelectProps = Omit<React.ComponentProps<"select">, "size"> & {
  size?: "sm" | "default";
};

/** The value sits in a well; the steel cap on its right is the part to press. */
function NativeSelect({ className, size = "default", ...props }: NativeSelectProps) {
  return (
    <div className={cn("fm-select", className)} data-slot="native-select-wrapper" data-size={size}>
      <select data-slot="native-select" data-size={size} {...props} />
      <span className="fm-select-cap" aria-hidden="true" data-slot="native-select-icon" />
    </div>
  );
}

function NativeSelectOption({ className, ...props }: React.ComponentProps<"option">) {
  return <option data-slot="native-select-option" className={className} {...props} />;
}

function NativeSelectOptGroup({ className, ...props }: React.ComponentProps<"optgroup">) {
  return <optgroup data-slot="native-select-optgroup" className={className} {...props} />;
}

export { NativeSelect, NativeSelectOptGroup, NativeSelectOption };
