import { DesktopError } from './errors.js';

export interface DesktopBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface DesktopWindowInfo {
  handle: string;
  title: string;
  processName: string;
  pid: number;
  bounds: DesktopBounds;
  isForeground: boolean;
  isMinimized: boolean;
}

export interface DesktopUiNode {
  ref: string;
  name: string;
  automationId: string;
  controlType: string;
  className: string;
  value?: string | null;
  isEnabled: boolean;
  isOffscreen: boolean;
  bounds: DesktopBounds | null;
  patterns: string[];
  children: DesktopUiNode[];
}

export interface DesktopUiTreeResult {
  window: DesktopWindowInfo;
  tree: DesktopUiNode;
  nodeCount: number;
  truncated: boolean;
}

export type DesktopMouseButton = 'left' | 'right' | 'double';

export interface DesktopClickElementResult {
  clicked: string;
  method: 'uia_pattern' | 'coordinate_center';
  bounds?: DesktopBounds | null;
}

export interface DesktopTypeTextResult {
  typedLength: number;
  method: 'uia_value' | 'send_input';
}

export interface DesktopScrollResult {
  scrolled: boolean;
  method: 'uia_scroll' | 'mouse_wheel';
}

export interface DesktopScreenshotResult {
  base64Png: string;
  width: number;
  height: number;
  mimeType: 'image/png';
}

export interface DesktopLaunchAppResult {
  pid: number | null;
  executable: string;
  window?: DesktopWindowInfo | null;
  desktopLocked: boolean;
}

/**
 * Platform-agnostic native desktop automation contract.
 * Windows implements UI Automation + Win32 input (`Win32UiaDesktopController`);
 * future macOS/Linux controllers implement the same interface.
 */
export interface DesktopController {
  readonly platform: string;

  listWindows(filter?: string): Promise<DesktopWindowInfo[]>;

  focusWindow(target: { handle?: string; title?: string }): Promise<DesktopWindowInfo>;

  getUiTree(opts: {
    handle?: string;
    title?: string;
    maxDepth?: number;
    maxNodes?: number;
  }): Promise<DesktopUiTreeResult>;

  clickElement(opts: {
    ref?: string;
    automationId?: string;
    name?: string;
    controlType?: string;
    handle?: string;
    title?: string;
    button?: DesktopMouseButton;
  }): Promise<DesktopClickElementResult>;

  typeText(opts: {
    text: string;
    ref?: string;
    automationId?: string;
    name?: string;
    handle?: string;
    title?: string;
    clearFirst?: boolean;
    submit?: boolean;
  }): Promise<DesktopTypeTextResult>;

  keyPress(opts: {
    keys: string;
    handle?: string;
    title?: string;
  }): Promise<{ keys: string }>;

  scroll(opts: {
    deltaY: number;
    deltaX?: number;
    ref?: string;
    x?: number;
    y?: number;
    handle?: string;
    title?: string;
  }): Promise<DesktopScrollResult>;

  clickAt(opts: {
    x: number;
    y: number;
    button?: DesktopMouseButton;
  }): Promise<{ x: number; y: number; button: string }>;

  screenshot(opts: {
    handle?: string;
    title?: string;
    region?: DesktopBounds;
  }): Promise<DesktopScreenshotResult>;

  launchApp(opts: {
    executable: string;
    args?: string[];
    workingDirectory?: string;
    waitForWindowMs?: number;
  }): Promise<DesktopLaunchAppResult>;

  isDesktopLocked(): Promise<boolean>;

  dispose(): Promise<void>;
}

/**
 * Fallback controller used on platforms without native desktop support.
 */
export class UnsupportedDesktopController implements DesktopController {
  constructor(readonly platform: string = process.platform) {}

  private unsupported(action: string): never {
    throw new DesktopError(
      'DESKTOP_UNSUPPORTED_PLATFORM',
      `Native desktop action "${action}" is not supported on platform "${this.platform}".`,
      {
        hint: 'Run this session on a Windows local runner (win32) with the computer-use label, or use Playwright MCP tools for browser automation.',
      },
    );
  }

  async listWindows(): Promise<DesktopWindowInfo[]> {
    this.unsupported('list_windows');
  }

  async focusWindow(): Promise<DesktopWindowInfo> {
    this.unsupported('focus_window');
  }

  async getUiTree(): Promise<DesktopUiTreeResult> {
    this.unsupported('get_ui_tree');
  }

  async clickElement(): Promise<DesktopClickElementResult> {
    this.unsupported('click_element');
  }

  async typeText(): Promise<DesktopTypeTextResult> {
    this.unsupported('type_text');
  }

  async keyPress(): Promise<{ keys: string }> {
    this.unsupported('key_press');
  }

  async scroll(): Promise<DesktopScrollResult> {
    this.unsupported('scroll');
  }

  async clickAt(): Promise<{ x: number; y: number; button: string }> {
    this.unsupported('click_at');
  }

  async screenshot(): Promise<DesktopScreenshotResult> {
    this.unsupported('screenshot');
  }

  async launchApp(): Promise<DesktopLaunchAppResult> {
    this.unsupported('launch_app');
  }

  async isDesktopLocked(): Promise<boolean> {
    this.unsupported('is_desktop_locked');
  }

  async dispose(): Promise<void> {}
}
