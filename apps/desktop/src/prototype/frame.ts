/** Where sandboxed frames load the ui-sdk bundle; see renderer-content.ts. */
export const PROTOTYPE_ASSETS = "scope://ui-sdk/";
/** An opaque origin that may run scripts and submit forms, and nothing else. */
export const PROTOTYPE_SANDBOX = "allow-scripts allow-forms";
// The scope scheme cannot tell which frame asked for a file, so this policy is what keeps a
// prototype or app to the ui-sdk bundle and out of the application's own files at scope://app.
export const PROTOTYPE_FRAME_POLICY = [
  "default-src 'none'",
  "script-src scope://ui-sdk 'unsafe-inline'",
  "style-src scope://ui-sdk 'unsafe-inline'",
  "connect-src scope://ui-sdk",
  "font-src scope://ui-sdk data:",
  "img-src data: blob:",
  "media-src data: blob:",
].join("; ");
/** The frame size of each fixed viewport. Fit fills the editor instead. */
export const PROTOTYPE_VIEWPORT_SIZES = {
  desktop: [1280, 800],
  mobile: [390, 844],
} as const satisfies Record<string, readonly [number, number]>;
