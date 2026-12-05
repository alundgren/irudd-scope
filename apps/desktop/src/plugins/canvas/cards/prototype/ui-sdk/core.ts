// The ui-sdk behaviors prototype scripts import from scope://app/ui-sdk/core.js.
// It shares one @ui-sdk/core instance with web.js and runtime.js, so agents
// created here see the elements web.js registers.
export * from "@ui-sdk/core";
export * from "@ui-sdk/web";
export { toast } from "@ui-sdk/web/toast";
export { createAgent } from "@ui-sdk/web/agent";
