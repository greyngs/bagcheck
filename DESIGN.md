---
name: bagcheck
description: A Claude Code plugin's fit with your setup, printed as a medicine package leaflet.
colors:
  warning-red: "#c0001a"
  red-wash: "#fbeef0"
  pharmacy-ink: "#121418"
  graphite: "#3d424a"
  already-yours-grey: "#686d76"
  hairline: "#d3d7dc"
  bar-track: "#eef0f2"
  counter-grey: "#e7e9ec"
  leaflet-white: "#ffffff"
typography:
  display:
    fontFamily: "Helvetica Neue, Helvetica, Arial, system-ui, sans-serif"
    fontSize: "44px"
    fontWeight: 700
    lineHeight: 1.05
    letterSpacing: "-0.02em"
  headline:
    fontFamily: "Helvetica Neue, Helvetica, Arial, system-ui, sans-serif"
    fontSize: "22px"
    fontWeight: 700
    lineHeight: 1.2
  lead:
    fontFamily: "Helvetica Neue, Helvetica, Arial, system-ui, sans-serif"
    fontSize: "21px"
    fontWeight: 400
    lineHeight: 1.4
  title:
    fontFamily: "Helvetica Neue, Helvetica, Arial, system-ui, sans-serif"
    fontSize: "15px"
    fontWeight: 700
    lineHeight: 1.5
  body:
    fontFamily: "Helvetica Neue, Helvetica, Arial, system-ui, sans-serif"
    fontSize: "15px"
    fontWeight: 400
    lineHeight: 1.5
  small:
    fontFamily: "Helvetica Neue, Helvetica, Arial, system-ui, sans-serif"
    fontSize: "13px"
    fontWeight: 400
    lineHeight: 1.5
  label:
    fontFamily: "Helvetica Neue, Helvetica, Arial, system-ui, sans-serif"
    fontSize: "11.5px"
    fontWeight: 700
    letterSpacing: "0.06em"
  mono:
    fontFamily: "ui-monospace, SF Mono, Menlo, Consolas, monospace"
    fontSize: "12.5px"
    fontWeight: 400
rounded:
  none: "0px"
spacing:
  xs: "4px"
  sm: "8px"
  md: "12px"
  lg: "20px"
  xl: "28px"
  2xl: "40px"
  3xl: "56px"
components:
  sheet:
    backgroundColor: "{colors.leaflet-white}"
    textColor: "{colors.pharmacy-ink}"
    rounded: "{rounded.none}"
    padding: "40px 56px 56px"
  readme-box:
    backgroundColor: "{colors.leaflet-white}"
    textColor: "{colors.pharmacy-ink}"
    rounded: "{rounded.none}"
    padding: "16px 20px"
  warning-box:
    backgroundColor: "{colors.leaflet-white}"
    textColor: "{colors.pharmacy-ink}"
    rounded: "{rounded.none}"
    padding: "18px 24px 6px"
  flag:
    textColor: "{colors.graphite}"
    typography: "{typography.label}"
    rounded: "{rounded.none}"
    padding: "1px 6px"
  flag-red:
    backgroundColor: "{colors.red-wash}"
    textColor: "{colors.warning-red}"
    typography: "{typography.label}"
    rounded: "{rounded.none}"
    padding: "1px 6px"
  table-header:
    textColor: "{colors.graphite}"
    typography: "{typography.label}"
    padding: "6px 10px 6px 0"
  table-cell:
    textColor: "{colors.pharmacy-ink}"
    padding: "7px 10px 7px 0"
  cost-bar:
    backgroundColor: "{colors.bar-track}"
    height: "10px"
---

# Design System: bagcheck

## Overview

**Creative North Star: "The Package Leaflet"**

The HTML view is the folded paper inside a medicine box: one white sheet on a grey counter, black ink, dense
small type, numbered sections under heavy rules, and one red kept for warnings. It borrows the leaflet's
authority because the job is the same. Before you take something that will act inside you (here, inside your
agent), you read what it contains, how much, what it does on its own, and what it may clash with.

The page is read once to decide. It leads with a verdict in plain words, then gives the detail in numbered
sections a reader can stop at. It is a printed document, not an app: there is no script, no network, no web
font and no image file, and it prints as it shows. Its density is a leaflet's: tables, rules and short lines
over cards, panels and white space for its own sake.

