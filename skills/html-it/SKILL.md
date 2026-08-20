---
name: html-it
description: Create polished, self-contained HTML documents instead of long Markdown responses.
disable-model-invocation: true
---

# Communicate in HTML

Create an actual `.html` file for the user to open, not a large HTML code block in chat. Treat HTML as a communication format rather than a product website.
Keep a short answer in chat when a file would add friction.

## Build the document

1. Identify the audience, purpose, source material, and decisions the document must support.
2. Choose a structure that fits the content. Do not force every artifact into a dashboard or card grid.
3. Create one responsive, accessible, self-contained HTML file. Keep essential CSS and JavaScript inline. Avoid external dependencies unless the task requires them.
4. Preserve the substance of the work. Visual treatment must clarify information, not replace missing analysis.
5. Add useful document navigation for long artifacts. Use semantic headings, landmarks, tables, lists, and disclosure controls.
6. Use diagrams, timelines, side-by-side panels, filters, or small interactive controls only when they make a relationship or choice easier to understand.
7. Label assumptions, risks, open questions, options, owners, and next actions clearly when relevant.
8. Make the file readable at desktop and mobile widths. Support keyboard use and visible focus states. Honor reduced-motion preferences.
9. Include print styles when the artifact may be saved or shared as a PDF.

## Avoid the default AI look

Derive the visual direction from the topic, audience, existing project, or supplied references. Prefer strong typography, spacing, and hierarchy over decoration. Avoid decorative gradients, glass effects, excessive rounded cards, emoji headings, generic metric tiles, and color without meaning.

## Keep interaction durable

For editable or exploratory artifacts, keep the source data in the file and provide a clear copy or export action when the user needs to return selections to an agent. Make the static reading experience useful even if JavaScript is unavailable.

Return a short message with a link to the HTML file and one sentence explaining what it contains. Do not repeat the full document in Markdown.
