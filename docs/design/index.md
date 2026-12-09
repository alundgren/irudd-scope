# Scope design guidance

> - **Job:** List the design files, what each is for, the decision rule and the checks.
> - **Read when:** You add or change guidance, or wonder where something belongs.
> - **Does not hold:** Design rules, product decisions or review steps. Those live in the files below.

## The files

| File                         | Job                                                                                               | Read when                            | Must not become                                                               |
| :--------------------------- | :------------------------------------------------------------------------------------------------ | :----------------------------------- | :---------------------------------------------------------------------------- |
| [journeys.md](./journeys.md) | Personas, the primary persona for each area and what each area leaves out                         | Before building: scoping and cutting | A bug list to test after the fact                                             |
| [system.md](./system.md)     | Identity, emphasis ladder, principles, tokens and components, standing decisions, rules and words | While building and reviewing         | Placement specs, token values, or prose restating what a check already checks |
| [areas/](./areas/)           | One area's product decisions, what it leaves out, and why                                         | When changing that area              | A description rewritten to match the code just written                        |
| [review.md](./review.md)     | The judgment a tool can't make, once per change                                                   | After building                       | A checklist or a linter in prose                                              |

The look itself is in the desktop renderer:
[tokens.css](../../apps/desktop/src/renderer/tokens.css) holds every value,
[style.css](../../apps/desktop/src/renderer/style.css) maps them to the roles controls read,
and [components/ui](../../apps/desktop/src/renderer/components/ui) holds the shared controls.

## The decision rule

A decision is anything in `journeys.md`, `areas/*.md`, `review.md` or `system.md` other than
its Enforced rules table. The value of a token the identity names and a check's threshold are
decisions too. A
change may not add or edit a decision in the same change as the code it covers unless the
owner explicitly approves it in that change. When the code needs a decision changed, leave the
decision and flag the conflict: which decision, what the code needs and why. Typos, broken
links and wrong paths are not decisions.

## Checks

| Command               | What it checks                                                                                                                                                     |
| :-------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `vp run check`        | Formatting, lint, design naming and contrast (`design:check`), plugin import boundaries and the affected standard tests                                            |
| `vp run design:check` | Every link, `--fm-*` token, `.fm-*` class and UI component named in `docs/design/` exists, no dates or placeholders appear, and declared token contrast pairs pass |
| `vp run ui:inspect`   | Rendered Electron checks (clipping, overlap, covered controls, double primary, drag regions, console errors) and screenshots at 1920×1080 and 1440×900             |

When a check passes but a screenshot shows the failure it should catch, fix the check too.

## Changing the guidance

- **New or changed decision:** add it to the right file with a one-line reason, in its own
  change or with the owner's approval. Do not add dates, history or archaeological notes; git
  tracks when decisions changed.
- **A judgment rule became measurable:** add the check, make it pass, delete the prose and name
  the check in system.md.
- **New token or shared control:** add it to `tokens.css`, `style.css` or `components/ui`,
  check it against the signal table, and name it in system.md.
- **New file:** only for a job no existing file has. Give it the Job, Read when and Does not
  hold block and add it to the table above.
- **Keep files short.** A file that takes more than a few minutes to read holds something that
  belongs elsewhere or nowhere.