The owner rejected the predecessor's RPG character sheet as hard to read; nothing here plays a game or names a
piece by metaphor.

**Key Characteristics:**
- One white sheet on a grey counter, with faint fold creases at its thirds.
- Black ink, heavy 2–3px rules, square corners everywhere.
- A single red, only for what runs on its own and what is lost.
- Grey for what the user already has; black for what the candidate brings.
- System sans for everything, system mono for paths and code.
- Numbered sections, tables and small SVG marks drawn inline.

## Colors

Ink on white paper, one warning red, and greys that separate "yours" from "theirs".

### Primary
- **Warning Red** (warning-red): what runs on its own on the user's machine, descriptions that will be
  dropped from the skill listing, the warning triangle, red flags and the red words in the verdict.
- **Red Wash** (red-wash): the fill behind a red flag, never a large area.

### Neutral
- **Pharmacy Ink** (pharmacy-ink): body text, headings, rules, table header rules, bars and kept-description
  dots. The candidate's own pieces are in ink.
- **Graphite** (graphite): secondary text: sub-lines, notes, table headers, plain flags, quotes, the second half
  of the top line.
- **Already-Yours Grey** (already-yours-grey): what the user already has (their side of the turn map, muted
  notes). It reads as "present, not new".
- **Hairline** (hairline): table row rules, column dividers in the turn map, link underlines at rest.
- **Bar Track** (bar-track): the empty part of a cost bar.
- **Counter Grey** (counter-grey): the surface behind the sheet. Never used inside it.
- **Leaflet White** (leaflet-white): the sheet.

### Named Rules
**The One Red Rule.** Warning Red marks only two things: what runs without being asked (hooks, servers,
downloads, inline code) and what is lost (descriptions dropped from the listing). Nothing decorative is red.
If a red mark does not answer "does this act on its own, or is it lost?", it is ink.

**The Yours-Is-Grey Rule.** Whatever the user already has is shown in grey; what the candidate adds is in
ink. The comparison reads at a glance without a legend.

## Typography

**Display Font:** Helvetica Neue (with Helvetica, Arial, system-ui)
**Body Font:** the same stack
**Label/Mono Font:** ui-monospace (with SF Mono, Menlo, Consolas) for paths, code and folder names

**Character:** a pharmacist's Helvetica: neutral, dense and legible at small sizes, with weight rather than
size doing most of the hierarchy. The page loads no font, so the system's own faces are the brand.

### Hierarchy
- **Display** (700, 44px, 1.05, -0.02em): the plugin's name, once, at the top. 34px under 860px.
- **Headline** (700, 22px, 1.2): numbered section titles, sitting on a 2px ink rule.
- **Lead** (400, 21px, 1.4): the verdict sentence, with bold and red words inside it. 18px under 860px.
- **Title** (700, 15px): the top line, sub-headings, the read-me box title.
- **Body** (400, 15px, 1.5): running text, at most 72ch per paragraph.
- **Small** (400, 12.5–14px): tables (14px), notes (13px), turn-map stops (12.5–13px), footer (12.5px).
- **Label** (700, 11–11.5px, 0.04–0.06em, uppercase): table headers, flags, side headings in the turn map.
- **Mono** (400, 11–12.5px): paths, folder names, code; breaks anywhere rather than overflowing.

### Named Rules
**The Weight-Not-Size Rule.** Below the headline, hierarchy comes from weight, case and colour, not from new
sizes. A new size needs a reason the existing ones cannot give.

**The Tabular Numbers Rule.** Every column of numbers is right-aligned with tabular figures, so counts and
tokens line up like a dosage table.

## Layout

One sheet, at most 1120px wide, centered on the counter with 32px above and 64px below, padded 40px 56px 56px.
The top line sits on a 3px ink rule; each section starts 56px below the last, on a 2px ink rule with its number.

The intro is two columns (2fr / 1fr, 40px gap): the "Read all of this leaflet" box and the contents list.
Paired content uses two equal columns (or 5fr / 7fr for a list beside its detail), 40px apart. The turn map is
five equal columns, one per stop of a turn, divided by hairlines.

Spacing steps are 4, 8, 12, 20, 28, 40 and 56px; tables use 6–7px row padding and no outer padding.

