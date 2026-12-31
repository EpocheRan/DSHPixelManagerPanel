import {
  DRAWER_FILTER_CHIP_TEXT_HIDE_MAX_WIDTH,
  DRAWER_FILTERS_COLLAPSE_MAX_WIDTH,
  DRAWER_FILTER_LABEL_HIDE_MAX_WIDTH,
  DRAWER_SEARCH_ICON_MAX_WIDTH
} from './task-drawer-layout.js';

export const STUDIO_CSS = `
.pm-studio-sidebar-wrap {
  display: flex;
  flex-direction: column;
  gap: 6px;
  width: 100%;
  flex: 1 1 auto;
  min-width: 0;
}

.pm-studio-sidebar-wrap.narrow {
  align-items: center;
  gap: 4px;
}

.pm-studio-sidebar-wrap > [data-slot-children="sidebar.session.action"] {
  display: flex;
  width: 100%;
}

.pm-studio-sidebar-wrap.narrow > [data-slot-children="sidebar.session.action"] {
  justify-content: center;
}

.pm-studio-nav-btn {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  width: 100%;
  height: 38px;
  padding: 0 12px;
  margin: 0;
  border-radius: var(--dsw-radius-md, 12px);
  border: 1px solid var(--dsw-alias-border-l2, rgba(128, 138, 158, 0.22));
  background: var(--dsw-alias-bg-layer-1, rgba(128, 138, 158, 0.06));
  color: var(--dsw-alias-label-primary, #ececec);
  font-family: inherit;
  font-size: 14px;
  font-weight: 500;
  line-height: 22px;
  cursor: pointer;
  user-select: none;
  -webkit-user-select: none;
  transition: background-color 0.14s ease, border-color 0.14s ease, color 0.14s ease;
  box-sizing: border-box;
  overflow: hidden;
}

.pm-studio-nav-btn-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  color: var(--dsw-alias-label-secondary, #9ea3ad);
  transition: color 0.14s ease;
}

.pm-studio-nav-btn-label {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

@media (hover: hover) {
  .pm-studio-nav-btn:hover {
    background: var(--dsw-alias-button-floating-hover, var(--dsw-alias-interactive-bg-hover, rgba(128, 138, 158, 0.12)));
    border-color: var(--dsw-alias-border-l3, var(--dsw-alias-border-l2, rgba(128, 138, 158, 0.3)));
  }

  .pm-studio-nav-btn:hover .pm-studio-nav-btn-icon {
    color: var(--dsw-alias-label-primary, #ececec);
  }
}

.pm-studio-nav-btn:active {
  background: var(--dsw-specific-sidebar-nav-item-active, var(--dsw-alias-interactive-bg-active, rgba(128, 138, 158, 0.18)));
}

.pm-studio-nav-btn:focus-visible {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary, #4e8ef7));
  outline-offset: -2px;
}

.pm-studio-nav-btn.active {
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary, #4e8ef7) 12%, transparent);
  border-color: color-mix(in srgb, var(--dsw-alias-state-business-primary, #4e8ef7) 28%, transparent);
  color: color-mix(in srgb, var(--dsw-alias-state-business-primary, #4e8ef7) 80%, var(--dsw-alias-label-primary, #ececec));
  font-weight: 600;
}

.pm-studio-nav-btn.active .pm-studio-nav-btn-icon {
  color: color-mix(in srgb, var(--dsw-alias-state-business-primary, #4e8ef7) 80%, var(--dsw-alias-label-primary, #ececec));
}

@media (hover: hover) {
  .pm-studio-nav-btn.active:hover {
    background: color-mix(in srgb, var(--dsw-alias-state-business-primary, #4e8ef7) 17%, transparent);
    border-color: color-mix(in srgb, var(--dsw-alias-state-business-primary, #4e8ef7) 36%, transparent);
  }

  .pm-studio-nav-btn.active:hover .pm-studio-nav-btn-icon {
    color: color-mix(in srgb, var(--dsw-alias-state-business-primary, #4e8ef7) 80%, var(--dsw-alias-label-primary, #ececec));
  }
}

.pm-studio-nav-btn.active:active {
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary, #4e8ef7) 22%, transparent);
  border-color: color-mix(in srgb, var(--dsw-alias-state-business-primary, #4e8ef7) 40%, transparent);
}

.pm-studio-nav-btn.narrow {
  justify-content: center;
  padding: 0;
  width: 36px;
  height: 36px;
  margin: 0 auto;
  background: transparent;
  border-color: transparent;
}

@media (hover: hover) {
  .pm-studio-nav-btn.narrow:hover {
    background: var(--dsw-alias-interactive-bg-hover, rgba(128, 138, 158, 0.1));
    border-color: transparent;
  }
}

.pm-studio-nav-btn.narrow:active {
  background: var(--dsw-alias-interactive-bg-active, rgba(128, 138, 158, 0.16));
}

.pm-studio-nav-btn.narrow.active {
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary, #4e8ef7) 15%, transparent);
  border-color: color-mix(in srgb, var(--dsw-alias-state-business-primary, #4e8ef7) 26%, transparent);
}

@media (hover: hover) {
  .pm-studio-nav-btn.narrow.active:hover {
    background: color-mix(in srgb, var(--dsw-alias-state-business-primary, #4e8ef7) 20%, transparent);
    border-color: color-mix(in srgb, var(--dsw-alias-state-business-primary, #4e8ef7) 34%, transparent);
  }
}

.pm-studio-nav-btn.narrow.active:active {
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary, #4e8ef7) 25%, transparent);
}

@media (prefers-reduced-motion: reduce) {
  .pm-studio-nav-btn,
  .pm-studio-nav-btn-icon {
    transition: none;
  }
}

.pm-studio-root {
  display: flex;
  width: 100%;
  height: 100%;
  min-height: 0;
  min-width: 0;
  overflow: hidden;
  background: var(--dsw-alias-bg-base, #171717);
  color: var(--dsw-alias-label-primary, #ececec);
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
}

.pm-studio-left {
  position: relative;
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  background: var(--dsw-alias-bg-base, #171717);
}

.pm-studio-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  height: 40px;
  padding: 0 14px;
  border-bottom: 1px solid var(--dsw-alias-border-l1, #262626);
  background: var(--dsw-alias-bg-base, #171717);
  flex-shrink: 0;
  user-select: none;
}

.pm-studio-title {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font-size: 13px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary, #ededed);
}

.pm-studio-header-right {
  display: inline-flex;
  align-items: center;
  gap: 8px;
}

.pm-studio-seg {
  display: inline-flex;
  align-items: center;
  flex-shrink: 0;
  padding: 2px;
  gap: 2px;
  border-radius: 7px;
  border: 1px solid var(--dsw-alias-border-l2, var(--dsw-alias-border-l1, #2a2a2a));
  background: var(--dsw-specific-sidebar-fill, #121212);
}

.pm-studio-seg-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: none;
  background: transparent;
  color: var(--dsw-alias-label-secondary, #686876);
  font-size: 11px;
  line-height: 14px;
  font-family: var(--dsw-font-sans, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans SC", system-ui, Arial, sans-serif);
  white-space: nowrap;
  padding: 2px 7px;
  border-radius: 5px;
  cursor: pointer;
}

.pm-studio-seg-btn:hover {
  color: var(--dsw-alias-label-primary, #ececf2);
}

.pm-studio-seg-btn.active {
  background: var(--dsw-alias-interactive-bg-active, var(--dsw-specific-sidebar-nav-item-active, #262733));
  color: var(--dsw-alias-label-primary, #ffffff);
  font-weight: 700;
}

.pm-studio-canvas-scroll {
  flex: 1 1 auto;
  min-height: 0;
  overflow-x: hidden;
  overflow-y: auto;
  scrollbar-gutter: stable;
  position: relative;
  background: #241e22;
}

.pm-studio-vsplit {
  width: 7px;
  margin: 0 -3px;
  cursor: col-resize;
  position: relative;
  z-index: 16;
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: center;
}

.pm-studio-vsplit::after {
  content: '';
  width: 2px;
  height: 100%;
  background: transparent;
  transition: background 0.14s ease;
}

.pm-studio-vsplit:hover::after,
.pm-studio-vsplit.dragging::after {
  background: var(--dsw-alias-state-business-primary, #4e8ef7);
}

.pm-studio-canvas {
  display: block;
  image-rendering: pixelated;
}

.pm-studio-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  display: inline-block;
  flex-shrink: 0;
}

.pm-studio-hover-card {
  position: fixed;
  z-index: 70;
  width: 312px;
  padding: 10px 12px 11px;
  border-radius: 10px;
  border: 1px solid #34374a;
  background: rgba(18, 19, 25, 0.98);
  color: var(--dsw-alias-label-primary, #ececf2);
  box-shadow: 0 14px 34px rgba(0, 0, 0, 0.68);
  pointer-events: none;
  font-size: 12px;
}

.pm-studio-hover-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding-bottom: 8px;
  margin-bottom: 8px;
  border-bottom: 1px solid #262630;
  font-size: 12.6px;
  font-weight: 700;
}

.pm-studio-hover-count {
  font-size: 10.8px;
  font-weight: 600;
  color: #9b9ba8;
  background: #23242e;
  border: 1px solid #262630;
  border-radius: 999px;
  padding: 1px 7px;
  white-space: nowrap;
}

.pm-studio-hover-meta {
  font-size: 10.5px;
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  margin-bottom: 6px;
}

.pm-studio-hover-groups {
  display: flex;
  flex-direction: column;
  gap: 9px;
}

.pm-studio-hover-group {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.pm-studio-hover-group-label {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 10px;
  font-weight: 650;
  letter-spacing: 0.3px;
  color: #686876;
  padding: 0 2px;
}

.pm-studio-hover-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 5px 8px;
  border-radius: 6px;
  background: #1a1b23;
  border: 1px solid #262834;
  border-left: 2.5px solid #3c4157;
  font-size: 11.6px;
  line-height: 1.3;
}

.pm-studio-hover-row.st-error {
  background: rgba(248, 113, 113, 0.08);
  border-color: rgba(248, 113, 113, 0.18);
  border-left-color: #f87171;
}

.pm-studio-hover-row.st-confirm {
  background: rgba(250, 204, 21, 0.07);
  border-color: rgba(250, 204, 21, 0.18);
  border-left-color: #facc15;
}

.pm-studio-hover-row.st-done {
  background: rgba(52, 211, 153, 0.07);
  border-color: rgba(52, 211, 153, 0.18);
  border-left-color: #34d399;
}

.pm-studio-hover-row.st-running {
  border-left-color: #5b8def;
}

.pm-studio-hover-row.st-qa {
  background: rgba(56, 189, 248, 0.07);
  border-color: rgba(56, 189, 248, 0.18);
  border-left-color: #38bdf8;
}

.pm-studio-hover-row-left {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  flex: 1;
}

.pm-studio-hover-row-title {
  color: #ececf2;
  font-weight: 500;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.pm-studio-hover-row-right {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
}

.pm-studio-ph-tag {
  font-size: 10px;
  font-weight: 600;
  padding: 1px 5px;
  border-radius: 4px;
  white-space: nowrap;
}

.pm-studio-ph-tag.err {
  background: rgba(248, 113, 113, 0.16);
  color: #fca5a5;
}

.pm-studio-ph-tag.warn {
  background: rgba(250, 204, 21, 0.14);
  color: #fde68a;
}

.pm-studio-ph-tag.ok {
  background: rgba(52, 211, 153, 0.14);
  color: #6ee7b7;
}

.pm-studio-trunc-chip {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  font-size: 10px;
  font-weight: 600;
  padding: 1px 6px;
  border-radius: 4px;
  white-space: nowrap;
  flex-shrink: 0;
  background: rgba(245, 158, 11, 0.16);
  border: 1px solid rgba(245, 158, 11, 0.36);
  color: var(--dsw-alias-state-warn-primary, #f59e0b);
}

.pm-studio-trunc-chip.continuing {
  background: rgba(59, 130, 246, 0.14);
  border-color: rgba(59, 130, 246, 0.34);
  color: var(--dsw-alias-state-business-primary, #60a5fa);
}

.pm-studio-truncation-banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 7px 12px;
  border-bottom: 1px solid rgba(245, 158, 11, 0.28);
  background: rgba(245, 158, 11, 0.08);
  font-size: 11.5px;
  color: var(--dsw-alias-text-primary, inherit);
}

.pm-studio-truncation-banner.continuing {
  border-bottom-color: rgba(59, 130, 246, 0.28);
  background: rgba(59, 130, 246, 0.08);
}

.pm-studio-truncation-banner-text {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  line-height: 1.4;
}

.pm-studio-timer-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-family: var(--dsw-font-mono, ui-monospace, 'Cascadia Code', Consolas, monospace);
  font-variant-numeric: tabular-nums;
  font-size: 10.5px;
  font-weight: 700;
  padding: 1px 6px;
  border-radius: 4px;
  white-space: nowrap;
  flex-shrink: 0;
  background: rgba(52, 211, 153, 0.14);
  border: 1px solid rgba(52, 211, 153, 0.34);
  color: #6ee7b7;
}

.pm-studio-timer-chip.qa {
  background: rgba(56, 189, 248, 0.14);
  border-color: rgba(56, 189, 248, 0.38);
  color: #7dd3fc;
}

.pm-studio-timer-chip.paused {
  background: rgba(250, 204, 21, 0.14);
  border-color: rgba(250, 204, 21, 0.38);
  color: #fde68a;
}

.pm-studio-timer-chip.muted {
  background: rgba(148, 163, 184, 0.12);
  border-color: rgba(148, 163, 184, 0.24);
  color: #cbd5e1;
}

.pm-studio-timer-chip.warm {
  background: rgba(251, 191, 36, 0.14);
  border-color: rgba(251, 191, 36, 0.42);
  color: #fde68a;
}

.pm-studio-timer-chip.hot {
  background: rgba(248, 113, 113, 0.14);
  border-color: rgba(248, 113, 113, 0.44);
  color: #fecaca;
}

.pm-studio-ph-sub {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  font-size: 10px;
  color: #a5b4fc;
  background: rgba(165, 180, 252, 0.1);
  border-radius: 4px;
  padding: 1px 4px;
}

.pm-studio-drawer {
  position: absolute;
  left: 0;
  right: 0;
  bottom: 0;
  z-index: 20;
  display: flex;
  flex-direction: column;
  container-type: inline-size;
  container-name: pm-drawer;
  background: rgba(21, 21, 26, 0.96);
  backdrop-filter: blur(10px);
  -webkit-backdrop-filter: blur(10px);
  border-top: 1px solid #373746;
  box-shadow: 0 -10px 30px rgba(0, 0, 0, 0.5);
}

.pm-studio-drawer.dragging {
  transition: none;
}

.pm-studio-drawer-drag {
  position: absolute;
  top: -3px;
  left: 0;
  right: 0;
  height: 6px;
  cursor: ns-resize;
  z-index: 22;
  transition: background 0.14s ease;
}

.pm-studio-drawer-drag:hover,
.pm-studio-drawer.dragging .pm-studio-drawer-drag {
  background: linear-gradient(180deg, transparent 2px, #5b8def 2px, #5b8def 4px, transparent 4px);
}

.pm-studio-drawer-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  height: 44px;
  padding: 0 14px;
  flex-shrink: 0;
  cursor: pointer;
  user-select: none;
}

.pm-studio-drawer-head-left {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.pm-studio-drawer-head-right {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}

.pm-studio-scope-switch {
  display: inline-flex;
  align-items: center;
  height: 28px;
  background: #171820;
  border: 1px solid #2b2c38;
  border-radius: 7px;
  padding: 2px;
  gap: 2px;
  flex-shrink: 0;
}

.pm-studio-scope-btn {
  border: none;
  background: transparent;
  color: #8b8b9c;
  font-size: 11.5px;
  font-weight: 500;
  height: 22px;
  padding: 0 9px;
  border-radius: 5px;
  cursor: pointer;
  outline: none;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  flex-shrink: 0;
  white-space: nowrap;
  transition: background 0.12s ease, color 0.12s ease;
}

.pm-studio-scope-btn:hover {
  color: #e2e2ec;
}

.pm-studio-scope-btn.active {
  background: #272936;
  color: #f0f0f6;
  font-weight: 600;
}

.pm-studio-scope-label {
  min-width: 0;
  white-space: nowrap;
}

.pm-studio-scope-name {
  display: inline-block;
  max-width: 120px;
  overflow: hidden;
  text-overflow: ellipsis;
  vertical-align: bottom;
  white-space: nowrap;
}

.pm-studio-scope-cnt {
  font-size: 10px;
  color: #7c7c8e;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
}

.pm-studio-scope-btn.active .pm-studio-scope-cnt {
  color: #b5b5c8;
}

.pm-studio-drawer-action-btn {
  height: 28px;
  border: 1px solid #262630;
  background: #1f1f27;
  color: #9b9ba8;
  border-radius: 7px;
  padding: 0 10px;
  font-size: 11.5px;
  cursor: pointer;
  outline: none;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  transition: color 0.12s ease, border-color 0.12s ease;
}

.pm-studio-drawer-action-btn:hover {
  color: #ececf2;
  border-color: #373746;
}

.pm-studio-drawer-toolbar {
  position: relative;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 7px 14px;
  border-top: 1px solid #262630;
  background: #16161c;
  flex-shrink: 0;
  flex-wrap: nowrap;
  min-width: 0;
}

.pm-studio-drawer-filters {
  display: flex;
  align-items: center;
  gap: 4px;
  flex: 0 0 auto;
  min-width: 0;
}

.pm-studio-drawer-filter-tabs {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-wrap: nowrap;
}

.pm-studio-st-tab {
  border: 1px solid transparent;
  background: transparent;
  color: #9b9ba8;
  border-radius: 6px;
  padding: 3px 8px;
  font-size: 11.5px;
  font-weight: 500;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  flex-shrink: 0;
  white-space: nowrap;
  transition: background 0.12s ease, border-color 0.12s ease, color 0.12s ease;
}

.pm-studio-st-tab:hover {
  background: #202029;
  color: #ececf2;
}

.pm-studio-st-tab.active {
  background: #242531;
  border-color: #373746;
  color: #ececf2;
  font-weight: 600;
}

.pm-studio-st-cnt {
  font-size: 10.5px;
  color: #686876;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
}

.pm-studio-st-tab.active .pm-studio-st-cnt {
  color: #9b9ba8;
}

.pm-studio-filter-toggle {
  display: none;
  align-items: center;
  gap: 5px;
  height: 26px;
  padding: 0 8px;
  border: 1px solid #262630;
  border-radius: 7px;
  background: #1f1f27;
  color: #9b9ba8;
  font-size: 11.5px;
  font-weight: 500;
  cursor: pointer;
  flex-shrink: 0;
  white-space: nowrap;
  transition: background 0.12s ease, border-color 0.12s ease, color 0.12s ease;
}

.pm-studio-filter-toggle:hover {
  background: #23232c;
  border-color: #373746;
  color: #ececf2;
}

.pm-studio-filter-toggle.active,
.pm-studio-filter-toggle.open {
  background: #242531;
  color: #ececf2;
}

.pm-studio-filter-toggle.open {
  border-color: rgba(91, 141, 239, 0.45);
}

.pm-studio-filter-toggle-label {
  white-space: nowrap;
}

.pm-studio-filter-toggle-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  min-width: 0;
  margin-left: 1px;
  padding-left: 6px;
  border-left: 1px solid #343544;
}

.pm-studio-filter-toggle-chip-name {
  white-space: nowrap;
}

.pm-studio-filter-toggle-chip-cnt {
  font-size: 10px;
  color: #9b9ba8;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
}

.pm-studio-filter-menu {
  position: absolute;
  top: calc(100% + 5px);
  left: 14px;
  z-index: 40;
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: min(184px, calc(100% - 28px));
  max-width: calc(100% - 28px);
  padding: 5px;
  border: 1px solid #343544;
  border-radius: 9px;
  background: #1c1c24;
  box-shadow: 0 12px 28px rgba(0, 0, 0, 0.52);
  animation: pm-studio-filter-menu-in 0.12s ease-out;
}

.pm-studio-filter-menu.open-up {
  top: auto;
  bottom: calc(100% + 5px);
  animation-name: pm-studio-filter-menu-in-up;
}

@keyframes pm-studio-filter-menu-in {
  from {
    opacity: 0;
    transform: translateY(-4px);
  }
  to {
    opacity: 1;
    transform: translateY(0);
  }
}

@keyframes pm-studio-filter-menu-in-up {
  from {
    opacity: 0;
    transform: translateY(4px);
  }
  to {
    opacity: 1;
    transform: translateY(0);
  }
}

.pm-studio-filter-option {
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  min-width: 0;
  height: 27px;
  padding: 0 7px;
  border: 1px solid transparent;
  border-radius: 6px;
  background: transparent;
  color: #b7b7c6;
  font-size: 11.5px;
  font-weight: 500;
  text-align: left;
  white-space: nowrap;
  cursor: pointer;
  outline: none;
  transition: background 0.12s ease, border-color 0.12s ease, color 0.12s ease;
}

.pm-studio-filter-option:hover {
  background: #23232d;
  color: #ececf2;
}

.pm-studio-filter-option.active {
  background: #242531;
  border-color: #373746;
  color: #ececf2;
  font-weight: 600;
}

.pm-studio-filter-option.active .pm-studio-st-cnt {
  color: #9b9ba8;
}

.pm-studio-filter-option-icon-spacer {
  display: inline-block;
  width: 12px;
  height: 12px;
  flex-shrink: 0;
}

.pm-studio-filter-option-label {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
}

.pm-studio-filter-option-check {
  display: inline-flex;
  align-items: center;
  justify-content: flex-end;
  width: 12px;
  flex-shrink: 0;
  color: #9bb8ff;
}

.pm-studio-search-area {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 6px;
  flex: 1 1 auto;
  min-width: 0;
}

.pm-studio-search {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 0 8px;
  height: 26px;
  width: auto;
  flex: 1 1 auto;
  min-width: 150px;
  max-width: 280px;
  border-radius: 7px;
  border: 1px solid #262630;
  background: #111116;
  transition: border-color 0.12s ease, box-shadow 0.12s ease;
  box-sizing: border-box;
}

.pm-studio-search:focus-within {
  border-color: rgba(91, 141, 239, 0.36);
  box-shadow: 0 0 0 1px rgba(91, 141, 239, 0.16);
}

.pm-studio-search input {
  border: none;
  outline: none;
  background: transparent;
  color: #ececf2;
  font-size: 11.8px;
  width: 100%;
  min-width: 0;
  height: 100%;
}

.pm-studio-search input::placeholder {
  color: #686876;
}

.pm-studio-search-clear {
  border: none;
  background: transparent;
  color: #686876;
  cursor: pointer;
  padding: 0;
  width: 20px;
  height: 20px;
  border-radius: 4px;
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
}

.pm-studio-search-clear:hover {
  color: #ececf2;
}

.pm-studio-search-icon {
  display: none;
  position: relative;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 26px;
  padding: 0;
  border: 1px solid #262630;
  border-radius: 7px;
  background: #111116;
  color: #9b9ba8;
  cursor: pointer;
  flex-shrink: 0;
  box-sizing: border-box;
  transition: background 0.12s ease, border-color 0.12s ease, color 0.12s ease;
}

.pm-studio-search-icon:hover {
  color: #ececf2;
  border-color: #373746;
}

.pm-studio-search-icon.active {
  color: #a8c6ff;
  border-color: rgba(91, 141, 239, 0.42);
  background: rgba(91, 141, 239, 0.12);
}

.pm-studio-search-icon-dot {
  position: absolute;
  top: 4px;
  right: 4px;
  width: 5px;
  height: 5px;
  border-radius: 50%;
  background: #5b8def;
  box-shadow: 0 0 0 1px #111116;
}

.pm-studio-st-tab:focus-visible,
.pm-studio-filter-toggle:focus-visible,
.pm-studio-filter-option:focus-visible,
.pm-studio-search-icon:focus-visible,
.pm-studio-search-clear:focus-visible {
  outline: 2px solid rgba(91, 141, 239, 0.7);
  outline-offset: 1px;
}

/* 抽屉宽度 ≤ 660px：5 项状态筛选折叠为左置「筛选」按钮（可展开浮层菜单）。 */
@container pm-drawer (max-width: ${DRAWER_FILTERS_COLLAPSE_MAX_WIDTH}px) {
  .pm-studio-filter-toggle {
    display: inline-flex;
  }

  .pm-studio-drawer-filter-tabs {
    display: none;
  }
}

/* 抽屉宽度 ≤ 360px：搜索框收成 icon；展开时以整行浮层覆盖工具栏，绝不撑成两行。 */
@container pm-drawer (max-width: ${DRAWER_SEARCH_ICON_MAX_WIDTH}px) {
  .pm-studio-search {
    display: none;
  }

  .pm-studio-search-icon {
    display: inline-flex;
  }

  .pm-studio-drawer-toolbar[data-search-open="true"] .pm-studio-search {
    display: inline-flex;
    position: absolute;
    left: 8px;
    right: 8px;
    top: 50%;
    transform: translateY(-50%);
    min-width: 0;
    max-width: none;
    height: 28px;
    z-index: 6;
    background: #111116;
    box-shadow: 0 4px 14px rgba(0, 0, 0, 0.5);
  }

  .pm-studio-drawer-toolbar[data-search-open="true"] .pm-studio-search-icon {
    display: none;
  }
}

/* 超窄兜底：保留「筛选」图标按钮与选中态反馈计数，只收起文字，避免横向溢出。 */
@container pm-drawer (max-width: ${DRAWER_FILTER_LABEL_HIDE_MAX_WIDTH}px) {
  .pm-studio-filter-toggle-label {
    display: none;
  }
}

@container pm-drawer (max-width: ${DRAWER_FILTER_CHIP_TEXT_HIDE_MAX_WIDTH}px) {
  .pm-studio-filter-toggle-chip-name {
    display: none;
  }

  .pm-studio-filter-toggle {
    padding: 0 6px;
  }
}

@media (prefers-reduced-motion: reduce) {
  .pm-studio-filter-menu {
    animation: none;
  }

  .pm-studio-filter-toggle,
  .pm-studio-filter-option,
  .pm-studio-search,
  .pm-studio-search-icon {
    transition: none;
  }
}

.pm-studio-drawer-col-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 5px 16px;
  border-top: 1px solid #262630;
  border-bottom: 1px solid #1e1e26;
  background: #131317;
  font-size: 10.8px;
  font-weight: 600;
  color: #686876;
  flex-shrink: 0;
  user-select: none;
}

.pm-studio-drawer-col-left {
  display: flex;
  align-items: center;
  gap: 10px;
  flex: 1;
  min-width: 0;
}

.pm-studio-drawer-body {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  background: #141418;
}

.pm-studio-drawer-empty {
  padding: 24px;
  text-align: center;
  font-size: 12.5px;
  color: #686876;
}

.pm-studio-task-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 8px 16px;
  border-bottom: 1px solid #1e1e26;
  cursor: pointer;
  transition: background 0.1s ease;
}

.pm-studio-task-row:hover {
  background: #1b1b23;
}

.pm-studio-task-row:last-child {
  border-bottom: none;
}

.pm-studio-drawer-error {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 6px 14px;
  background: rgba(248, 113, 113, 0.12);
  border-bottom: 1px solid rgba(248, 113, 113, 0.28);
  color: #fca5a5;
  font-size: 11.5px;
  flex-shrink: 0;
}

.pm-studio-drawer-error-text {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.pm-studio-drawer-error-close {
  border: none;
  background: transparent;
  color: #fca5a5;
  cursor: pointer;
  padding: 2px;
  border-radius: 4px;
  display: inline-flex;
  align-items: center;
}

.pm-studio-drawer-error-close:hover {
  background: rgba(248, 113, 113, 0.2);
}

.pm-studio-drawer-error.info {
  background: rgba(167, 139, 250, 0.12);
  border-bottom-color: rgba(167, 139, 250, 0.28);
  color: #c4b5fd;
}

.pm-studio-drawer-error.success {
  background: rgba(52, 211, 153, 0.12);
  border-bottom-color: rgba(52, 211, 153, 0.28);
  color: #6ee7b7;
}

.pm-studio-task-row.row-done {
  background: rgba(52, 211, 153, 0.03);
}

.pm-studio-task-row.row-done:hover {
  background: rgba(52, 211, 153, 0.07);
}

@keyframes pm-studio-row-read-exit {
  0% {
    opacity: 0.82;
  }
  60% {
    opacity: 0.78;
  }
  100% {
    opacity: 0.12;
  }
}

.pm-studio-task-row.row-dismissing {
  cursor: default;
  background: rgba(148, 163, 184, 0.04);
  animation: pm-studio-row-read-exit 2000ms ease-out forwards;
}

.pm-studio-task-row.row-dismissing:hover {
  background: rgba(148, 163, 184, 0.04);
}

.pm-studio-tl-left {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
  flex: 1;
}

.pm-studio-tl-status {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 18px;
  flex-shrink: 0;
}

.pm-studio-tl-pm {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 11.5px;
  font-weight: 600;
  color: #9b9ba8;
  width: 96px;
  flex-shrink: 0;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.pm-studio-tl-text {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  flex: 1;
  overflow: hidden;
}

.pm-studio-tl-title {
  font-size: 13px;
  font-weight: 550;
  color: #ececf2;
  white-space: nowrap;
  flex-shrink: 0;
}

.pm-studio-tl-detail {
  font-size: 12px;
  color: #686876;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  min-width: 0;
}

.pm-studio-tl-detail.warn {
  color: #e8d594;
}

.pm-studio-tl-detail.err {
  color: #f49b9b;
}

.pm-studio-tl-detail.ok {
  color: #6ee7b7;
}

.pm-studio-tl-right {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}

.pm-studio-drawer-wt-chip {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 10.2px;
  padding: 1px 6px;
  border-radius: 4px;
  background: rgba(56, 189, 248, 0.1);
  border: 1px solid rgba(56, 189, 248, 0.28);
  color: #7dd3fc;
  white-space: nowrap;
  flex-shrink: 0;
}

.pm-studio-drawer-wt-chip.merge {
  background: rgba(52, 211, 153, 0.12);
  border-color: rgba(52, 211, 153, 0.34);
  color: #6ee7b7;
}

.pm-studio-drawer-wt-chip.conflict {
  background: rgba(248, 113, 113, 0.14);
  border-color: rgba(248, 113, 113, 0.36);
  color: #fca5a5;
}

.pm-studio-doc-chip {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  font-size: 10.2px;
  padding: 1px 6px;
  border-radius: 4px;
  background: rgba(184, 152, 114, 0.12);
  border: 1px solid rgba(184, 152, 114, 0.3);
  color: #d6be9c;
  white-space: nowrap;
  flex-shrink: 0;
}

.pm-studio-qa-chip {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  font-size: 10.2px;
  padding: 1px 6px;
  border-radius: 4px;
  background: rgba(56, 189, 248, 0.12);
  border: 1px solid rgba(56, 189, 248, 0.34);
  color: #7dd3fc;
  white-space: nowrap;
  flex-shrink: 0;
}

.pm-studio-sub-pill {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  font-size: 10.5px;
  padding: 1px 6px;
  border-radius: 5px;
  background: #232431;
  color: #a5b4fc;
  border: 1px solid #2f3145;
}

.pm-studio-row-btn {
  border: 1px solid #373746;
  background: #22222c;
  color: #ececf2;
  border-radius: 6px;
  padding: 2px 8px;
  font-size: 11.2px;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  white-space: nowrap;
}

.pm-studio-row-btn:hover {
  border-color: #5b8def;
}

.pm-studio-row-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.pm-studio-row-btn.primary {
  background: rgba(91, 141, 239, 0.14);
  border-color: rgba(91, 141, 239, 0.36);
  color: #a8c6ff;
  font-weight: 600;
}

.pm-studio-row-btn.danger {
  background: rgba(248, 113, 113, 0.14);
  border-color: rgba(248, 113, 113, 0.35);
  color: #fca5a5;
}

.pm-studio-row-btn.read-btn {
  background: rgba(52, 211, 153, 0.12);
  border-color: rgba(52, 211, 153, 0.3);
  color: #34d399;
  font-weight: 600;
}

.pm-studio-row-btn.read-btn:hover {
  background: rgba(52, 211, 153, 0.22);
}

.pm-studio-row-status {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  border-radius: 6px;
  padding: 2px 8px;
  font-size: 11px;
  line-height: 1.4;
  white-space: nowrap;
  user-select: none;
}

.pm-studio-row-status.merging {
  background: color-mix(in srgb, #a78bfa 12%, var(--dsw-alias-bg-layer-2, #22222c));
  border: 1px solid color-mix(in srgb, #a78bfa 34%, var(--dsw-alias-border-l2, #373746));
  color: color-mix(in srgb, #a78bfa 78%, var(--dsw-alias-label-primary, #ececf2));
}

.pm-studio-row-status.warn {
  background: color-mix(in srgb, #facc15 12%, var(--dsw-alias-bg-layer-2, #22222c));
  border: 1px solid color-mix(in srgb, #facc15 34%, var(--dsw-alias-border-l2, #373746));
  color: color-mix(in srgb, #facc15 78%, var(--dsw-alias-label-primary, #ececf2));
}

.pm-studio-right-wrap {
  flex-shrink: 0;
  display: flex;
  min-height: 0;
  min-width: min(260px, 100%);
  max-width: calc(100% - 5px);
}

.pm-studio-right {
  width: 100%;
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  flex-direction: column;
  border-left: 1px solid var(--dsw-alias-border-l1, rgba(255, 255, 255, 0.09));
  background: var(--dsw-alias-bg-base, #171717);
  min-height: 0;
  position: relative;
}

.pm-studio-native-host {
  flex: 1 1 auto;
  min-height: 0;
  min-width: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  position: relative;
}

.pm-studio-digest-card {
  flex: 0 0 auto;
  margin: 8px 10px 4px;
  padding: 10px 12px;
  border-radius: 10px;
  border: 1px solid color-mix(in srgb, var(--dsw-alias-state-business-primary, #7c6cf6) 34%, var(--dsw-alias-border-l2, rgba(167, 139, 250, 0.34)));
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary, #7c6cf6) 8%, var(--dsw-alias-bg-layer-1, rgba(167, 139, 250, 0.08)));
  color: var(--dsw-alias-label-primary, #ececec);
  display: flex;
  flex-direction: column;
  gap: 6px;
  font-size: 11.5px;
}

.pm-studio-digest-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary, #ececec);
}

.pm-studio-digest-title {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.pm-studio-digest-error {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 6px 8px;
  border-radius: 7px;
  border: 1px solid color-mix(in srgb, var(--dsw-alias-state-error-primary, #f87171) 42%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary, #f87171) 12%, var(--dsw-alias-bg-layer-1, transparent));
  color: var(--dsw-alias-state-error-primary, #f87171);
  font-size: 11px;
  line-height: 1.4;
}

.pm-studio-digest-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.pm-studio-digest-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 3px 0;
  color: var(--dsw-alias-label-primary, #ececec);
  border-bottom: 1px dashed var(--dsw-alias-border-l1, rgba(128, 128, 148, 0.2));
}

.pm-studio-digest-item:last-child {
  border-bottom: none;
}

.pm-studio-digest-item-meta {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
  font-size: 10.5px;
  color: var(--dsw-alias-label-secondary, #8f8f9e);
}

.pm-studio-digest-more {
  font-size: 10.5px;
  color: var(--dsw-alias-label-secondary, #8f8f9e);
}

.pm-studio-digest-debt {
  font-size: 11px;
  color: var(--dsw-alias-state-error-primary, #f87171);
}

.pm-studio-digest-actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 6px;
  margin-top: 2px;
  flex-wrap: wrap;
}

.pm-studio-seg-divider {
  flex: 0 0 auto;
  margin: 6px 10px 2px;
  min-width: 0;
}

.pm-studio-seg-divider-bar {
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 3px 5px 3px 9px;
  min-width: 0;
  border-radius: 8px;
  border: 1px dashed color-mix(in srgb, var(--dsw-alias-state-business-primary, #4e8ef7) 34%, var(--dsw-alias-border-l2, transparent));
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary, #4e8ef7) 7%, var(--dsw-alias-bg-layer-1, transparent));
}

.pm-studio-seg-divider-btn {
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 2px 5px;
  border: none;
  border-radius: 5px;
  background: transparent;
  color: var(--dsw-alias-state-business-primary, #4e8ef7);
  font-family: var(--dsw-font-sans, inherit);
  font-size: 11px;
  line-height: 1.4;
  text-align: left;
  cursor: pointer;
  transition: background 0.14s ease, color 0.14s ease;
}

.pm-studio-seg-divider-btn:hover {
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary, #4e8ef7) 10%, transparent);
}

.pm-studio-seg-divider-btn:active {
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary, #4e8ef7) 16%, transparent);
}

.pm-studio-seg-divider-btn:focus-visible {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary, #4e8ef7));
  outline-offset: 1px;
}

.pm-studio-seg-divider-main {
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  column-gap: 6px;
  row-gap: 1px;
}

.pm-studio-seg-divider-title {
  min-width: 0;
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-weight: 500;
  color: var(--dsw-alias-state-business-primary, #4e8ef7);
}

.pm-studio-seg-divider-hint {
  min-width: 0;
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 10.5px;
  color: var(--dsw-alias-label-secondary, #8f96a6);
}

.pm-studio-seg-divider-action {
  flex: 0 0 auto;
  white-space: nowrap;
  font-weight: 500;
  color: var(--dsw-alias-state-business-primary, #4e8ef7);
}

.pm-studio-seg-divider-close {
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  padding: 0;
  border: 1px solid transparent;
  border-radius: 5px;
  background: transparent;
  color: var(--dsw-alias-label-secondary, #8f96a6);
  cursor: pointer;
  transition: background 0.14s ease, color 0.14s ease, border-color 0.14s ease;
}

.pm-studio-seg-divider-close:hover {
  background: var(--dsw-alias-interactive-bg-hover, color-mix(in srgb, var(--dsw-alias-label-primary, #ececec) 10%, transparent));
  border-color: var(--dsw-alias-border-l2, transparent);
  color: var(--dsw-alias-label-primary, #ececec);
}

.pm-studio-seg-divider-close:active {
  background: var(--dsw-alias-interactive-bg-active, color-mix(in srgb, var(--dsw-alias-label-primary, #ececec) 16%, transparent));
  color: var(--dsw-alias-label-primary, #ececec);
}

.pm-studio-seg-divider-close:focus-visible {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary, #4e8ef7));
  outline-offset: 1px;
}

.pm-studio-seg-drawer {
  margin-top: 5px;
  padding: 7px 10px;
  border-radius: 8px;
  border: 1px solid var(--dsw-alias-border-l1, rgba(128, 138, 158, 0.18));
  background: var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-layer-1, rgba(128, 138, 158, 0.06)));
  font-size: 11px;
  line-height: 1.45;
  color: var(--dsw-alias-label-secondary, #8f96a6);
  display: flex;
  flex-direction: column;
  gap: 5px;
}

.pm-studio-seg-drawer strong {
  color: var(--dsw-alias-label-primary, #ececec);
  font-weight: 500;
}

.pm-studio-seg-restore-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px;
  padding: 7px 10px;
  border-radius: 8px;
  border: 1px dashed var(--dsw-alias-border-l1, rgba(128, 138, 158, 0.2));
  background: var(--dsw-alias-bg-layer-1, rgba(128, 138, 158, 0.05));
  font-size: 11.5px;
  line-height: 1.4;
  color: var(--dsw-alias-label-secondary, #8f96a6);
}

.pm-studio-seg-restore-text {
  flex: 1 1 200px;
  min-width: 0;
}

.pm-studio-handoff-btn {
  border-color: rgba(167, 139, 250, 0.45) !important;
  color: #c4b5fd !important;
  background: rgba(167, 139, 250, 0.12) !important;
}

.pm-studio-native-conv {
  flex: 1 1 auto;
  min-height: 0;
  min-width: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  position: relative;
}

.pm-studio-native-conv[data-pixel-studio-role="pm"] [data-chat-flow-kind="turn-trigger"]:has([data-turn-trigger]),
.pm-studio-native-conv[data-pixel-studio-role="pm"] [data-chat-flow-kind][data-pm-auto-feedback="hidden"] {
  height: 0 !important;
  min-height: 0 !important;
  margin: 0 !important;
  padding: 0 !important;
  border: 0 !important;
  overflow: hidden !important;
  pointer-events: none !important;
  --dsh-chat-flow-gap: 0px;
}

.pm-studio-native-conv[data-pixel-studio-role="pm"] [data-chat-flow-kind="turn-trigger"]:has([data-turn-trigger]) > *,
.pm-studio-native-conv[data-pixel-studio-role="pm"] [data-chat-flow-kind][data-pm-auto-feedback="hidden"] > * {
  display: none !important;
}

.pm-studio-native-conv[data-pixel-studio-role="pm"] [data-pm-auto-feedback-preview="hidden"],
.pm-studio-native-conv[data-pixel-studio-role="pm"] [data-pm-auto-feedback-queue="hidden"] {
  display: none !important;
}

.pm-studio-native-conv[data-pixel-studio-role="pm"] [data-pm-native-turn-nav="hidden"],
.pm-studio-native-conv[data-pixel-studio-role="pm"] [data-conversation-scroll] div:has(> nav:not([data-pm-minimap="true"])):has(~ [data-chat-flow], ~ * [data-chat-flow]),
.pm-studio-native-conv[data-pixel-studio-role="pm"] [data-conversation-scroll] div:has(> nav:not([data-pm-minimap="true"]) button[data-index]):not(:has([data-chat-flow])):not(:has([data-composer-seat])),
.pm-studio-native-conv[data-pixel-studio-role="pm"] [data-conversation-scroll] nav:not([data-pm-minimap="true"]):has(button[data-index]) {
  display: none !important;
  width: 0 !important;
  height: 0 !important;
  margin: 0 !important;
  padding: 0 !important;
  overflow: hidden !important;
  visibility: hidden !important;
  pointer-events: none !important;
}

.pm-studio-native-conv [data-pm-stale-retry="hidden"] {
  display: none !important;
  width: 0 !important;
  height: 0 !important;
  margin: 0 !important;
  padding: 0 !important;
  overflow: hidden !important;
  visibility: hidden !important;
  pointer-events: none !important;
}

.pm-studio-native-conv[data-pixel-studio-role="pm"] [data-chat-flow] {
  padding-right: 26px;
  box-sizing: border-box;
}

@keyframes pm-studio-jump-flash-anim {
  0% {
    box-shadow: 0 0 0 2px var(--dsw-alias-state-business-primary, #4e8ef7);
    background: rgba(78, 142, 247, 0.16);
  }
  70% {
    box-shadow: 0 0 0 2px rgba(78, 142, 247, 0.52);
    background: rgba(78, 142, 247, 0.08);
  }
  100% {
    box-shadow: 0 0 0 0 transparent;
    background: transparent;
  }
}

.pm-studio-native-conv[data-pixel-studio-role="pm"] [data-pm-jump-flash="true"] {
  border-radius: 10px;
  animation: pm-studio-jump-flash-anim 1.4s ease-out;
}

.pm-studio-native-fallback {
  flex: 1 1 auto;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
  font-size: 13px;
  color: var(--dsw-alias-label-secondary, #9a9a9a);
}

.pm-studio-native-pending-card {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
  max-width: 360px;
  text-align: center;
}

.pm-studio-native-pending-title {
  font-size: 13px;
  color: var(--dsw-alias-label-primary, rgba(255, 255, 255, 0.82));
  line-height: 1.5;
}

.pm-studio-native-pending-meta {
  font-size: 11.5px;
  opacity: 0.78;
  font-variant-numeric: tabular-nums;
}

.pm-studio-native-pending-hint {
  font-size: 11.5px;
  line-height: 1.6;
  opacity: 0.62;
}

.pm-studio-native-pending-actions {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: 8px;
  margin-top: 4px;
}

.pm-studio-merge-banner {
  padding: 8px 12px;
  border-bottom: 1px solid var(--dsw-alias-border-l1, rgba(255, 255, 255, 0.08));
  background: var(--dsw-alias-bg-layer-1, #1f222a);
  display: flex;
  flex-direction: column;
  gap: 6px;
  flex-shrink: 0;
}

.pm-studio-wb-head {
  display: flex;
  flex-direction: column;
  border-bottom: 1px solid var(--dsw-alias-border-l1, rgba(255, 255, 255, 0.08));
  flex-shrink: 0;
}

.pm-studio-wb-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  height: 40px;
  padding: 0 14px;
}

.pm-studio-wb-tabs {
  display: flex;
  align-items: center;
  gap: 14px;
  padding: 0 14px;
  height: 34px;
}

.pm-studio-tab {
  position: relative;
  border: none;
  background: transparent;
  color: var(--dsw-alias-label-secondary, #9a9a9a);
  font-size: 12.5px;
  font-weight: 500;
  height: 34px;
  padding: 0 2px;
  cursor: pointer;
}

.pm-studio-tab.active {
  color: var(--dsw-alias-label-primary, #ececec);
  font-weight: 600;
}

.pm-studio-tab.active::after {
  content: '';
  position: absolute;
  left: 0;
  right: 0;
  bottom: 0;
  height: 2px;
  border-radius: 2px;
  background: var(--dsw-alias-state-business-primary, #4e8ef7);
}

.pm-studio-stream-wrap {
  position: relative;
  flex: 1 1 auto;
  min-height: 0;
  display: flex;
  flex-direction: column;
}

.pm-studio-stream {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  padding: 14px 24px 18px 14px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.pm-studio-minimap {
  --pm-mm-surface: #ffffff;
  --pm-mm-head-bg: #f8f9fb;
  --pm-mm-border: rgba(15, 23, 42, 0.11);
  --pm-mm-divider: rgba(15, 23, 42, 0.06);
  --pm-mm-text-primary: #0f1115;
  --pm-mm-text-secondary: #565c66;
  --pm-mm-hover: rgba(38, 49, 72, 0.06);
  --pm-mm-accent: #4176e6;
  --pm-mm-warn: #b45309;
  --pm-mm-ok: #047857;
  --pm-mm-err: #dc2626;
  --pm-mm-info: #6d28d9;
  --pm-mm-dash: rgba(15, 23, 42, 0.24);
  --pm-mm-scroll-thumb: rgba(15, 23, 42, 0.18);
  --pm-mm-scroll-thumb-hover: rgba(15, 23, 42, 0.32);
  --pm-mm-shadow: var(--dsw-shadow-lv3, 0 8px 24px rgba(15, 23, 42, 0.12), 0 1px 3px rgba(15, 23, 42, 0.08));
  --pm-mm-rail-shadow: 0 2px 10px rgba(15, 23, 42, 0.08);
  position: absolute;
  right: 8px;
  top: 46%;
  transform: translateY(-50%);
  z-index: 12;
  display: flex;
  align-items: center;
  padding-left: 8px;
  pointer-events: auto;
  user-select: none;
}

body[data-ds-dark-theme] .pm-studio-minimap,
[data-theme="dark"] .pm-studio-minimap {
  --pm-mm-surface: #232326;
  --pm-mm-head-bg: #1c1c1f;
  --pm-mm-border: rgba(255, 255, 255, 0.12);
  --pm-mm-divider: rgba(255, 255, 255, 0.07);
  --pm-mm-text-primary: #f3f4f6;
  --pm-mm-text-secondary: #b8bec8;
  --pm-mm-hover: rgba(255, 255, 255, 0.08);
  --pm-mm-accent: #7aaaff;
  --pm-mm-warn: var(--dsw-alias-state-warn-secondary, #f7ad31);
  --pm-mm-ok: #34d399;
  --pm-mm-err: #f87171;
  --pm-mm-info: #c4b5fd;
  --pm-mm-dash: rgba(255, 255, 255, 0.28);
  --pm-mm-scroll-thumb: rgba(255, 255, 255, 0.2);
  --pm-mm-scroll-thumb-hover: rgba(255, 255, 255, 0.34);
  --pm-mm-shadow: 0 12px 32px rgba(0, 0, 0, 0.48), 0 2px 8px rgba(0, 0, 0, 0.3);
  --pm-mm-rail-shadow: 0 4px 14px rgba(0, 0, 0, 0.32);
}

@media (prefers-color-scheme: dark) {
  html:not([data-ds-theme-source="light"]):not([data-theme="light"]) body:not([data-theme="light"]) .pm-studio-minimap {
    --pm-mm-surface: #232326;
    --pm-mm-head-bg: #1c1c1f;
    --pm-mm-border: rgba(255, 255, 255, 0.12);
    --pm-mm-divider: rgba(255, 255, 255, 0.07);
    --pm-mm-text-primary: #f3f4f6;
    --pm-mm-text-secondary: #b8bec8;
    --pm-mm-hover: rgba(255, 255, 255, 0.08);
    --pm-mm-accent: #7aaaff;
    --pm-mm-warn: var(--dsw-alias-state-warn-secondary, #f7ad31);
    --pm-mm-ok: #34d399;
    --pm-mm-err: #f87171;
    --pm-mm-info: #c4b5fd;
    --pm-mm-dash: rgba(255, 255, 255, 0.28);
    --pm-mm-scroll-thumb: rgba(255, 255, 255, 0.2);
    --pm-mm-scroll-thumb-hover: rgba(255, 255, 255, 0.34);
    --pm-mm-shadow: 0 12px 32px rgba(0, 0, 0, 0.48), 0 2px 8px rgba(0, 0, 0, 0.3);
    --pm-mm-rail-shadow: 0 4px 14px rgba(0, 0, 0, 0.32);
  }
}

.pm-studio-minimap.compact {
  right: 5px;
  padding-left: 6px;
}

.pm-studio-minimap-rail {
  position: relative;
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 2px;
  padding: 5px 4px;
  border-radius: 999px;
  border: 1px solid transparent;
  background: transparent;
  overflow-y: auto;
  overscroll-behavior: contain;
  scrollbar-width: none;
  transition: background-color 0.14s ease, border-color 0.14s ease, box-shadow 0.14s ease;
}

.pm-studio-minimap-rail::-webkit-scrollbar {
  display: none;
}

.pm-studio-minimap.compact .pm-studio-minimap-rail,
.pm-studio-minimap.expanded .pm-studio-minimap-rail {
  background: color-mix(in srgb, var(--dsw-alias-bg-layer-1, var(--pm-mm-surface)) 92%, transparent);
  border-color: var(--dsw-alias-border-l2, var(--pm-mm-border));
  box-shadow: var(--pm-mm-rail-shadow);
  backdrop-filter: blur(8px);
}

.pm-studio-minimap-dash-btn {
  position: relative;
  display: flex;
  align-items: center;
  justify-content: flex-end;
  width: 20px;
  height: 10px;
  padding: 0;
  border: 0;
  border-radius: 4px;
  background: transparent;
  cursor: pointer;
  flex-shrink: 0;
}

.pm-studio-minimap.compact .pm-studio-minimap-dash-btn {
  width: 16px;
  height: 9px;
}

.pm-studio-minimap-dash-btn:focus-visible {
  outline: 1.5px solid var(--dsw-alias-state-business-primary, var(--pm-mm-accent));
  outline-offset: 0;
}

.pm-studio-minimap-dash {
  display: block;
  width: 10px;
  height: 2px;
  border-radius: 2px;
  background: color-mix(in srgb, var(--dsw-alias-label-secondary, var(--pm-mm-text-secondary)) 36%, transparent);
  transition: width 0.13s ease, background-color 0.13s ease, opacity 0.13s ease;
}

.pm-studio-minimap.compact .pm-studio-minimap-dash {
  width: 8px;
}

.pm-studio-minimap-dash-btn.segment .pm-studio-minimap-dash {
  width: 7px;
  background: var(--pm-mm-warn);
  opacity: 0.85;
}

.pm-studio-minimap-dash-btn.tone-ok .pm-studio-minimap-dash {
  width: 9px;
  background: var(--pm-mm-ok);
  opacity: 0.92;
}

.pm-studio-minimap-dash-btn.tone-err .pm-studio-minimap-dash {
  width: 11px;
  background: var(--pm-mm-err);
  opacity: 0.96;
}

.pm-studio-minimap-dash-btn.tone-info .pm-studio-minimap-dash {
  width: 8px;
  background: var(--pm-mm-info);
  opacity: 0.9;
}

.pm-studio-minimap.compact .pm-studio-minimap-dash-btn.tone-err .pm-studio-minimap-dash {
  width: 9px;
}

.pm-studio-minimap-dash-btn.hovered .pm-studio-minimap-dash,
.pm-studio-minimap-dash-btn:hover .pm-studio-minimap-dash {
  width: 14px;
  background: var(--dsw-alias-label-secondary, var(--pm-mm-text-secondary));
  opacity: 1;
}

.pm-studio-minimap.compact .pm-studio-minimap-dash-btn.hovered .pm-studio-minimap-dash,
.pm-studio-minimap.compact .pm-studio-minimap-dash-btn:hover .pm-studio-minimap-dash {
  width: 11px;
}

.pm-studio-minimap-dash-btn.active .pm-studio-minimap-dash {
  width: 16px;
  height: 2.5px;
  background: var(--dsw-alias-state-business-primary, var(--pm-mm-accent));
  opacity: 1;
}

.pm-studio-minimap.compact .pm-studio-minimap-dash-btn.active .pm-studio-minimap-dash {
  width: 13px;
}

.pm-studio-minimap-pop {
  position: absolute;
  right: calc(100% + 6px);
  top: 50%;
  transform: translateY(-50%);
  max-width: calc(100vw - 40px);
  display: flex;
  flex-direction: column;
  overflow: hidden;
  border-radius: 12px;
  border: 1px solid var(--dsw-alias-border-l2, var(--pm-mm-border));
  background: var(--dsw-alias-bg-layer-1, var(--pm-mm-surface));
  color: var(--dsw-alias-label-primary, var(--pm-mm-text-primary));
  box-shadow: var(--pm-mm-shadow);
  z-index: 14;
}

.pm-studio-minimap-pop-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 9px 12px 8px;
  background: color-mix(in srgb, var(--dsw-specific-sidebar-fill, var(--pm-mm-head-bg)) 82%, var(--dsw-alias-bg-layer-1, var(--pm-mm-surface)));
  border-bottom: 1px solid color-mix(in srgb, var(--dsw-alias-border-l2, var(--pm-mm-border)) 68%, transparent);
  flex-shrink: 0;
}

.pm-studio-minimap-pop-title {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 11.5px;
  font-weight: 600;
  letter-spacing: 0.01em;
  color: var(--dsw-alias-label-primary, var(--pm-mm-text-primary));
  min-width: 0;
}

.pm-studio-minimap-pop-title svg {
  color: var(--dsw-alias-label-secondary, var(--pm-mm-text-secondary));
}

.pm-studio-minimap-pop-count {
  font-size: 10.5px;
  font-weight: 500;
  font-variant-numeric: tabular-nums;
  line-height: 1.3;
  padding: 1px 7px;
  border-radius: 999px;
  background: var(--dsw-alias-interactive-bg-hover, var(--pm-mm-hover));
  color: var(--dsw-alias-label-secondary, var(--pm-mm-text-secondary));
  flex-shrink: 0;
}

.pm-studio-minimap-pop-list {
  position: relative;
  display: flex;
  flex-direction: column;
  gap: 3px;
  padding: 6px 6px 8px;
  overflow-y: auto;
  overflow-x: hidden;
  overscroll-behavior: contain;
  --dsh-scrollbar-thumb: var(--dsw-alias-scrollbar-bg-l2, var(--pm-mm-scroll-thumb));
  --dsh-scrollbar-thumb-hover: var(--dsw-alias-scrollbar-hover-l2, var(--pm-mm-scroll-thumb-hover));
}

@supports not selector(::-webkit-scrollbar) {
  .pm-studio-minimap-pop-list {
    scrollbar-width: thin;
    scrollbar-color: var(--dsw-alias-scrollbar-bg-l2, var(--pm-mm-scroll-thumb)) transparent;
  }
}

.pm-studio-minimap-pop-list::-webkit-scrollbar {
  width: 5px;
}

.pm-studio-minimap-pop-list::-webkit-scrollbar-track {
  background: transparent;
  margin: 4px 0;
}

.pm-studio-minimap-pop-list::-webkit-scrollbar-thumb {
  border-radius: 999px;
  background: var(--dsw-alias-scrollbar-bg-l2, var(--pm-mm-scroll-thumb));
}

.pm-studio-minimap-pop-list::-webkit-scrollbar-thumb:hover {
  background: var(--dsw-alias-scrollbar-hover-l2, var(--pm-mm-scroll-thumb-hover));
}

.pm-studio-minimap-item {
  position: relative;
  display: flex;
  flex-direction: column;
  gap: 3px;
  width: 100%;
  min-width: 0;
  box-sizing: border-box;
  border: 1px solid transparent;
  background: transparent;
  color: var(--dsw-alias-label-primary, var(--pm-mm-text-primary));
  text-align: left;
  padding: 7px 10px 7px 11px;
  border-radius: 8px;
  cursor: pointer;
  transition: background-color 0.13s ease, border-color 0.13s ease;
}

.pm-studio-minimap-item::after {
  content: '';
  position: absolute;
  left: 10px;
  right: 10px;
  bottom: -2px;
  height: 1px;
  background: var(--dsw-alias-border-l1, var(--pm-mm-divider));
  pointer-events: none;
}

.pm-studio-minimap-item:last-child::after,
.pm-studio-minimap-item:hover::after,
.pm-studio-minimap-item.hovered::after,
.pm-studio-minimap-item.active::after {
  opacity: 0;
}

.pm-studio-minimap-item:hover,
.pm-studio-minimap-item.hovered {
  background: var(--dsw-alias-interactive-bg-hover, var(--pm-mm-hover));
}

.pm-studio-minimap-item:focus-visible {
  outline: 2px solid var(--dsw-alias-state-business-primary, var(--pm-mm-accent));
  outline-offset: -1px;
}

.pm-studio-minimap-item.active {
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary, var(--pm-mm-accent)) 11%, transparent);
  border-color: color-mix(in srgb, var(--dsw-alias-state-business-primary, var(--pm-mm-accent)) 28%, transparent);
}

.pm-studio-minimap-item.active:hover,
.pm-studio-minimap-item.active.hovered {
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary, var(--pm-mm-accent)) 15%, transparent);
}

.pm-studio-minimap-item.active::before {
  content: '';
  position: absolute;
  left: 3px;
  top: 7px;
  bottom: 7px;
  width: 3px;
  border-radius: 999px;
  background: var(--dsw-alias-state-business-primary, var(--pm-mm-accent));
}

.pm-studio-minimap-item-meta {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-width: 0;
  font-size: 10.5px;
  line-height: 1.25;
  color: var(--dsw-alias-label-secondary, var(--pm-mm-text-secondary));
}

.pm-studio-minimap-item-badge {
  display: inline-flex;
  align-items: center;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  color: var(--dsw-alias-state-business-primary, var(--pm-mm-accent));
  flex-shrink: 0;
}

.pm-studio-minimap-item.active .pm-studio-minimap-item-badge {
  padding: 0 5px;
  border-radius: 4px;
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary, var(--pm-mm-accent)) 14%, transparent);
}

.pm-studio-minimap-item.segment .pm-studio-minimap-item-badge {
  color: var(--pm-mm-warn);
}

.pm-studio-minimap-item.segment.active .pm-studio-minimap-item-badge {
  background: color-mix(in srgb, var(--pm-mm-warn) 14%, transparent);
}

.pm-studio-minimap-item.tone-ok .pm-studio-minimap-item-badge {
  color: var(--pm-mm-ok);
}

.pm-studio-minimap-item.tone-ok.active .pm-studio-minimap-item-badge {
  background: color-mix(in srgb, var(--pm-mm-ok) 14%, transparent);
}

.pm-studio-minimap-item.tone-err .pm-studio-minimap-item-badge {
  color: var(--pm-mm-err);
}

.pm-studio-minimap-item.tone-err.active .pm-studio-minimap-item-badge {
  background: color-mix(in srgb, var(--pm-mm-err) 14%, transparent);
}

.pm-studio-minimap-item.tone-info .pm-studio-minimap-item-badge {
  color: var(--pm-mm-info);
}

.pm-studio-minimap-item.tone-info.active .pm-studio-minimap-item-badge {
  background: color-mix(in srgb, var(--pm-mm-info) 14%, transparent);
}

.pm-studio-minimap-item-date {
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  color: var(--dsw-alias-label-secondary, var(--pm-mm-text-secondary));
}

.pm-studio-minimap-item-text {
  font-size: 12px;
  font-weight: 500;
  line-height: 1.4;
  color: var(--dsw-alias-label-primary, var(--pm-mm-text-primary));
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
  overflow: hidden;
  text-overflow: ellipsis;
  word-break: break-word;
  overflow-wrap: anywhere;
}

.pm-studio-minimap-item-sub {
  font-size: 11px;
  line-height: 1.35;
  color: var(--dsw-alias-label-secondary, var(--pm-mm-text-secondary));
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.pm-studio-merge-card {
  margin-top: 8px;
  padding: 10px 12px;
  border-radius: 9px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(255, 255, 255, 0.14));
  background: var(--dsw-alias-bg-layer-2, #24252c);
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.pm-studio-merge-progress {
  display: flex;
  align-items: center;
  gap: 7px;
  font-size: 11px;
  line-height: 1.4;
  color: var(--dsw-alias-label-secondary, #b8b8c0);
}

.pm-studio-merge-conflict-hint {
  font-size: 11px;
  line-height: 1.5;
  color: var(--dsw-alias-state-warn-primary, #facc15);
  opacity: 0.9;
}

.pm-studio-merge-spinner {
  width: 11px;
  height: 11px;
  flex: 0 0 11px;
  border-radius: 50%;
  border: 1.5px solid rgba(147, 197, 253, 0.35);
  border-top-color: #93c5fd;
  animation: pm-studio-merge-spin 0.8s linear infinite;
}

@keyframes pm-studio-merge-spin {
  to {
    transform: rotate(360deg);
  }
}

@media (prefers-reduced-motion: reduce) {
  .pm-studio-merge-spinner {
    animation: none;
    opacity: 0.8;
  }
}

.pm-studio-btn:disabled {
  opacity: 0.55;
  cursor: default;
  pointer-events: none;
}

.pm-studio-btn.is-loading {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  opacity: 0.65;
  cursor: progress;
  pointer-events: none;
}

.pm-studio-merge-sticky {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 7px 12px;
  border-top: 1px solid var(--dsw-alias-border-l1, rgba(255, 255, 255, 0.1));
  background: var(--dsw-alias-bg-layer-1, #20222a);
  font-size: 12px;
}

.pm-studio-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  height: 28px;
  padding: 0 10px;
  border-radius: 7px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(255, 255, 255, 0.14));
  background: var(--dsw-alias-bg-layer-1, #24242a);
  color: var(--dsw-alias-label-primary, #ececec);
  font-size: 12px;
  cursor: pointer;
  white-space: nowrap;
}

.pm-studio-btn:hover {
  background: var(--dsw-alias-bg-layer-2, #2e2e36);
}

.pm-studio-btn.primary {
  background: rgba(78, 142, 247, 0.16);
  border-color: rgba(78, 142, 247, 0.48);
  color: #93c5fd;
  font-weight: 500;
}

.pm-studio-btn.primary:hover {
  background: rgba(78, 142, 247, 0.26);
  border-color: rgba(78, 142, 247, 0.72);
  color: #dbeafe;
}

.pm-studio-btn.sm {
  height: 24px;
  padding: 0 8px;
  font-size: 11.5px;
  border-radius: 6px;
}

.pm-studio-board {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  padding: 16px 18px 24px;
  display: flex;
  flex-direction: column;
  gap: 18px;
}

.pm-studio-board-inner {
  width: 100%;
  max-width: 860px;
  margin: 0 auto;
  display: flex;
  flex-direction: column;
  gap: 18px;
}

.pm-studio-sec {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
}

.pm-studio-sec-head,
.pm-studio-sec-hd {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 3px 2px;
  border-radius: 6px;
  cursor: pointer;
  user-select: none;
}

.pm-studio-sec-body {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
}

.pm-studio-sec-title {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  font-weight: 600;
  color: var(--dsw-alias-label-secondary, #a4a4b0);
  transition: color 0.12s ease;
}

.pm-studio-sec-head:hover .pm-studio-sec-title,
.pm-studio-sec-hd:hover .pm-studio-sec-title {
  color: var(--dsw-alias-label-primary, #ececec);
}

/* Status tab compact paginated record tables */
.pm-studio-tbl-card {
  width: 100%;
  min-width: 0;
  border-radius: 10px;
  border: 1px solid var(--dsw-alias-border-l1, rgba(128, 138, 158, 0.2));
  background: var(--dsw-alias-bg-base, #171717);
  overflow: hidden;
  container-type: inline-size;
}

.pm-studio-tbl-toolbar {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  padding: 9px 12px;
  border-bottom: 1px solid var(--dsw-alias-border-l1, rgba(128, 138, 158, 0.16));
  background: var(--dsw-alias-bg-base, #171717);
}

.pm-studio-tbl-search-box {
  flex: 1 1 180px;
  max-width: 280px;
  min-width: 0;
  height: 28px;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 0 8px;
  border-radius: 6px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(128, 138, 158, 0.28));
  background: var(--dsw-alias-bg-layer-1, rgba(128, 138, 158, 0.06));
  color: var(--dsw-alias-label-secondary, #8f96a6);
  transition: border-color 0.14s ease, box-shadow 0.14s ease;
}

.pm-studio-tbl-search-box:focus-within {
  border-color: var(--dsw-alias-state-business-primary, #4e8ef7);
  box-shadow: 0 0 0 2px color-mix(in srgb, var(--dsw-alias-state-business-primary, #4e8ef7) 18%, transparent);
}

.pm-studio-tbl-search-input {
  flex: 1 1 auto;
  min-width: 0;
  width: 100%;
  height: 100%;
  border: none;
  outline: none;
  background: transparent;
  color: var(--dsw-alias-label-primary, #ececec);
  font-family: var(--dsw-font-sans, inherit);
  font-size: 12px;
  line-height: 1.4;
}

.pm-studio-tbl-search-input::placeholder {
  color: var(--dsw-alias-label-secondary, #8f96a6);
  opacity: 0.78;
}

.pm-studio-tbl-search-clear {
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 18px;
  height: 18px;
  padding: 0;
  border: none;
  border-radius: 4px;
  background: transparent;
  color: var(--dsw-alias-label-secondary, #8f96a6);
  cursor: pointer;
}

.pm-studio-tbl-search-clear:hover {
  background: var(--dsw-alias-interactive-bg-hover, rgba(128, 138, 158, 0.14));
  color: var(--dsw-alias-label-primary, #ececec);
}

.pm-studio-tbl-tool-btn {
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  height: 28px;
  padding: 0 10px;
  border-radius: 6px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(128, 138, 158, 0.24));
  background: var(--dsw-alias-bg-layer-1, rgba(128, 138, 158, 0.06));
  color: var(--dsw-alias-label-primary, #ececec);
  font-family: var(--dsw-font-sans, inherit);
  font-size: 12px;
  font-weight: 500;
  white-space: nowrap;
  cursor: pointer;
  transition: background-color 0.14s ease, border-color 0.14s ease;
}

.pm-studio-tbl-tool-btn:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover, var(--dsw-alias-bg-layer-2, rgba(128, 138, 158, 0.14)));
}

.pm-studio-tbl-tool-btn:disabled {
  opacity: 0.48;
  cursor: default;
}

.pm-studio-tbl-tool-btn:focus-visible,
.pm-studio-tbl-act-btn:focus-visible,
.pm-studio-pg-btn:focus-visible {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary, #4e8ef7));
  outline-offset: 1px;
}

.pm-studio-tbl-toolbar-hint {
  margin-left: auto;
  font-size: 11.5px;
  color: var(--dsw-alias-label-secondary, #8f96a6);
  white-space: nowrap;
}

.pm-studio-tbl-wrap {
  width: 100%;
  min-width: 0;
  overflow: hidden;
}

.pm-studio-tbl {
  width: 100%;
  border-collapse: collapse;
  table-layout: fixed;
  font-family: var(--dsw-font-sans, inherit);
  font-size: 12.5px;
  line-height: 1.45;
  color: var(--dsw-alias-label-primary, #ececec);
}

.pm-studio-tbl thead th {
  padding: 8px 10px;
  background: var(--dsw-alias-bg-layer-1, rgba(128, 138, 158, 0.08));
  border-bottom: 1px solid var(--dsw-alias-border-l1, rgba(128, 138, 158, 0.2));
  color: var(--dsw-alias-label-secondary, #9ca3af);
  font-size: 12px;
  font-weight: 600;
  text-align: left;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.pm-studio-tbl tbody td {
  padding: 8px 10px;
  border-bottom: 1px solid var(--dsw-alias-border-l1, rgba(128, 138, 158, 0.14));
  vertical-align: middle;
  min-width: 0;
}

.pm-studio-tbl tbody tr:last-child td {
  border-bottom: none;
}

.pm-studio-tbl tbody tr:not(.pm-studio-tbl-empty-row) {
  transition: background-color 0.12s ease;
}

.pm-studio-tbl tbody tr:not(.pm-studio-tbl-empty-row):hover {
  background: var(--dsw-alias-interactive-bg-hover, color-mix(in srgb, var(--dsw-alias-label-primary, #ececec) 5%, transparent));
}

.pm-studio-tbl .col-idx {
  width: 44px;
  text-align: center;
  font-variant-numeric: tabular-nums;
  color: var(--dsw-alias-label-secondary, #8f96a6);
  font-size: 12px;
}

.pm-studio-tbl thead th.col-idx {
  text-align: center;
}

.pm-studio-tbl.history-tbl .col-period {
  width: 34%;
}

.pm-studio-tbl.history-tbl .col-summary {
  width: auto;
}

.pm-studio-tbl.history-tbl .col-action {
  width: 96px;
  text-align: right;
}

.pm-studio-tbl.archive-tbl .col-title {
  width: auto;
}

.pm-studio-tbl.archive-tbl .col-reason {
  width: 112px;
}

.pm-studio-tbl.archive-tbl .col-action {
  width: 88px;
  text-align: right;
}

.pm-studio-tbl thead th.col-action {
  text-align: right;
}

.pm-studio-tbl-cell-primary {
  display: block;
  width: 100%;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 12.5px;
  font-weight: 500;
  color: var(--dsw-alias-label-primary, #ececec);
}

.pm-studio-tbl-cell-secondary {
  display: block;
  width: 100%;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 12px;
  color: var(--dsw-alias-label-secondary, #8f96a6);
}

/* History segment row: period range + snapshot mini tag */
.pm-studio-tbl-cell-sub {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px 8px;
  margin-top: 3px;
  min-width: 0;
}

.pm-studio-tbl-cell-sub-time {
  font-size: 11px;
  color: var(--dsw-alias-label-secondary, #8f96a6);
  white-space: nowrap;
}

.pm-studio-tbl-mini-tag {
  display: inline-flex;
  align-items: center;
  padding: 1px 6px;
  border-radius: 5px;
  border: 1px solid var(--dsw-alias-border-l1, rgba(128, 138, 158, 0.2));
  background: var(--dsw-alias-bg-layer-1, rgba(128, 138, 158, 0.06));
  font-size: 10.5px;
  line-height: 1.45;
  color: var(--dsw-alias-label-secondary, #8f96a6);
  white-space: nowrap;
}

.pm-studio-tbl-mini-tag.tone-warn {
  border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #d97706) 34%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #d97706) 14%, var(--dsw-alias-bg-base, transparent));
  color: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #d97706) 62%, var(--dsw-alias-label-primary, #ececec));
}

.pm-studio-tbl-mini-tag.tone-empty {
  border-style: dashed;
}

.pm-studio-tbl-pill {
  display: inline-flex;
  align-items: center;
  max-width: 100%;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 500;
  line-height: 1.35;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  vertical-align: middle;
}

.pm-studio-tbl-pill.tone-success {
  background: color-mix(in srgb, var(--dsw-alias-state-success-primary, #059669) 14%, var(--dsw-alias-bg-base, transparent));
  border: 1px solid color-mix(in srgb, var(--dsw-alias-state-success-primary, #059669) 28%, transparent);
  color: color-mix(in srgb, var(--dsw-alias-state-success-primary, #059669) 68%, var(--dsw-alias-label-primary, #ececec));
}

.pm-studio-tbl-pill.tone-info {
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary, #2563eb) 14%, var(--dsw-alias-bg-base, transparent));
  border: 1px solid color-mix(in srgb, var(--dsw-alias-state-business-primary, #2563eb) 28%, transparent);
  color: color-mix(in srgb, var(--dsw-alias-state-business-primary, #2563eb) 70%, var(--dsw-alias-label-primary, #ececec));
}

.pm-studio-tbl-pill.tone-warn {
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #d97706) 14%, var(--dsw-alias-bg-base, transparent));
  border: 1px solid color-mix(in srgb, var(--dsw-alias-state-warn-primary, #d97706) 28%, transparent);
  color: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #d97706) 60%, var(--dsw-alias-label-primary, #ececec));
}

.pm-studio-tbl-pill.tone-neutral {
  background: var(--dsw-alias-bg-layer-2, rgba(128, 138, 158, 0.14));
  border: 1px solid var(--dsw-alias-border-l1, rgba(128, 138, 158, 0.2));
  color: var(--dsw-alias-label-secondary, #8f96a6);
}

.pm-studio-tbl-act-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  height: 25px;
  padding: 0 8px;
  border-radius: 6px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(128, 138, 158, 0.24));
  background: var(--dsw-alias-bg-layer-1, rgba(128, 138, 158, 0.06));
  color: var(--dsw-alias-label-primary, #ececec);
  font-family: var(--dsw-font-sans, inherit);
  font-size: 12px;
  font-weight: 500;
  white-space: nowrap;
  cursor: pointer;
  transition: background-color 0.14s ease, border-color 0.14s ease, color 0.14s ease;
}

.pm-studio-tbl-act-btn:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover, var(--dsw-alias-bg-layer-2, rgba(128, 138, 158, 0.14)));
  border-color: color-mix(in srgb, var(--dsw-alias-state-business-primary, #4e8ef7) 42%, var(--dsw-alias-border-l2, transparent));
}

.pm-studio-tbl-act-btn:disabled {
  opacity: 0.52;
  cursor: default;
}

.pm-studio-tbl-act-btn.is-loading {
  cursor: progress;
}

.pm-studio-tbl-empty-row td {
  padding: 18px 12px;
  text-align: center;
}

.pm-studio-tbl-empty-inline {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-wrap: wrap;
  gap: 8px;
  font-size: 12px;
  color: var(--dsw-alias-label-secondary, #8f96a6);
}

.pm-studio-tbl-empty-box {
  padding: 14px 12px;
  font-size: 12px;
  line-height: 1.5;
  color: var(--dsw-alias-label-secondary, #8f96a6);
}

.pm-studio-tbl-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px;
  padding: 8px 12px;
  background: var(--dsw-alias-bg-layer-1, rgba(128, 138, 158, 0.05));
  border-top: 1px solid var(--dsw-alias-border-l1, rgba(128, 138, 158, 0.16));
}

.pm-studio-tbl-page-info {
  font-size: 12px;
  color: var(--dsw-alias-label-secondary, #8f96a6);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.pm-studio-tbl-pager {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex-wrap: nowrap;
}

.pm-studio-pg-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 3px;
  height: 26px;
  min-width: 26px;
  padding: 0 7px;
  border-radius: 6px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(128, 138, 158, 0.24));
  background: var(--dsw-alias-bg-base, #171717);
  color: var(--dsw-alias-label-primary, #ececec);
  font-family: var(--dsw-font-sans, inherit);
  font-size: 12px;
  font-weight: 500;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  cursor: pointer;
  transition: background-color 0.12s ease, border-color 0.12s ease, color 0.12s ease;
}

.pm-studio-pg-btn.nav {
  padding: 0 8px;
}

.pm-studio-pg-btn:hover:not(:disabled):not(.active) {
  background: var(--dsw-alias-interactive-bg-hover, var(--dsw-alias-bg-layer-2, rgba(128, 138, 158, 0.14)));
  border-color: color-mix(in srgb, var(--dsw-alias-state-business-primary, #4e8ef7) 38%, var(--dsw-alias-border-l2, transparent));
}

.pm-studio-pg-btn:disabled {
  opacity: 0.42;
  cursor: default;
}

.pm-studio-pg-btn.num.active {
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary, #2563eb) 52%, #13316b);
  border-color: color-mix(in srgb, var(--dsw-alias-state-business-primary, #2563eb) 52%, #13316b);
  color: #ffffff;
  font-weight: 600;
}

.pm-studio-pg-ellipsis {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 18px;
  height: 26px;
  font-size: 12px;
  color: var(--dsw-alias-label-secondary, #8f96a6);
  user-select: none;
}

@container (max-width: 520px) {
  .pm-studio-tbl-toolbar {
    padding: 8px 10px;
    gap: 6px;
  }
  .pm-studio-tbl-search-box {
    max-width: none;
    flex: 1 1 150px;
  }
  .pm-studio-tbl-toolbar-hint {
    display: none;
  }
  .pm-studio-tbl thead th {
    padding: 7px 6px;
    font-size: 11.5px;
  }
  .pm-studio-tbl tbody td {
    padding: 7px 6px;
  }
  .pm-studio-tbl .col-idx {
    width: 38px;
    padding-left: 4px;
    padding-right: 4px;
  }
  .pm-studio-tbl.archive-tbl .col-reason {
    width: 86px;
  }
  .pm-studio-tbl.archive-tbl .col-action {
    width: 72px;
  }
  .pm-studio-tbl.history-tbl .col-period {
    width: 34%;
  }
  .pm-studio-tbl.history-tbl .col-action {
    width: 84px;
  }
  .pm-studio-tbl-act-btn {
    padding: 0 6px;
    font-size: 11.5px;
  }
  .pm-studio-tbl-pill {
    padding: 2px 6px;
    font-size: 10.5px;
  }
  .pm-studio-tbl-footer {
    padding: 7px 10px;
  }
}

@container (max-width: 440px) {
  .pm-studio-pg-nav-label {
    display: none;
  }
  .pm-studio-pg-btn.nav {
    padding: 0 6px;
  }
  .pm-studio-pg-btn {
    min-width: 24px;
    height: 24px;
    padding: 0 5px;
    font-size: 11.5px;
  }
  .pm-studio-tbl-page-info {
    font-size: 11.5px;
  }
}

.pm-studio-sec-badge {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 10.5px;
  font-weight: 500;
  color: var(--dsw-alias-label-secondary, #828290);
  background: var(--dsw-alias-bg-layer-1, #23232a);
  border: 1px solid var(--dsw-alias-border-l1, rgba(255, 255, 255, 0.08));
  border-radius: 999px;
  padding: 1px 7px;
  line-height: 1.45;
}

.pm-studio-sec-hint {
  flex-shrink: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 11px;
  color: var(--dsw-alias-label-secondary, #8f96a6);
}

.pm-studio-sec-right {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}

.pm-studio-inbox-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.pm-studio-inbox-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 10px;
  border-radius: 8px;
  background: rgba(31, 30, 26, 0.9);
  border: 1px solid rgba(250, 204, 21, 0.24);
  min-width: 0;
}

.pm-studio-inbox-text {
  font-size: 12.2px;
  color: var(--dsw-alias-label-primary, #ece8dc);
  line-height: 1.45;
}

.pm-studio-inbox-meta {
  font-size: 10.5px;
  color: var(--dsw-alias-label-secondary, #8c8676);
}

.pm-studio-file-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 7px 10px;
  border-radius: 8px;
  background: var(--dsw-alias-bg-layer-1, #1d1d22);
  border: 1px solid var(--dsw-alias-border-l1, rgba(255, 255, 255, 0.09));
  cursor: pointer;
  transition: border-color 0.12s ease, background 0.12s ease;
}

.pm-studio-file-row:hover {
  border-color: var(--dsw-alias-border-l2, rgba(255, 255, 255, 0.18));
  background: var(--dsw-alias-bg-layer-2, #23232a);
}

.pm-studio-file-left {
  display: flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
  flex: 1;
}

.pm-studio-file-name {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 11.8px;
  font-weight: 500;
  color: var(--dsw-alias-label-primary, #e4e4ec);
  flex-shrink: 0;
}

.pm-studio-file-path {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 10.5px;
  color: var(--dsw-alias-label-secondary, #747484);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.pm-studio-repo-grid {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.pm-studio-repo-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 5px 8px;
  border-radius: 7px;
  background: var(--dsw-alias-bg-layer-1, #1e1e23);
  border: 1px solid var(--dsw-alias-border-l1, rgba(255, 255, 255, 0.1));
  color: var(--dsw-alias-label-primary, #d4d4dc);
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 11.2px;
  cursor: pointer;
  transition: border-color 0.12s ease, background 0.12s ease;
}

.pm-studio-repo-pill:hover,
.pm-studio-repo-pill.active {
  border-color: rgba(78, 142, 247, 0.45);
  background: var(--dsw-alias-bg-layer-2, #25252d);
  color: var(--dsw-alias-label-primary, #ffffff);
}

.pm-studio-repo-rm {
  border: none;
  background: transparent;
  color: var(--dsw-alias-label-secondary, #6a6a78);
  padding: 0 1px;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
}

.pm-studio-repo-rm:hover {
  color: var(--dsw-alias-state-error-primary, #f87171);
}

.pm-studio-repo-preview {
  padding: 8px 10px;
  border-radius: 8px;
  background: var(--dsw-alias-bg-layer-1, #18181d);
  border: 1px solid var(--dsw-alias-border-l1, rgba(255, 255, 255, 0.09));
  font-size: 11.5px;
  color: var(--dsw-alias-label-secondary, #a4a4b2);
  line-height: 1.55;
  white-space: pre-wrap;
}

.pm-studio-recovery-panel {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px 10px;
  border-radius: 8px;
  background: rgba(23, 25, 34, 0.92);
  border: 1px solid rgba(91, 141, 239, 0.34);
}

.pm-studio-recovery-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 7px 10px;
  border-radius: 8px;
  background: rgba(30, 33, 45, 0.92);
  border: 1px solid rgba(91, 141, 239, 0.32);
}

.pm-studio-match-tag {
  font-size: 10px;
  color: #6ee7b7;
  background: rgba(52, 211, 153, 0.14);
  padding: 1px 6px;
  border-radius: 4px;
}

.pm-studio-pref-label-col {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.pm-studio-pref-desc {
  font-size: 10.5px;
  color: var(--dsw-alias-label-secondary, #828292);
  line-height: 1.35;
}

.pm-studio-workdays {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
}

.pm-studio-workday-pill {
  width: 26px;
  height: 24px;
  border-radius: 6px;
  border: 1px solid var(--dsw-alias-border-l1, rgba(255, 255, 255, 0.12));
  background: var(--dsw-alias-bg-base, #141418);
  color: var(--dsw-alias-label-secondary, #828292);
  font-size: 11px;
  font-weight: 500;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  transition: all 0.12s ease;
}

.pm-studio-workday-pill:hover {
  color: var(--dsw-alias-label-primary, #e4e4ee);
  border-color: rgba(91, 141, 239, 0.45);
}

.pm-studio-workday-pill.active {
  background: rgba(91, 141, 239, 0.22);
  border-color: rgba(91, 141, 239, 0.6);
  color: #dbeafe;
  font-weight: 600;
}

.pm-studio-workhours {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}

.pm-studio-workhours-sep {
  font-size: 11px;
  color: var(--dsw-alias-label-secondary, #828292);
}

.pm-studio-pref-schedule-note {
  padding: 6px 12px 8px;
  font-size: 11px;
  color: #93c5fd;
  background: rgba(91, 141, 239, 0.06);
  border-top: 1px dashed var(--dsw-alias-border-l1, rgba(255, 255, 255, 0.06));
}

.pm-studio-pref-list {
  background: var(--dsw-alias-bg-layer-1, #1c1c21);
  border: 1px solid var(--dsw-alias-border-l1, rgba(255, 255, 255, 0.08));
  border-radius: 9px;
  overflow: hidden;
}

.pm-studio-pref-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 8px 12px;
  border-bottom: 1px solid var(--dsw-alias-border-l1, rgba(255, 255, 255, 0.06));
}

.pm-studio-pref-row:last-child {
  border-bottom: none;
}

.pm-studio-pref-name {
  font-size: 12px;
  color: var(--dsw-alias-label-primary, #d8d8e2);
  font-weight: 500;
  white-space: nowrap;
}

.pm-studio-pb-seg {
  display: inline-flex;
  align-items: center;
  background: var(--dsw-alias-bg-base, #141418);
  border: 1px solid var(--dsw-alias-border-l1, rgba(255, 255, 255, 0.09));
  border-radius: 6px;
  padding: 2px;
  gap: 2px;
}

.pm-studio-pb-seg-btn {
  border: none;
  background: transparent;
  color: var(--dsw-alias-label-secondary, #828292);
  font-size: 11px;
  padding: 3px 8px;
  border-radius: 4px;
  cursor: pointer;
  outline: none;
  white-space: nowrap;
  transition: background 0.12s ease, color 0.12s ease;
}

.pm-studio-pb-seg-btn:hover {
  color: var(--dsw-alias-label-primary, #e0e0ea);
}

.pm-studio-pb-seg-btn.active {
  background: var(--dsw-alias-bg-layer-2, #2b2d3c);
  color: var(--dsw-alias-label-primary, #f2f2f8);
  font-weight: 600;
}

.pm-studio-override-tag {
  font-size: 10.5px;
  color: #93c5fd;
  background: rgba(91, 141, 239, 0.14);
  border: 1px solid rgba(91, 141, 239, 0.32);
  border-radius: 5px;
  padding: 1px 6px;
}

.pm-studio-default-tag {
  font-size: 10.5px;
  color: var(--dsw-alias-label-secondary, #787886);
}

.pm-studio-select {
  height: 24px;
  border-radius: 6px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(255, 255, 255, 0.12));
  background: var(--dsw-alias-bg-base, #16161b);
  color: var(--dsw-alias-label-primary, #d6d6e0);
  font-size: 11.2px;
  padding: 0 7px;
  cursor: pointer;
  outline: none;
}

.pm-studio-select:hover {
  border-color: var(--dsw-alias-border-l2, rgba(255, 255, 255, 0.24));
}

.pm-studio-select.stale {
  border-color: rgba(250, 204, 21, 0.55);
  color: #fde68a;
}

.pm-studio-num-wrap {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}

.pm-studio-num-input {
  width: 68px;
  height: 28px;
  border-radius: 6px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(255, 255, 255, 0.14));
  background: var(--dsw-alias-bg-base, #16161b);
  color: var(--dsw-alias-label-primary, #e4e4ec);
  font-size: 12px;
  font-weight: 500;
  text-align: center;
  padding: 0 8px;
  outline: none;
  font-variant-numeric: tabular-nums;
}

.pm-studio-num-input:hover {
  border-color: var(--dsw-alias-border-l2, rgba(255, 255, 255, 0.26));
}

.pm-studio-num-input:focus {
  border-color: var(--dsw-alias-state-business-primary, #4e8ef7);
}

.pm-studio-num-unit {
  font-size: 11.5px;
  color: var(--dsw-alias-label-secondary, #8c8c9c);
  white-space: nowrap;
}

.pm-studio-pref-row-model {
  flex-direction: column;
  align-items: stretch;
  gap: 8px;
}

.pm-studio-pref-model-main {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  min-width: 0;
}

.pm-studio-model-trigger {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  width: 100%;
  min-width: 0;
  padding: 6px 9px;
  border-radius: 7px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(255, 255, 255, 0.11));
  background: var(--dsw-alias-bg-base, #14151b);
  color: var(--dsw-alias-label-primary, #e4e5ef);
  cursor: pointer;
  outline: none;
  text-align: left;
  transition: border-color 0.12s ease, background 0.12s ease;
}

.pm-studio-model-trigger:hover,
.pm-studio-model-trigger.open {
  border-color: rgba(91, 141, 239, 0.5);
  background: var(--dsw-alias-bg-layer-2, #1b1d26);
}

.pm-studio-model-trigger.stale {
  border-color: rgba(250, 204, 21, 0.52);
}

.pm-studio-model-trigger-left {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
  flex: 1;
}

.pm-studio-model-trigger-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  flex-shrink: 0;
}

.pm-studio-model-trigger-name {
  font-size: 12px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary, #ececf4);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.pm-studio-model-trigger-provider {
  font-size: 10.5px;
  color: var(--dsw-alias-label-secondary, #7f8394);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  flex-shrink: 1;
}

.pm-studio-model-trigger-right {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}

.pm-studio-model-effort-pill {
  font-size: 10.5px;
  font-weight: 600;
  color: #93c5fd;
  background: rgba(78, 142, 247, 0.16);
  border: 1px solid rgba(78, 142, 247, 0.3);
  border-radius: 5px;
  padding: 1px 6px;
  white-space: nowrap;
}

.pm-studio-model-stale-pill {
  font-size: 10.5px;
  font-weight: 600;
  color: #fde68a;
  background: rgba(250, 204, 21, 0.14);
  border: 1px solid rgba(250, 204, 21, 0.35);
  border-radius: 5px;
  padding: 1px 6px;
  white-space: nowrap;
}

.pm-studio-mp-card {
  display: flex;
  flex-direction: column;
  width: 100%;
  min-width: 0;
  border-radius: 10px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(255, 255, 255, 0.11));
  background: var(--dsw-alias-bg-base, #15161b);
  overflow: hidden;
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.28);
}

.pm-studio-mp-search {
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 7px 10px;
  border-bottom: 1px solid var(--dsw-alias-border-l1, rgba(255, 255, 255, 0.08));
  background: var(--dsw-alias-bg-layer-1, #191a20);
}

.pm-studio-mp-search-input {
  flex: 1;
  min-width: 0;
  border: none;
  background: transparent;
  color: var(--dsw-alias-label-primary, #e4e5ef);
  font-size: 12px;
  outline: none;
  padding: 1px 0;
}

.pm-studio-mp-search-input::placeholder {
  color: var(--dsw-alias-label-secondary, #747889);
}

.pm-studio-mp-clear {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 18px;
  height: 18px;
  border: none;
  border-radius: 4px;
  background: transparent;
  cursor: pointer;
  padding: 0;
  flex-shrink: 0;
}

.pm-studio-mp-clear:hover {
  background: rgba(255, 255, 255, 0.08);
}

.pm-studio-mp-body {
  display: flex;
  min-height: 128px;
  max-height: 216px;
  min-width: 0;
}

.pm-studio-mp-rail {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 5px;
  width: 46px;
  flex-shrink: 0;
  padding: 7px 5px;
  border-right: 1px solid var(--dsw-alias-border-l1, rgba(255, 255, 255, 0.07));
  background: var(--dsw-alias-bg-base, #14151a);
  overflow-y: auto;
}

.pm-studio-mp-rail-btn {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 36px;
  height: 36px;
  border: none;
  border-radius: 9px;
  background: transparent;
  cursor: pointer;
  padding: 0;
  flex-shrink: 0;
  transition: background 0.12s ease;
}

.pm-studio-mp-rail-btn:hover {
  background: rgba(255, 255, 255, 0.06);
}

.pm-studio-mp-rail-btn.active {
  background: var(--dsw-alias-bg-layer-2, rgba(255, 255, 255, 0.09));
}

.pm-studio-mp-rail-dot {
  position: absolute;
  top: 4px;
  right: 4px;
  width: 5px;
  height: 5px;
  border-radius: 50%;
  background: #60a5fa;
  box-shadow: 0 0 6px rgba(96, 165, 250, 0.85);
}

.pm-studio-provider-mark {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  box-sizing: border-box;
  overflow: visible;
  vertical-align: middle;
  line-height: 1;
  background: transparent;
  box-shadow: none;
  color: var(--dsw-alias-label-primary, #cbd5e1);
}

.pm-studio-provider-mark--monogram {
  overflow: hidden;
  background: rgba(148, 163, 184, 0.16);
  box-shadow: inset 0 0 0 1px rgba(148, 163, 184, 0.14);
}

.pm-studio-provider-mark img {
  display: block;
  width: 92%;
  height: 92%;
  object-fit: contain;
  -webkit-user-drag: none;
}

body[data-ds-dark-theme] .pm-studio-provider-mark--dark-ink img {
  filter: invert(0.92) brightness(1.06);
}

body:not([data-ds-dark-theme]) .pm-studio-provider-mark--light-ink img {
  filter: invert(0.86);
}

.pm-studio-provider-mark .pm-studio-provider-mark-logo--dark {
  display: none;
}

.pm-studio-provider-mark .pm-studio-provider-mark-logo--light {
  display: block;
}

body[data-ds-dark-theme] .pm-studio-provider-mark .pm-studio-provider-mark-logo--dark {
  display: block;
}

body[data-ds-dark-theme] .pm-studio-provider-mark .pm-studio-provider-mark-logo--light {
  display: none;
}

.pm-studio-mp-monogram {
  font-weight: 700;
  letter-spacing: 0.01em;
}

.pm-studio-mp-list {
  flex: 1;
  min-width: 0;
  padding: 6px 8px 8px;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.pm-studio-mp-empty {
  font-size: 11.5px;
  color: var(--dsw-alias-label-secondary, #7d8194);
  padding: 20px 8px;
  text-align: center;
}

.pm-studio-mp-group {
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.pm-studio-mp-group-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 2px 6px 3px;
}

.pm-studio-mp-group-title {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex: 1;
  min-width: 0;
}

.pm-studio-mp-group-name {
  min-width: 0;
  font-size: 11px;
  font-weight: 600;
  color: var(--dsw-alias-label-secondary, #8d92a5);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.pm-studio-mp-group-count {
  font-size: 10.5px;
  color: var(--dsw-alias-label-secondary, #6f7486);
  flex-shrink: 0;
}

.pm-studio-mp-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  width: 100%;
  min-width: 0;
  padding: 6px 8px;
  border: 1px solid transparent;
  border-radius: 7px;
  background: transparent;
  color: var(--dsw-alias-label-primary, #d8d9e5);
  font-size: 12px;
  font-weight: 500;
  text-align: left;
  cursor: pointer;
  outline: none;
  transition: background 0.12s ease, border-color 0.12s ease;
}

.pm-studio-mp-item:hover {
  background: rgba(255, 255, 255, 0.05);
}

.pm-studio-mp-item.active {
  background: rgba(78, 142, 247, 0.15);
  border-color: rgba(78, 142, 247, 0.3);
  color: #f4f6ff;
  font-weight: 600;
}

.pm-studio-mp-item-name {
  min-width: 0;
  flex: 1;
  line-height: 1.35;
  word-break: break-word;
}

.pm-studio-mp-item-check {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}

.pm-studio-mp-effort {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 10px;
  border-top: 1px solid var(--dsw-alias-border-l1, rgba(255, 255, 255, 0.08));
  background: var(--dsw-alias-bg-layer-1, #181920);
}

.pm-studio-mp-effort-label {
  min-width: 44px;
  font-size: 11.5px;
  font-weight: 600;
  color: #7db3ff;
  white-space: nowrap;
  flex-shrink: 0;
}

.pm-studio-mp-slider-wrap {
  position: relative;
  flex: 1;
  height: 22px;
  border-radius: 999px;
  background: rgba(34, 41, 61, 0.9);
  border: 1px solid rgba(91, 141, 239, 0.25);
  overflow: hidden;
  display: flex;
  align-items: center;
}

.pm-studio-mp-slider-fill {
  position: absolute;
  left: 0;
  top: 0;
  bottom: 0;
  border-radius: 999px;
  background: linear-gradient(90deg, #3b6fd8 0%, #5b93ff 100%);
  box-shadow: 0 0 12px rgba(91, 147, 255, 0.4);
  pointer-events: none;
  transition: width 0.14s ease;
}

.pm-studio-mp-slider-ticks {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 0 12px;
  pointer-events: none;
}

.pm-studio-mp-slider-tick {
  width: 3px;
  height: 3px;
  border-radius: 50%;
  background: rgba(255, 255, 255, 0.25);
}

.pm-studio-mp-slider-tick.lit {
  background: rgba(255, 255, 255, 0.65);
}

.pm-studio-mp-slider-input {
  position: relative;
  z-index: 2;
  width: 100%;
  height: 100%;
  margin: 0;
  padding: 0 2px;
  background: transparent;
  appearance: none;
  -webkit-appearance: none;
  cursor: pointer;
  outline: none;
  box-sizing: border-box;
}

.pm-studio-mp-slider-input::-webkit-slider-thumb {
  -webkit-appearance: none;
  appearance: none;
  width: 16px;
  height: 16px;
  border-radius: 50%;
  background: #ffffff;
  border: none;
  box-shadow: 0 1px 5px rgba(0, 0, 0, 0.45);
  cursor: pointer;
}

.pm-studio-mp-slider-input::-moz-range-thumb {
  width: 16px;
  height: 16px;
  border-radius: 50%;
  background: #ffffff;
  border: none;
  box-shadow: 0 1px 5px rgba(0, 0, 0, 0.45);
  cursor: pointer;
}

.pm-studio-pref-stale-note {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 11px;
  color: #fde68a;
  line-height: 1.35;
}

.pm-studio-saved-tag {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  font-size: 10.5px;
  color: #6ee7b7;
  background: rgba(52, 211, 153, 0.14);
  border: 1px solid rgba(52, 211, 153, 0.3);
  border-radius: 5px;
  padding: 1px 6px;
  white-space: nowrap;
}

.pm-studio-editor {
  width: 100%;
  min-height: 120px;
  padding: 9px 10px;
  border-radius: 8px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(255, 255, 255, 0.14));
  background: var(--dsw-alias-bg-base, #141418);
  color: var(--dsw-alias-label-primary, #dcdce6);
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 11.5px;
  line-height: 1.55;
  resize: vertical;
  outline: none;
  box-sizing: border-box;
}

.pm-studio-editor:focus {
  border-color: var(--dsw-alias-state-business-primary, #4e8ef7);
}

/* Native DSH Settings Page (settings.section) */
.pm-settings-page {
  display: flex;
  flex-direction: column;
  gap: 18px;
  padding: 4px 2px 24px;
  color: var(--dsw-alias-label-primary, #e4e4ee);
  font-family: inherit;
}

.pm-settings-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
}

.pm-settings-title-wrap {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
}

.pm-settings-title {
  margin: 0;
  font-size: 18px;
  font-weight: 600;
  line-height: 1.3;
  color: var(--dsw-alias-label-primary, #e4e4ee);
}

.pm-settings-sub {
  margin: 0;
  font-size: 12.5px;
  line-height: 1.45;
  color: var(--dsw-alias-label-secondary, #8f8f9e);
}

.pm-settings-actions {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
}

.pm-settings-error {
  padding: 9px 12px;
  border-radius: 8px;
  border: 1px solid rgba(239, 68, 68, 0.35);
  background: rgba(239, 68, 68, 0.1);
  color: var(--dsw-alias-state-error-primary, #f87171);
  font-size: 12px;
}

.pm-settings-loading {
  padding: 20px 4px;
  font-size: 13px;
  color: var(--dsw-alias-label-secondary, #8f8f9e);
}

.pm-settings-groups {
  display: flex;
  flex-direction: column;
  gap: 20px;
}

.pm-settings-section {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.pm-settings-sec-hd {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 10px;
  padding: 0 2px;
}

.pm-settings-sec-title {
  font-size: 13px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary, #e4e4ee);
}

.pm-settings-sec-sub {
  font-size: 11.5px;
  color: var(--dsw-alias-label-secondary, #8f8f9e);
}

.pm-settings-card {
  background: var(--dsw-alias-bg-layer-1, rgba(255, 255, 255, 0.03));
  border: 1px solid var(--dsw-alias-border-l1, rgba(255, 255, 255, 0.1));
  border-radius: 12px;
  overflow: visible;
}

.pm-settings-row {
  padding: 12px 16px;
  gap: 16px;
}

.pm-settings-page .pm-studio-pref-name {
  font-size: 13px;
  font-weight: 500;
  color: var(--dsw-alias-label-primary, #e4e4ee);
}

.pm-settings-page .pm-studio-pref-desc {
  font-size: 11.5px;
  color: var(--dsw-alias-label-secondary, #8f8f9e);
}

.pm-settings-page .pm-studio-pref-schedule-note {
  padding: 9px 16px 11px;
  font-size: 12px;
  border-radius: 0 0 11px 11px;
  color: var(--dsw-alias-state-business-primary, #5e9fff);
  background: rgba(78, 142, 247, 0.08);
}

.pm-settings-page .pm-studio-workday-pill {
  background: var(--dsw-alias-bg-base, transparent);
  color: var(--dsw-alias-label-secondary, #8f8f9e);
  border-color: var(--dsw-alias-border-l1, rgba(128, 128, 140, 0.28));
}

.pm-settings-page .pm-studio-workday-pill.active {
  background: rgba(78, 142, 247, 0.18);
  border-color: var(--dsw-alias-state-business-primary, #4e8ef7);
  color: var(--dsw-alias-state-business-primary, #4e8ef7);
}

.pm-studio-model-inherit-note {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 5px 10px;
  border-radius: 7px;
  background: var(--dsw-alias-bg-base, rgba(255, 255, 255, 0.03));
  border: 1px dashed var(--dsw-alias-border-l1, rgba(255, 255, 255, 0.1));
  font-size: 11.5px;
  color: var(--dsw-alias-label-secondary, #9a9aa8);
}

.pm-studio-dlv-banner {
  padding: 8px 12px;
  border-bottom: 1px solid var(--dsw-alias-border-l1, rgba(255, 255, 255, 0.08));
  background: var(--dsw-alias-bg-layer-1, #1f222a);
  display: flex;
  flex-direction: column;
  gap: 6px;
  flex-shrink: 0;
}

.pm-studio-dlv-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.pm-studio-dlv-head-title {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 11.5px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary, #ececec);
  min-width: 0;
}

.pm-studio-dlv-count {
  padding: 1px 6px;
  border-radius: 999px;
  font-size: 10.5px;
  font-weight: 600;
  background: rgba(78, 142, 247, 0.18);
  color: var(--dsw-alias-state-business-primary, #7ab0ff);
}

.pm-studio-dlv-hint {
  font-size: 10.5px;
  font-weight: 400;
  color: var(--dsw-alias-label-secondary, #8f8f9e);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.pm-studio-dlv-list {
  display: flex;
  flex-direction: column;
  gap: 5px;
  max-height: 220px;
  overflow-y: auto;
}

.pm-studio-dlv-row {
  display: flex;
  align-items: center;
  gap: 6px;
  border-radius: 8px;
  border: 1px solid var(--dsw-alias-border-l1, rgba(255, 255, 255, 0.1));
  background: var(--dsw-alias-bg-layer-2, #24252c);
  padding: 2px 6px 2px 2px;
  transition: border-color 120ms ease, background 120ms ease;
}

.pm-studio-dlv-row:hover {
  border-color: var(--dsw-alias-state-business-primary, #4e8ef7);
  background: var(--dsw-alias-bg-layer-2, #292c36);
}

.pm-studio-dlv-row.is-loading {
  opacity: 0.78;
}

.pm-studio-dlv-main {
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 8px;
  border: none;
  background: transparent;
  color: inherit;
  text-align: left;
  cursor: pointer;
  border-radius: 6px;
}

.pm-studio-dlv-main:disabled {
  cursor: wait;
}

.pm-studio-dlv-icon {
  width: 26px;
  height: 26px;
  border-radius: 7px;
  background: var(--dsw-alias-bg-base, rgba(255, 255, 255, 0.05));
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}

.pm-studio-dlv-body {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
  flex: 1 1 auto;
}

.pm-studio-dlv-title-row {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.pm-studio-dlv-name {
  font-size: 12px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary, #f2f2f5);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.pm-studio-dlv-tag {
  font-size: 10px;
  font-weight: 600;
  padding: 1px 5px;
  border-radius: 4px;
  background: var(--dsw-alias-bg-base, rgba(255, 255, 255, 0.08));
  color: var(--dsw-alias-label-secondary, #a8a8b8);
  flex-shrink: 0;
}

.pm-studio-dlv-state {
  font-size: 10.5px;
  color: var(--dsw-alias-state-business-primary, #7ab0ff);
  flex-shrink: 0;
}

.pm-studio-dlv-state.ok {
  color: var(--dsw-alias-state-success-primary, #34d399);
}

.pm-studio-dlv-meta {
  font-size: 10.5px;
  color: var(--dsw-alias-label-secondary, #8e8e9d);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.pm-studio-dlv-actions {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  flex-shrink: 0;
}

.pm-studio-dlv-act-btn {
  width: 24px;
  height: 24px;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: var(--dsw-alias-label-secondary, #8e8e9d);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
}

.pm-studio-dlv-act-btn:hover {
  background: var(--dsw-alias-bg-base, rgba(255, 255, 255, 0.08));
  color: var(--dsw-alias-label-primary, #ececec);
}

.pm-studio-dlv-error {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 6px 8px;
  border-radius: 7px;
  border: 1px solid rgba(248, 113, 113, 0.35);
  background: rgba(248, 113, 113, 0.1);
  font-size: 11px;
  color: #fca5a5;
}

.pm-studio-dlv-error-msg {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
  flex: 1 1 auto;
}

.pm-studio-dlv-error-actions {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  flex-shrink: 0;
}

.pm-studio-dlv-notice {
  font-size: 11px;
  color: var(--dsw-alias-state-success-primary, #34d399);
  padding: 2px 4px;
}

.pm-studio-status-banner {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 6px 8px;
  padding: 6px 8px 6px 12px;
  min-width: 0;
  border-bottom: 1px solid color-mix(in srgb, var(--dsw-alias-state-warn-primary, #d97706) 28%, var(--dsw-alias-border-l2, transparent));
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #d97706) 10%, var(--dsw-alias-bg-layer-1, var(--dsw-alias-bg-base, transparent)));
  color: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #d97706) 72%, var(--dsw-alias-label-primary, currentColor));
  font-family: var(--dsw-font-sans, inherit);
  font-size: 11.5px;
  line-height: 1.4;
}

.pm-studio-status-banner-main {
  flex: 1 1 150px;
  min-width: 0;
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.pm-studio-status-banner-icon {
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--dsw-alias-state-warn-primary, #d97706);
}

.pm-studio-status-banner-icon.spinning svg,
.pm-studio-status-banner-reconnect-icon.spinning svg {
  animation: pm-studio-merge-spin 0.9s linear infinite;
}

.pm-studio-status-banner-text {
  min-width: 0;
  overflow-wrap: anywhere;
  word-break: break-word;
}

.pm-studio-status-banner-actions {
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  margin-left: auto;
}

.pm-studio-status-banner-reconnect {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 22px;
  padding: 0 8px;
  border-radius: 5px;
  border: 1px solid color-mix(in srgb, var(--dsw-alias-state-warn-primary, #d97706) 38%, var(--dsw-alias-border-l2, transparent));
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #d97706) 14%, var(--dsw-alias-bg-layer-1, transparent));
  color: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #d97706) 78%, var(--dsw-alias-label-primary, currentColor));
  font-family: var(--dsw-font-sans, inherit);
  font-size: 11px;
  font-weight: 500;
  line-height: 1;
  white-space: nowrap;
  cursor: pointer;
  transition: background 0.14s ease, border-color 0.14s ease, color 0.14s ease;
}

.pm-studio-status-banner-reconnect:hover:not(:disabled) {
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #d97706) 22%, var(--dsw-alias-bg-layer-1, transparent));
  border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #d97706) 54%, var(--dsw-alias-border-l2, transparent));
}

.pm-studio-status-banner-reconnect:active:not(:disabled) {
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #d97706) 28%, var(--dsw-alias-bg-layer-1, transparent));
}

.pm-studio-status-banner-reconnect:disabled {
  opacity: 0.7;
  cursor: default;
}

.pm-studio-status-banner-reconnect:focus-visible {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary, #4e8ef7));
  outline-offset: 1px;
}

.pm-studio-status-banner-reconnect-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
}

.pm-studio-status-banner-close {
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  padding: 0;
  border: 1px solid transparent;
  border-radius: 5px;
  background: transparent;
  color: var(--dsw-alias-label-secondary, #8f96a6);
  cursor: pointer;
  transition: background 0.14s ease, color 0.14s ease, border-color 0.14s ease;
}

.pm-studio-status-banner-close:hover {
  background: var(--dsw-alias-interactive-bg-hover, color-mix(in srgb, var(--dsw-alias-label-primary, #ececec) 10%, transparent));
  border-color: var(--dsw-alias-border-l2, transparent);
  color: var(--dsw-alias-label-primary, #ececec);
}

.pm-studio-status-banner-close:active {
  background: var(--dsw-alias-interactive-bg-active, color-mix(in srgb, var(--dsw-alias-label-primary, #ececec) 16%, transparent));
  color: var(--dsw-alias-label-primary, #ececec);
}

.pm-studio-status-banner-close:focus-visible {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary, #4e8ef7));
  outline-offset: 1px;
}

/* ============================================================================
 * Option B Redesign: Compact Fused Header, Notice Capsule Strip, Floating
 * Popovers, Structured Feedback Feed, History Readonly Drawer & Light Preview
 * ============================================================================ */

.pm-studio-right {
  position: relative;
}

.pm-studio-stream-wrap {
  position: relative;
}

.pm-studio-wb-head[data-pm-wb-head-compact="true"] {
  box-sizing: border-box;
  flex-direction: row;
  align-items: center;
  justify-content: flex-start;
  gap: 10px;
  height: 42px;
  padding: 0 12px;
}

.pm-studio-wb-head[data-pm-wb-head-compact="true"] .pm-studio-wb-top {
  flex: 0 1 auto;
  min-width: 0;
  overflow: hidden;
  height: 42px;
  padding: 0;
  justify-content: flex-start;
  gap: 8px;
}

.pm-studio-wb-head[data-pm-wb-head-compact="true"] .pm-studio-wb-tabs {
  flex: 0 0 auto;
  flex-shrink: 0;
  box-sizing: border-box;
  height: auto;
  min-height: 0;
  padding: 2px;
  gap: 2px;
  border-radius: 8px;
  background: var(--dsw-alias-bg-layer-1, rgba(128, 128, 140, 0.12));
  border: 1px solid var(--dsw-alias-border-l1, rgba(128, 128, 140, 0.16));
}

.pm-studio-wb-head[data-pm-wb-head-compact="true"] .pm-studio-tab {
  box-sizing: border-box;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  height: 22px;
  min-height: 0;
  margin: 0;
  padding: 0 9px;
  font-size: 11.5px;
  line-height: 1;
  border-radius: 6px;
  white-space: nowrap;
  flex-shrink: 0;
  transition: background 0.14s ease, color 0.14s ease;
}

.pm-studio-wb-head[data-pm-wb-head-compact="true"] .pm-studio-tab.active {
  background: var(--dsw-alias-bg-base, rgba(255, 255, 255, 0.12));
  color: var(--dsw-alias-label-primary, #ececec);
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.14);
}

.pm-studio-wb-head[data-pm-wb-head-compact="true"] .pm-studio-tab.active::after {
  display: none;
}

.pm-studio-notice-strip-anchor {
  position: relative;
  flex-shrink: 0;
  z-index: 30;
}

.pm-studio-notice-strip {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: nowrap;
  overflow-x: auto;
  overflow-y: hidden;
  height: 34px;
  padding: 0 12px;
  border-bottom: 1px solid var(--dsw-alias-border-l1, rgba(255, 255, 255, 0.08));
  background: var(--dsw-alias-bg-layer-1, rgba(128, 128, 140, 0.08));
  scrollbar-width: none;
}

.pm-studio-notice-strip::-webkit-scrollbar {
  display: none;
}

.pm-studio-notice-capsule-group {
  display: inline-flex;
  align-items: center;
  flex-shrink: 0;
  border-radius: 999px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(128, 128, 140, 0.24));
  background: var(--dsw-alias-bg-base, transparent);
  overflow: hidden;
}

.pm-studio-notice-capsule-group .pm-studio-notice-capsule {
  border: none;
  border-radius: 0;
  height: 22px;
}

.pm-studio-notice-capsule-dismiss {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 22px;
  padding: 0;
  border: none;
  border-left: 1px solid var(--dsw-alias-border-l1, rgba(128, 128, 140, 0.16));
  background: transparent;
  color: var(--dsw-alias-label-secondary, #9a9a9a);
  cursor: pointer;
}

.pm-studio-notice-capsule-dismiss:hover {
  background: var(--dsw-alias-interactive-bg-hover, rgba(255, 255, 255, 0.08));
  color: var(--dsw-alias-label-primary, #ececec);
}

.pm-studio-notice-capsule {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  flex: 0 0 auto;
  height: 24px;
  padding: 0 9px;
  border-radius: 999px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(128, 128, 140, 0.24));
  background: var(--dsw-alias-bg-base, transparent);
  color: var(--dsw-alias-label-primary, #ececec);
  font-size: 11.5px;
  font-weight: 600;
  white-space: nowrap;
  cursor: pointer;
  transition: background 0.14s ease, border-color 0.14s ease;
}

.pm-studio-notice-capsule:hover {
  background: var(--dsw-alias-interactive-bg-hover, rgba(78, 142, 247, 0.10));
}

.pm-studio-notice-capsule.active {
  border-color: var(--dsw-alias-state-business-primary, #4e8ef7);
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary, #4e8ef7) 18%, transparent);
}

.pm-studio-notice-capsule.tone-merge {
  border-color: color-mix(in srgb, #a78bfa 45%, var(--dsw-alias-border-l2, transparent));
}

.pm-studio-notice-capsule.tone-teal {
  border-color: color-mix(in srgb, #34d399 45%, var(--dsw-alias-border-l2, transparent));
}

.pm-studio-notice-capsule.tone-warn {
  border-color: color-mix(in srgb, #f59e0b 48%, var(--dsw-alias-border-l2, transparent));
}

.pm-studio-notice-capsule.tone-info {
  border-color: color-mix(in srgb, #38bdf8 45%, var(--dsw-alias-border-l2, transparent));
}

.pm-studio-notice-popover {
  position: absolute;
  top: 100%;
  left: 0;
  right: 0;
  z-index: 35;
  max-height: min(62vh, 380px);
  overflow-y: auto;
  background: var(--dsw-alias-bg-layer-1, #1e2028);
  border-bottom: 1px solid var(--dsw-alias-border-l2, rgba(255, 255, 255, 0.16));
  box-shadow: var(--dsw-shadow-lv3, 0 12px 28px rgba(0, 0, 0, 0.32));
}

.pm-studio-seg-drawer-row {
  padding: 6px 0;
  border-bottom: 1px solid var(--dsw-alias-border-l1, rgba(255, 255, 255, 0.06));
}

.pm-studio-seg-drawer-row:last-child {
  border-bottom: none;
}

.pm-studio-seg-drawer-row-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.pm-studio-feedback-panel {
  padding: 10px 12px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.pm-studio-feedback-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.pm-studio-feedback-title {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary, #ececec);
}

.pm-studio-feedback-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.pm-studio-feedback-row {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 7px 9px;
  border-radius: 8px;
  border: 1px solid var(--dsw-alias-border-l1, rgba(255, 255, 255, 0.08));
  background: var(--dsw-alias-bg-base, rgba(0, 0, 0, 0.12));
}

.pm-studio-feedback-row.clickable {
  width: 100%;
  text-align: left;
  font: inherit;
  color: inherit;
  cursor: pointer;
  transition: border-color 0.15s ease, background-color 0.15s ease;
}

.pm-studio-feedback-row.clickable:hover {
  border-color: var(--dsw-alias-border-l2, rgba(255, 255, 255, 0.2));
  background: var(--dsw-alias-bg-layer-2, rgba(128, 128, 140, 0.16));
}

.pm-studio-feedback-row.clickable:focus-visible {
  outline: 1px solid var(--dsw-alias-state-business-primary, #4e8ef7);
  outline-offset: 1px;
}

.pm-studio-feedback-icon {
  margin-top: 2px;
  flex-shrink: 0;
  display: inline-flex;
}

.pm-studio-feedback-body {
  min-width: 0;
  flex: 1 1 auto;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.pm-studio-feedback-row-top {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.pm-studio-feedback-tag {
  flex-shrink: 0;
  font-size: 10.5px;
  font-weight: 600;
  padding: 1px 6px;
  border-radius: 4px;
  background: var(--dsw-alias-bg-layer-2, rgba(128, 128, 140, 0.18));
  color: var(--dsw-alias-label-secondary, #9a9a9a);
}

.pm-studio-feedback-summary {
  flex: 1 1 auto;
  min-width: 0;
  font-size: 12px;
  color: var(--dsw-alias-label-primary, #ececec);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.pm-studio-feedback-time {
  flex-shrink: 0;
  font-size: 10.5px;
  color: var(--dsw-alias-label-secondary, #9a9a9a);
  font-variant-numeric: tabular-nums;
}

.pm-studio-feedback-sub {
  font-size: 11px;
  color: var(--dsw-alias-label-secondary, #9a9a9a);
}

.pm-studio-preview-drawer {
  position: absolute;
  inset: 0;
  z-index: 40;
  display: flex;
  flex-direction: column;
  background: var(--dsw-alias-bg-base, #16181e);
  color: var(--dsw-alias-label-primary, #ececec);
}

.pm-studio-preview-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 12px;
  min-height: 42px;
  border-bottom: 1px solid var(--dsw-alias-border-l1, rgba(255, 255, 255, 0.10));
  background: var(--dsw-alias-bg-layer-1, #1e2028);
  flex-shrink: 0;
}

.pm-studio-preview-title-group {
  display: flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
  flex: 1 1 auto;
}

.pm-studio-preview-name {
  font-size: 12.5px;
  font-weight: 600;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.pm-studio-preview-meta {
  font-size: 11px;
  color: var(--dsw-alias-label-secondary, #9a9a9a);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.pm-studio-preview-actions {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}

.pm-studio-preview-body {
  flex: 1 1 auto;
  min-height: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

.pm-studio-preview-iframe {
  flex: 1 1 auto;
  width: 100%;
  height: 100%;
  border: 0;
  background: #ffffff;
}

.pm-studio-preview-image-wrap {
  flex: 1 1 auto;
  overflow: auto;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 16px;
}

.pm-studio-preview-image {
  max-width: 100%;
  max-height: 100%;
  object-fit: contain;
  border-radius: 8px;
  border: 1px solid var(--dsw-alias-border-l1, rgba(255, 255, 255, 0.10));
}

.pm-studio-preview-text-wrap {
  flex: 1 1 auto;
  min-height: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

.pm-studio-preview-trunc-note {
  padding: 6px 12px;
  font-size: 11.5px;
  color: var(--dsw-alias-state-warn-primary, #f59e0b);
  border-bottom: 1px solid var(--dsw-alias-border-l1, rgba(255, 255, 255, 0.08));
  flex-shrink: 0;
}

.pm-studio-preview-pre {
  flex: 1 1 auto;
  margin: 0;
  padding: 12px 14px;
  overflow: auto;
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 12px;
  line-height: 1.55;
  white-space: pre-wrap;
  word-break: break-word;
}

.pm-studio-preview-state {
  flex: 1 1 auto;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 10px;
  padding: 24px;
  text-align: center;
  color: var(--dsw-alias-label-secondary, #9a9a9a);
}

.pm-studio-preview-msg {
  font-size: 12.5px;
  max-width: 380px;
  line-height: 1.55;
  color: var(--dsw-alias-label-primary, #ececec);
}

.pm-studio-preview-fallback-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  justify-content: center;
}

/* History segment static snapshot bottom sheet (offline read-only, no session mount) */
.pm-snap-drawer-root {
  position: fixed;
  inset: 0;
  z-index: 100;
  display: flex;
  flex-direction: column;
  justify-content: flex-end;
  align-items: center;
}

.pm-snap-drawer-backdrop {
  position: absolute;
  inset: 0;
  background: rgba(0, 0, 0, 0.46);
  animation: pm-snap-fade-in 0.2s ease;
}

@keyframes pm-snap-fade-in {
  from {
    opacity: 0;
  }
  to {
    opacity: 1;
  }
}

@keyframes pm-snap-sheet-in {
  from {
    transform: translateY(102%);
  }
  to {
    transform: translateY(0);
  }
}

.pm-snap-drawer-sheet {
  position: relative;
  z-index: 1;
  display: flex;
  flex-direction: column;
  width: min(980px, 100vw);
  height: 62vh;
  min-height: 360px;
  max-height: 95vh;
  overflow: hidden;
  border: 1px solid var(--dsw-alias-border-l2, rgba(128, 138, 158, 0.28));
  border-bottom: none;
  border-radius: 16px 16px 0 0;
  background: var(--dsw-alias-bg-base, #171717);
  box-shadow: 0 -16px 40px rgba(0, 0, 0, 0.5);
  animation: pm-snap-sheet-in 0.24s cubic-bezier(0.22, 1, 0.36, 1);
  transition: height 0.2s ease;
}

.pm-snap-drawer-sheet.mode-full {
  height: 94vh;
  border-radius: 12px 12px 0 0;
}

.pm-snap-drawer-sheet.is-dragging {
  transition: none;
  user-select: none;
}

.pm-snap-drawer-drag {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 8px 0 5px;
  cursor: ns-resize;
  touch-action: none;
}

.pm-snap-drawer-handle {
  width: 44px;
  height: 4px;
  border-radius: 999px;
  background: var(--dsw-alias-border-l2, rgba(128, 138, 158, 0.4));
  transition: background 0.14s ease, width 0.14s ease;
}

.pm-snap-drawer-drag:hover .pm-snap-drawer-handle {
  width: 56px;
  background: var(--dsw-alias-label-secondary, #8f96a6);
}

.pm-snap-drawer-head {
  flex-shrink: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 4px 18px 10px;
  border-bottom: 1px solid var(--dsw-alias-border-l1, rgba(128, 138, 158, 0.2));
}

.pm-snap-drawer-head-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.pm-snap-drawer-title {
  margin: 0;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 17px;
  font-weight: 400;
  line-height: 1.35;
  color: var(--dsw-alias-label-primary, #ececec);
}

.pm-snap-drawer-close {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  flex-shrink: 0;
  height: 29px;
  padding: 0 9px;
  border-radius: 7px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(128, 138, 158, 0.28));
  background: var(--dsw-alias-bg-layer-1, rgba(128, 138, 158, 0.06));
  color: var(--dsw-alias-label-primary, #ececec);
  font-family: var(--dsw-font-sans, inherit);
  font-size: 11.5px;
  font-weight: 500;
  cursor: pointer;
}

.pm-snap-drawer-close:hover {
  background: var(--dsw-alias-interactive-bg-hover, rgba(128, 138, 158, 0.14));
}

.pm-snap-drawer-close:focus-visible,
.pm-snap-drawer-details-toggle:focus-visible {
  outline: 2px solid var(--dsw-alias-state-business-primary, #4e8ef7);
  outline-offset: 2px;
}

.pm-snap-drawer-subline {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  font-size: 11.5px;
  line-height: 1.4;
  color: var(--dsw-alias-label-secondary, #8f96a6);
}

.pm-snap-drawer-subline-items {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.pm-snap-drawer-subline-sep {
  padding: 0 6px;
}

.pm-snap-drawer-details-toggle {
  flex-shrink: 0;
  padding: 0;
  border: none;
  background: transparent;
  color: var(--dsw-alias-label-secondary, #8f96a6);
  font-family: var(--dsw-font-sans, inherit);
  font-size: 11.5px;
  line-height: 1;
  cursor: pointer;
}

.pm-snap-drawer-details-toggle:hover {
  color: var(--dsw-alias-label-primary, #ececec);
}

.pm-snap-drawer-details {
  font-size: 11.5px;
  line-height: 1.5;
  color: var(--dsw-alias-label-secondary, #8f96a6);
}

.pm-snap-drawer-body {
  position: relative;
  flex: 1 1 auto;
  min-height: 0;
  display: flex;
  flex-direction: column;
}

.pm-snap-drawer-scroll {
  flex: 1 1 auto;
  overflow-y: auto;
  padding: 14px 18px 22px;
  scrollbar-width: thin;
}

.pm-snap-drawer-loading,
.pm-snap-drawer-error {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 10px;
  padding: 28px 0;
  font-size: 12.5px;
  color: var(--dsw-alias-label-secondary, #8f96a6);
}

.pm-snap-msg-list {
  display: flex;
  flex-direction: column;
  gap: 11px;
}

.pm-snap-msg {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 10px 13px;
  border-radius: 10px;
  border: 1px solid var(--dsw-alias-border-l1, rgba(128, 138, 158, 0.2));
}

.pm-snap-msg.kind-user {
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary, #4e8ef7) 12%, var(--dsw-alias-bg-base, #171717));
  border-color: color-mix(in srgb, var(--dsw-alias-state-business-primary, #4e8ef7) 30%, transparent);
}

.pm-snap-msg.kind-pm {
  background: var(--dsw-alias-bg-layer-1, rgba(128, 138, 158, 0.06));
}

.pm-snap-msg-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 11.5px;
}

.pm-snap-msg-role {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-weight: 600;
}

.pm-snap-msg.kind-user .pm-snap-msg-role {
  color: var(--dsw-alias-state-business-primary, #4e8ef7);
}

.pm-snap-msg.kind-pm .pm-snap-msg-role {
  color: var(--dsw-alias-label-primary, #ececec);
}

.pm-snap-msg-ts {
  flex-shrink: 0;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 10.8px;
  color: var(--dsw-alias-label-secondary, #8f96a6);
}

.pm-snap-msg-text {
  margin: 0;
  font-size: 13px;
  line-height: 1.6;
  color: var(--dsw-alias-label-primary, #ececec);
  white-space: pre-wrap;
  word-break: break-word;
}

.pm-snap-msg-clipped {
  margin-left: 4px;
  font-size: 11.5px;
  color: var(--dsw-alias-label-secondary, #8f96a6);
}

.pm-snap-empty {
  margin: 18px auto;
  max-width: 560px;
  width: 100%;
  padding: 24px 22px;
  border-radius: 12px;
  border: 1px dashed var(--dsw-alias-border-l2, rgba(128, 138, 158, 0.28));
  background: var(--dsw-alias-bg-layer-1, rgba(128, 138, 158, 0.06));
  display: flex;
  flex-direction: column;
  align-items: center;
  text-align: center;
  gap: 10px;
}

.pm-snap-empty-icon {
  width: 44px;
  height: 44px;
  border-radius: 12px;
  display: flex;
  align-items: center;
  justify-content: center;
  background: var(--dsw-alias-bg-layer-2, rgba(128, 138, 158, 0.14));
  border: 1px solid var(--dsw-alias-border-l2, rgba(128, 138, 158, 0.28));
  color: var(--dsw-alias-label-secondary, #8f96a6);
}

.pm-snap-empty-title {
  margin: 0;
  font-size: 14.5px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary, #ececec);
}

.pm-snap-empty-desc {
  margin: 0;
  max-width: 460px;
  font-size: 12.5px;
  line-height: 1.6;
  color: var(--dsw-alias-label-secondary, #8f96a6);
}

.pm-snap-empty-meta {
  width: 100%;
  margin-top: 6px;
  padding: 12px 14px;
  border-radius: 9px;
  background: var(--dsw-alias-bg-base, #171717);
  border: 1px solid var(--dsw-alias-border-l1, rgba(128, 138, 158, 0.2));
  text-align: left;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.pm-snap-empty-kv {
  display: grid;
  grid-template-columns: 98px minmax(0, 1fr);
  gap: 8px;
  font-size: 12px;
}

.pm-snap-empty-k {
  color: var(--dsw-alias-label-secondary, #8f96a6);
}

.pm-snap-empty-v {
  color: var(--dsw-alias-label-primary, #ececec);
  word-break: break-word;
}

@media (max-width: 640px) {
  .pm-snap-drawer-head {
    padding: 4px 12px 8px;
  }
  .pm-snap-drawer-scroll {
    padding: 12px 12px 22px;
  }
}
`;
