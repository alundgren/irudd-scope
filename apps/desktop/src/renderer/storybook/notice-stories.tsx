import { Button } from "../components/ui/button.tsx";
import { Working } from "../components/ui/working.tsx";
import { Hold, Story, StoryRow } from "./story.tsx";

export function NoticeStories() {
  return (
    <>
      <Story title="Information" note="A glyph and no left bar" flush wide>
        <div className="fm-notice" role="status">
          <span>Scope 0.42 is ready. Restart to finish the update.</span>
          <Button size="sm">Restart</Button>
        </div>
      </Story>
      <Story title="Warning" note="Amber hazard stripe and triangle" flush wide>
        <div className="fm-notice fm-notice--warning" role="status">
          <span>The hub is unreachable. Publications wait on this desktop until it returns.</span>
          <Button size="sm">Retry</Button>
        </div>
      </Story>
      <Story title="Failure" note="Red hazard stripe and octagon" flush wide>
        <div className="fm-notice fm-notice--failure" role="status">
          <span>Could not save the drawing. Your changes are still here.</span>
          <Button size="sm">Retry</Button>
        </div>
      </Story>
      <Story title="Success" flush wide>
        <div className="fm-notice fm-notice--success" role="status">
          <span>Paired with build-box.</span>
        </div>
      </Story>
      <Story title="Known progress" note="A lead screw in its slot">
        <StoryRow>
          <progress value={12} max={100} aria-label="Starting" />
          <progress value={62} max={100} aria-label="Under way" />
          <progress value={100} max={100} aria-label="Finished" />
        </StoryRow>
      </Story>
      <Story title="Progress on putty" surface="putty">
        <StoryRow>
          <progress value={62} max={100} aria-label="Under way" />
          <span>Building the hub… 62%</span>
        </StoryRow>
      </Story>
      <Story title="Working" note="Meshed gears for work of unknown length">
        <StoryRow>
          <Working label="Running" />
          <span>Running cargo test</span>
        </StoryRow>
      </Story>
      <Story title="Working on putty" surface="putty">
        <StoryRow>
          <Working label="Restoring" />
          <span>Restoring…</span>
        </StoryRow>
      </Story>
      <Story title="Unread" note="The one dot in the system">
        <StoryRow>
          <span className="unread-dot" role="img" aria-label="Updated artifact" />
          <span>Updated artifact</span>
        </StoryRow>
      </Story>
      <Story title="Focus ring" note="Keyboard focus on a control">
        <Hold focus="button">
          <Button>Focused</Button>
        </Hold>
      </Story>
    </>
  );
}
