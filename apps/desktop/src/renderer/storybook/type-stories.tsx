import { FileViews } from "../file-views.tsx";
import { Story } from "./story.tsx";

const SPECIMEN = `# Pairing link expiry

The hub now rejects a pairing link **ten minutes** after it was issued. This page shows
*every* block the reading paper sets.

## What changed

- Links carry an \`expiresAt\` stamp signed with the hub key.
- The desktop shows the remaining time beside the code.
- An expired link answers \`410 Gone\`.

> A link that expires while the dialog is open keeps its code visible, struck through.

### Check it

1. Pair a remote.
2. Wait for the link to expire.
3. Confirm the refusal.

\`\`\`ts
const link = await hub.pair({ ttlSeconds: 600 });
expect(link.expiresAt).toBeGreaterThan(Date.now());
\`\`\`
`;
const content = {
  bytes: new TextEncoder().encode(SPECIMEN),
  kind: "markdown",
  mediaType: "text/markdown",
  title: "Pairing link expiry",
  fileName: "pairing-link-expiry.md",
  version: "storybook",
};

export function TypeStories() {
  return (
    <>
      <Story title="Big Shoulders Display" note="Titles and dialog heads" wide>
        <div className="story-stack">
          <span className="fm-title">Search and controls</span>
          <span className="story-display-small">Trashcan · Settings · Storybook</span>
        </div>
      </Story>
      <Story title="IBM Plex Sans on iron" note="Controls, rows and reading text">
        <div className="story-stack">
          <span className="story-type-reading">Reading text, 17 px. The quick brown fox.</span>
          <strong>Row title, 15 px semibold</strong>
          <span>Interface text, 15 px. 0123456789</span>
          <span className="secondary">Second line, 13 px. Sync a personal memory repository</span>
        </div>
      </Story>
      <Story title="IBM Plex Sans on putty" surface="putty">
        <div className="story-stack">
          <span className="story-type-reading">Reading text, 17 px. The quick brown fox.</span>
          <strong>Row title, 15 px semibold</strong>
          <span>Interface text, 15 px. 0123456789</span>
          <span className="secondary">Second line, 13 px. Sync a personal memory repository</span>
        </div>
      </Story>
      <Story title="JetBrains Mono" note="Paths, commands and numbers">
        <div className="story-stack">
          <span className="fm-mono">C:\Users\dev\scope\apps\desktop\src\main.ts</span>
          <span className="fm-mono">/bin/bash -lc 'cargo test -p map' 0O 1lI</span>
        </div>
      </Story>
      <Story title="Reading paper" note="The real Markdown viewer" surface="bench" wide flush>
        <div className="story-paper">
          <FileViews content={content} fallback={null} />
        </div>
      </Story>
    </>
  );
}
