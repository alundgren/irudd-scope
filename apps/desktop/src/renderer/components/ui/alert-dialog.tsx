import {
  AlertDialog as AlertDialogPrimitive,
  AlertDialogBackdrop as AlertDialogBackdropPrimitive,
  AlertDialogClose as AlertDialogClosePrimitive,
  AlertDialogContent as AlertDialogContentPrimitive,
  AlertDialogDescription as AlertDialogDescriptionPrimitive,
  AlertDialogShortcut,
  AlertDialogTitle as AlertDialogTitlePrimitive,
  AlertDialogTrigger as AlertDialogTriggerPrimitive,
  confirm,
  createAlertDialogController,
  createConfirm,
  type AlertDialogBackdropState,
  type AlertDialogProps,
} from "@ui-sdk/react/alert-dialog";
import { cn } from "cn";
import type * as React from "react";

import { buttonVariants } from "./button.tsx";

function mergeClass<S>(
  base: string,
  className: string | ((state: S) => string | undefined) | undefined,
): string | ((state: S) => string) {
  if (typeof className === "function") return (state) => cn(base, className(state));
  return cn(base, className);
}

const CORNERS = ["nw", "ne", "sw", "se"] as const;

function AlertDialog(props: AlertDialogProps) {
  return <AlertDialogPrimitive {...props} />;
}

function AlertDialogTrigger(props: React.ComponentProps<typeof AlertDialogTriggerPrimitive>) {
  return <AlertDialogTriggerPrimitive {...props} />;
}

function AlertDialogBackdrop({
  className,
  ...props
}: React.ComponentProps<typeof AlertDialogBackdropPrimitive>) {
  return (
    <AlertDialogBackdropPrimitive
      className={mergeClass<AlertDialogBackdropState>("fm-backdrop", className)}
      {...props}
    />
  );
}

type AlertDialogContentProps<Payload = unknown> = React.ComponentProps<
  typeof AlertDialogContentPrimitive<Payload>
>;

function AlertDialogContent<Payload = unknown>({
  className,
  children,
  ...props
}: AlertDialogContentProps<Payload>) {
  const bolts = CORNERS.map((corner) => (
    <span key={corner} className="fm-bolt" data-corner={corner} aria-hidden="true" />
  ));
  return (
    <>
      <AlertDialogBackdrop />
      <AlertDialogContentPrimitive<Payload>
        className={mergeClass("fm-dialog", className)}
        {...props}
      >
        {typeof children === "function" ? (
          (state) => (
            <>
              {children(state)}
              {bolts}
            </>
          )
        ) : (
          <>
            {children}
            {bolts}
          </>
        )}
      </AlertDialogContentPrimitive>
    </>
  );
}

function AlertDialogHeader({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div data-slot="alert-dialog-header" className={cn("fm-dialog-head", className)} {...props} />
  );
}

function AlertDialogFooter({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div data-slot="alert-dialog-footer" className={cn("fm-dialog-foot", className)} {...props} />
  );
}

function AlertDialogTitle({
  className,
  ...props
}: React.ComponentProps<typeof AlertDialogTitlePrimitive>) {
  return <AlertDialogTitlePrimitive className={mergeClass("fm-title", className)} {...props} />;
}

function AlertDialogDescription({
  className,
  ...props
}: React.ComponentProps<typeof AlertDialogDescriptionPrimitive>) {
  return (
    <AlertDialogDescriptionPrimitive className={mergeClass("fm-detail", className)} {...props} />
  );
}

function AlertDialogClose(props: React.ComponentProps<typeof AlertDialogClosePrimitive>) {
  return <AlertDialogClosePrimitive {...props} />;
}

function AlertDialogCancel({
  className,
  ...props
}: React.ComponentProps<typeof AlertDialogClosePrimitive>) {
  return (
    <AlertDialogClosePrimitive
      className={mergeClass(buttonVariants({ variant: "outline" }), className)}
      {...props}
    />
  );
}

function AlertDialogAction({
  className,
  variant = "primary",
  value = "confirm",
  ...props
}: React.ComponentProps<typeof AlertDialogClosePrimitive> & {
  variant?: "primary" | "stop" | "destructive" | "default";
}) {
  return (
    <AlertDialogClosePrimitive
      value={value}
      className={mergeClass(buttonVariants({ variant }), className)}
      {...props}
    />
  );
}

export {
  AlertDialog,
  AlertDialogAction,
  AlertDialogBackdrop,
  AlertDialogCancel,
  AlertDialogClose,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogShortcut,
  AlertDialogTitle,
  AlertDialogTrigger,
  confirm,
  createAlertDialogController,
  createConfirm,
  type AlertDialogContentProps,
  type AlertDialogProps,
};
