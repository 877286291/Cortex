---
name: "Cortex Modern Tech"
description: "A refined, technical, and restrained design system for the Cortex multi-agent AI workbench."
---

## Overview

Cortex is an advanced AI multi-agent workbench designed for software engineers, DevOps leads, and technical professionals who require simultaneous dialogue, shell execution, and workspace filesystem inspection. The interface balances high-density information architecture with clean, calming visual restraint. We prioritize sharp typographic rhythm, subtle tonal layering over harsh borders, crisp linear iconography, and purpose-driven semantic status accents.

```markdown
Design Movement: Modern Technical Craft — Minimalist, subtle tactile surfaces, linear geometric clarity.
```

## Colors

The color palette centers on a deep, intellectual obsidian-slate base with a sophisticated electric-indigo primary (`#4F46E5`), balanced by a soft neutral foundation of porcelain whites and slate-tinted surfaces. Terminal and code environments employ crisp syntax hues for stdout, warnings, and active subagent states.

```yaml
colors:
  accent: "#06B6D4"
  success: "#10B981"
  warning: "#F59E0B"
  error: "#EF4444"
  info: "#3B82F6"
  light:
    primary: "#4338CA"
    on-primary: "#FFFFFF"
    primary-container: "#EEF2FF"
    on-primary-container: "#312E81"
    surface: "#FAFAFC"
    surface-container-low: "#F4F5F8"
    surface-container: "#ECEEF2"
    surface-container-high: "#E2E5EB"
    on-surface: "#0F172A"
    on-surface-variant: "#64748B"
    outline: "#CBD5E1"
    outline-variant: "#E2E8F0"
  dark:
    primary: "#818CF8"
    on-primary: "#1E1B4B"
    primary-container: "#312E81"
    on-primary-container: "#EEF2FF"
    surface: "#0B0F17"
    surface-container-low: "#111622"
    surface-container: "#182030"
    surface-container-high: "#222D42"
    on-surface: "#F8FAFC"
    on-surface-variant: "#94A3B8"
    outline: "#334155"
    outline-variant: "#1E293B"
```

## Typography

The typographic hierarchy combines **Wix Madefor Display** for razor-sharp geometric UI titles, **Instrument Sans** for highly legible, neutral body copy and navigation items, and **Source Code Pro** for reliable monospaced terminal streams, logs, and code blocks.

```yaml
typography:
  display-lg:
    fontFamily: "Wix Madefor Display"
    fontSize: 36px
    fontWeight: 700
    lineHeight: 44px
    letterSpacing: -0.5px
  display-lg-mobile:
    fontFamily: "Wix Madefor Display"
    fontSize: 28px
    fontWeight: 700
    lineHeight: 36px
    letterSpacing: -0.3px
  headline-lg:
    fontFamily: "Wix Madefor Display"
    fontSize: 24px
    fontWeight: 600
    lineHeight: 32px
    letterSpacing: -0.2px
  headline-md:
    fontFamily: "Wix Madefor Display"
    fontSize: 20px
    fontWeight: 600
    lineHeight: 28px
    letterSpacing: -0.15px
  headline-sm:
    fontFamily: "Wix Madefor Display"
    fontSize: 16px
    fontWeight: 600
    lineHeight: 24px
    letterSpacing: 0px
  body-lg:
    fontFamily: "Instrument Sans"
    fontSize: 16px
    fontWeight: 400
    lineHeight: 24px
    letterSpacing: 0px
  body-md:
    fontFamily: "Instrument Sans"
    fontSize: 14px
    fontWeight: 400
    lineHeight: 20px
    letterSpacing: 0px
  body-sm:
    fontFamily: "Instrument Sans"
    fontSize: 12px
    fontWeight: 400
    lineHeight: 16px
    letterSpacing: 0.1px
  label-lg:
    fontFamily: "Instrument Sans"
    fontSize: 14px
    fontWeight: 500
    lineHeight: 20px
    letterSpacing: 0px
  label-md:
    fontFamily: "Instrument Sans"
    fontSize: 12px
    fontWeight: 500
    lineHeight: 16px
    letterSpacing: 0.1px
  label-sm:
    fontFamily: "Instrument Sans"
    fontSize: 11px
    fontWeight: 600
    lineHeight: 14px
    letterSpacing: 0.2px
  code-md:
    fontFamily: "Source Code Pro"
    fontSize: 13px
    fontWeight: 400
    lineHeight: 20px
    letterSpacing: 0px
  code-sm:
    fontFamily: "Source Code Pro"
    fontSize: 12px
    fontWeight: 400
    lineHeight: 18px
    letterSpacing: 0px
```

## Layout & Spacing

Cortex is built on a responsive 3-column panoramic workbench architecture (1440×900 viewport baseline):
1. **Left Sidebar (260px - 280px)**: Collapsible application navigation, agent switcher, and recent session timeline.
2. **Center Chat Zone (Flex 1)**: Fluid conversational canvas with lightweight 48px contextual header and centered 720px - 920px message stream.
3. **Right Workspace Panel (440px - 480px)**: Tabbed container holding Workspace File Tree, Interactive Terminal, or Markdown Inspector.

```yaml
spacing:
  gutter-xs: 4px
  gutter-sm: 8px
  gutter-md: 16px
  gutter-lg: 24px
  gutter-xl: 32px
  section: 48px
  page-margin: 24px
```

## Elevation & Depth

Visual hierarchy uses subtle surface-container tonal contrast coupled with hairline structural borders (`1px solid #E2E8F0`). Flat planes are elevated strictly through tinted low-opacity drop shadows (`0 1px 3px rgba(15, 23, 42, 0.05)`) on floating action controls and dialogs.

## Shapes

Shapes reflect precision tooling. Inputs, cards, and modal sheets use standardized modest corner radiuses with nested inner stepping.

```yaml
rounded:
  sm: 4px
  DEFAULT: 8px
  md: 10px
  lg: 14px
  xl: 20px
  full: 9999px
```

## Motion & Micro-interaction

Micro-interactions are snappy and understated to preserve developer workflow velocity.

```yaml
motion:
  state-change:
    duration: 120ms
    delay: 0ms
    timingFunction: ease-out
  surface-enter:
    duration: 200ms
    delay: 0ms
    timingFunction: cubic-bezier(0.16, 1, 0.3, 1)
  surface-exit:
    duration: 150ms
    delay: 0ms
    timingFunction: cubic-bezier(0.2, 0, 0, 1)
```

## Voice & Content Strategy

The voice is intelligent, concise, transparent, and authoritative. AI status states are explicit about background system processes, command exit codes, and file mutation logs without marketing fluff or robotic clichés.

## Components

Component implementations live as individual HTML sticker sheet files in
`components/`. Each file contains the canonical, styled HTML components with
`<!-- COMPONENT: name -->` comment markers. Read each file before use.

- **Badge** → `@components/badge.html`: `badge-numeric`, `badge-dot`
- **Button** → `@components/button.html`: `button-primary`, `button-icon`, `button-with-icon`
- **Card** → `@components/card.html`: `card-elevated`, `card-action`, `card-interactive`, `card-interactive-2`
- **Input Field** → `@components/input-field.html`: `input-field-text`, `input-field-icon`
- **Tabs** → `@components/tabs.html`: `tabs-horizontal`, `tabs-with-icon`
