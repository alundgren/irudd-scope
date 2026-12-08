import { Suspense, useEffect, useState } from "react";
import { Button } from "../components/ui/button.tsx";
import { holdStates } from "./forced-states.ts";
import type { StoryChapter } from "./story.tsx";
import "./style.css";

/**
 * Specimens of Scope's own controls, one chapter at a time. Everything shown is the real
 * markup with invented content: no specimen saves, deletes or asks main for anything.
 */
export function Storybook({ chapters }: { chapters: readonly StoryChapter[] }) {
  const [shown, setShown] = useState(chapters[0]?.id);
  useEffect(() => holdStates(), []);
  const chapter = chapters.find((entry) => entry.id === shown) ?? chapters[0];
  if (!chapter) return <p className="secondary">No stories are registered.</p>;
  return (
    <div className="storybook">
      <nav className="storybook-chapters" aria-label="Storybook chapters">
        {chapters.map((entry) => (
          <Button
            key={entry.id}
            variant="ghost"
            size="sm"
            aria-current={entry.id === chapter.id ? "page" : undefined}
            aria-pressed={entry.id === chapter.id}
            onClick={() => setShown(entry.id)}
          >
            {entry.title}
          </Button>
        ))}
      </nav>
      <section className="storybook-chapter" aria-label={chapter.title}>
        <header>
          <h3>{chapter.title}</h3>
          <p className="secondary">{chapter.summary}</p>
        </header>
        <div className="storybook-stories">
          <Suspense
            fallback={
              <p className="secondary" role="status">
                Opening chapter…
              </p>
            }
          >
            <chapter.Stories key={chapter.id} />
          </Suspense>
        </div>
      </section>
    </div>
  );
}
