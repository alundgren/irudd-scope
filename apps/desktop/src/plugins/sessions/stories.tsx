import { useState } from "react";
import { Story } from "../../renderer/storybook/story.tsx";
import { Choice, PageTabs } from "./parts.tsx";
import "./style.css";

const PAGES = [
  ["threads", "Threads"],
  ["calls", "Tool calls"],
] as const;
const SECTIONS = [
  ["calls", "Tool calls (5)"],
  ["threads", "Threads (3)"],
  ["messages", "Messages (12)"],
] as const;
const WHERE = [
  ["titles", "Titles"],
  ["instructions", "What they were told"],
  ["outcome", "What they reported"],
] as const;
const GROUPINGS = [
  ["none", "Nothing"],
  ["program", "Program"],
  ["cause", "Failure cause"],
] as const;

export function SessionsStories() {
  const [page, setPage] = useState<(typeof PAGES)[number][0]>("threads");
  const [section, setSection] = useState<(typeof SECTIONS)[number][0]>("calls");
  const [where, setWhere] = useState<(typeof WHERE)[number][0]>("titles");
  const [grouping, setGrouping] = useState<(typeof GROUPINGS)[number][0]>("none");
  return (
    <>
      <Story
        title="Page tabs"
        note="Switch what the page shows: lettering on a rule, the bone bar under the open page"
        surface="bench"
        wide
      >
        <div className="sessions-view sessions-specimen">
          <div className="sessions-nav">
            <PageTabs label="Show" pages={PAGES} page={page} onPage={setPage} />
          </div>
          <PageTabs
            label="Show"
            className="sessions-sections"
            pages={SECTIONS}
            page={section}
            onPage={setSection}
          />
        </div>
      </Story>
      <Story
        title="Choice"
        note="Picks one option for the list beside it: keys in a well cut like the search field"
        surface="bench"
        wide
      >
        <div className="sessions-view sessions-specimen">
          <div className="sessions-filters">
            <input
              type="search"
              className="sessions-search"
              placeholder="Search threads"
              aria-label="Search threads"
            />
            <span className="sessions-label">in</span>
            <Choice label="Search in" options={WHERE} value={where} onChange={setWhere} />
          </div>
          <div className="sessions-filters">
            <span className="sessions-label">Group by</span>
            <Choice label="Group by" options={GROUPINGS} value={grouping} onChange={setGrouping} />
          </div>
        </div>
      </Story>
    </>
  );
}
