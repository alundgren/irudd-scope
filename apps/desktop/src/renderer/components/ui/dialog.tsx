import {
  Dialog as DialogPrimitive,
  DialogBackdrop as DialogBackdropPrimitive,
  DialogClose as DialogClosePrimitive,
  DialogContent as DialogContentPrimitive,
  DialogDescription as DialogDescriptionPrimitive,
  DialogShortcut,
  DialogTitle as DialogTitlePrimitive,
  DialogTrigger as DialogTriggerPrimitive,
  createDialogController,
  type DialogBackdropState,
  type DialogContentState,
  type DialogFinalFocus,
  type DialogInitialFocus,
  type DialogProps,
} from "@ui-sdk/react/dialog";
import { cn } from "cn";
import { XIcon } from "lucide-react";
import * as React from "react";

import { buttonVariants } from "./button.tsx";

type FocusTargetInput<T> = T | boolean | React.RefObject<HTMLElement | null>;

function isRefObject(value: unknown): value is React.RefObject<HTMLElement | null> {
  return typeof value === "object" && value !== null && "current" in value;
}

function normalizeInitialFocus(
  target: FocusTargetInput<DialogInitialFocus> | undefined,
): DialogInitialFocus | undefined {
  if (target === undefined || target === true) return undefined;
  if (target === false) return "none";
  if (isRefObject(target)) return () => target.current;
  return target;
}

function normalizeFinalFocus(
  target: FocusTargetInput<DialogFinalFocus> | undefined,
): DialogFinalFocus | undefined {
  if (target === undefined || target === true) return undefined;
  if (target === false) return "none";
  if (isRefObject(target)) return () => target.current;
  return target;
}

function mergeClass<S>(
  base: string,
  className: string | ((state: S) => string | undefined) | undefined,
): string | ((state: S) => string) {
  if (typeof className === "function") return (state) => cn(base, className(state));
  return cn(base, className);
}

const CORNERS = ["nw", "ne", "sw", "se"] as const;

function Dialog(props: DialogProps) {
  return <DialogPrimitive {...props} />;
}

function DialogTrigger(props: React.ComponentProps<typeof DialogTriggerPrimitive>) {
  return <DialogTriggerPrimitive {...props} />;
}

function DialogPortal({ children }: { children?: React.ReactNode }) {
  return <>{children}</>;
}

function DialogClose(props: React.ComponentProps<typeof DialogClosePrimitive>) {
  return <DialogClosePrimitive {...props} />;
}

function DialogOverlay({
  className,
  ...props
}: React.ComponentProps<typeof DialogBackdropPrimitive>) {
  return (
    <DialogBackdropPrimitive
      className={mergeClass<DialogBackdropState>("fm-backdrop", className)}
      {...props}
    />
  );
}

type DialogContentProps<Payload = unknown> = Omit<
  React.ComponentProps<typeof DialogContentPrimitive<Payload>>,
  "children" | "initialFocus" | "finalFocus"
> & {
  children?: React.ReactNode;
  showCloseButton?: boolean;
  initialFocus?: FocusTargetInput<DialogInitialFocus>;
  finalFocus?: FocusTargetInput<DialogFinalFocus>;
};

function DialogContent<Payload = unknown>({
  className,
  children,
  showCloseButton = true,
  initialFocus,
  finalFocus,
  ...props
}: DialogContentProps<Payload>) {
  return (
    <>
      <DialogOverlay />
      <DialogContentPrimitive<Payload>
        className={mergeClass<DialogContentState<Payload>>("fm-dialog", className)}
        initialFocus={normalizeInitialFocus(initialFocus)}
        finalFocus={normalizeFinalFocus(finalFocus)}
        {...props}
      >
        {children}
        {showCloseButton && (
          <DialogClosePrimitive
            className={cn(buttonVariants({ variant: "ghost", size: "icon-sm" }), "fm-dialog-close")}
            aria-label="Close"
          >
            <XIcon aria-hidden="true" />
          </DialogClosePrimitive>
        )}
        {CORNERS.map((corner) => (
          <span key={corner} className="fm-bolt" data-corner={corner} aria-hidden="true" />
        ))}
      </DialogContentPrimitive>
    </>
  );
}

function DialogHeader({ className, ...props }: React.ComponentProps<"div">) {
  return <div data-slot="dialog-header" className={cn("fm-dialog-head", className)} {...props} />;
}

function DialogFooter({
  className,
  showCloseButton = false,
  children,
  ...props
}: React.ComponentProps<"div"> & {
  showCloseButton?: boolean;
}) {
  return (
    <div data-slot="dialog-footer" className={cn("fm-dialog-foot", className)} {...props}>
      {children}
      {showCloseButton && (
        <DialogClosePrimitive className={buttonVariants({ variant: "outline" })}>
          Close
        </DialogClosePrimitive>
      )}
    </div>
  );
}

function DialogTitle({ className, ...props }: React.ComponentProps<typeof DialogTitlePrimitive>) {
  return <DialogTitlePrimitive className={mergeClass("fm-title", className)} {...props} />;
}

function DialogDescription({
  className,
  ...props
}: React.ComponentProps<typeof DialogDescriptionPrimitive>) {
  return <DialogDescriptionPrimitive className={mergeClass("fm-detail", className)} {...props} />;
}

export {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogOverlay,
  DialogPortal,
  DialogShortcut,
  DialogTitle,
  DialogTrigger,
  createDialogController,
  type DialogContentProps,
  type DialogProps,
};
