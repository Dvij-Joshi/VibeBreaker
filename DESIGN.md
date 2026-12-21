# VibeBreaker desktop

Direction A with the website's Signal palette. Design for testers comparing saved projects, tested addresses and audit results over long sessions. Keep the active project and engine state visible.

## Colour

Source of truth is new-landing-page/src/styles.css, verified against the deployed /assets/styles-BzT7CBnd.css. Preserve OKLCH values without hex rounding.

| Role | Website token | OKLCH |
| --- | --- | --- |
| Rail, frame, primary fill | Signal | 88.68% .1333 86.3 |
| Active navigation, type, focus | Ink | 27.632% .01984 260.7 |
| Secondary text | Tide | 36.09% .0168 259.6 |
| Control borders | Storm | 52% .01 260 |
| Column headings | Paper | 94.912% 0 0 |
| Secondary surface | Sea 2 | 97.5% 0 0 |
| Rules | Paper line | 81% .004 260 |

Lighten Signal toward white for the page header, selection and hover. White is the light endpoint of Paper. Use Ink on Signal. Reserve the existing desktop danger red, dark amber and green for outcomes. Use a diamond for warnings, a square for urgent results and a circle for successful results. Preserve explicit result text.

## Workspace

Use Segoe UI and Consolas. Set metadata at 13 px, body and URLs at 14 px, project names at 15 px, sections at 17 px and page titles at 22 px. Use a 4, 8, 14, 24, 30 px spacing scale. Keep a 6 px control radius, 12 px workspace radius and 1 px rules. No shadows or blur.

Align the project and recent audit columns. Identify saved and tested addresses explicitly. Give evidence the largest share of space. Keep primary actions in the header. Use immediate feedback for daily actions and a clear keyboard outline. Avoid animated press effects.

All workspaces share the same frame, headers, controls, tables, dialogs and alerts in src/renderer/workspace.css. Use dividers between related items and reserve outlines for controls and distinct panes. Keep logs selectable and numerical values aligned.