Under 860px everything stacks into one column with 24px gaps, the sheet padding drops to 28px 20px 40px, the
fold creases and cost bars are hidden, the top line stacks, and turn-map stops are divided by hairlines below
instead of beside. In print the counter and shadow disappear and sections avoid breaking across pages.

## Elevation & Depth

Flat. The only depth is the sheet itself lying on the counter: a soft two-layer shadow under the paper and two
faint fold creases at its thirds, painted behind the text. Nothing inside the sheet is raised; boxes are drawn
with rules, not shadows.

### Shadow Vocabulary
- **Paper on counter** (`box-shadow: 0 1px 2px rgb(18 20 24/.08), 0 12px 32px rgb(18 20 24/.08)`): the sheet
  only.

### Named Rules
**The Printed-Paper Rule.** If it could not be printed on one folded sheet, it does not belong: no hover lift,
no glow, no layered cards. Depth inside the sheet comes from rule weight (1px hairline, 1.5px table header,
2px box and section, 3px top line).

## Shapes

Square corners everywhere (0px): sheet, boxes, flags, bars and table cells. Form comes from rules: 2px ink for
boxes that must be read (read-me, warnings) and section starts, 1.5px under table headers, 1px hairlines between
rows. Quotes from the user's own rules hang off a 1px grey left rule. The only round shapes are the listing dots
(filled ink: keeps its description; red ring: loses it) and the warning triangle, drawn as inline SVG.

## Components

### Read-me box
Square, ruled, unmissable, like the boxed paragraph at the top of every leaflet.
- **Shape:** 2px ink border, square corners, 16px 20px padding.
- **Content:** a bold 15px title ("Read all of this leaflet…") and a short bulleted list.

### Warning box
The leaflet's boxed warning, for what runs on its own.
- **Shape:** 2px ink border, square, 18px 24px 6px padding.
- **Heading:** red, bold, with a 16×14 red outlined triangle before it.
- **Content:** one summary line, then the tables after the box.

### Flags
Small printed tags beside a row.
- **Plain:** 11.5px bold uppercase, 0.04em tracking, 1px graphite border, graphite text, 1px 6px padding.
- **Red:** the same with a Warning Red border and text on Red Wash: only for "downloads" and "inline code", a
  hook that fetches or runs code it was not shipped with. "every tool call", "chained commands", "asks a model"
  and "async" stay plain.

### Section heading
A number and a title on a 2px ink rule, 22px bold, 12px between number and title.

### Tables
Dosage tables: uppercase graphite labels over a 1.5px ink rule, 14px rows separated by hairlines, numbers
right-aligned with tabular figures, no zebra striping, no cell backgrounds.

### Cost bar
A 10px-high inline SVG in a table cell: ink fill on a Bar Track background, square ends. Hidden on narrow
screens; the number beside it carries the meaning.

### Listing dots
A grid of 50 inline-SVG dots per row: ink dots keep their description, red rings lose it. A note says the dots
count entries, not which ones.

### Turn map
Five stops of a turn (you open a session, you type, Claude works, it answers, you compact or leave) as columns. Each
stop lists the user's pieces under a grey "yours" heading and the candidate's under an ink heading, the
candidate's with a 1px ink left rule; folder names sit under each name in 11px grey mono.

### Links
Ink text with a 1px hairline underline that turns ink on hover; focus is a 2px ink outline offset 2px.

## Do's and Don'ts

### Do:
- **Do** keep every style in the one `<style>` block that the Content-Security-Policy pins by hash; draw marks
  as inline SVG.
- **Do** lead with the verdict sentence, then numbered sections in reading order.
- **Do** use Warning Red only under the One Red Rule, and grey for whatever the user already has.
- **Do** show paths and folder names in mono, breaking anywhere.
- **Do** keep square corners and draw boxes with 2px ink rules.

### Don't:
- **Don't** add JavaScript, web fonts, external images, `style=` attributes or any network request: the page
  must open offline and under `default-src 'none'`.
- **Don't** use RPG or game framing, mascots or metaphor names for pieces.
- **Don't** add hero metrics (big number, small label) or eyebrow labels above headings; both were removed in
  review because the page is a leaflet, not a dashboard.
- **Don't** round corners, add shadows inside the sheet, or fill sections with background colour.
- **Don't** make the warning box hold the tables; it holds one summary line.
