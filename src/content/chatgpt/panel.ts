import { HealthReport } from '../../shared/selectors';
import { BridgeConfig } from '../../shared/types';

export interface PanelCallbacks {
  onInsert: (text: string) => void;
  onCopy: (text: string) => void;
  onCancelCurrent: () => void;
  onEmergencyStop: () => void;
  onToggleAutoLoop: (enabled: boolean) => void;
  onToggleNewChat: (enabled: boolean) => void;
  onRunHealthCheck: () => HealthReport;
  onRevokeAutoCountdown: () => void;
  onConfirmPendingInject: (text: string) => void;
}

const PANEL_CSS = `
:host {
  all: initial;
  position: fixed;
  top: 72px;
  right: 16px;
  z-index: 2147483000;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  color: #e5e7eb;
}
.card {
  width: 340px;
  max-height: 75vh;
  display: flex;
  flex-direction: column;
  background: #111827;
  border: 1px solid #374151;
  border-radius: 12px;
  box-shadow: 0 12px 32px rgba(0, 0, 0, 0.45);
  overflow: hidden;
  font-size: 13px;
}
.card.collapsed {
  width: auto;
}
.header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 10px 12px;
  background: #1f2937;
  border-bottom: 1px solid #374151;
  gap: 8px;
}
.title {
  font-weight: 600;
  font-size: 13px;
  color: #f9fafb;
}
.badge {
  font-size: 11px;
  padding: 2px 7px;
  border-radius: 999px;
  background: #374151;
  color: #d1d5db;
}
.badge.running { background: #1d4ed8; color: #eff6ff; }
.badge.error { background: #991b1b; color: #fef2f2; }
.badge.done { background: #065f46; color: #ecfdf5; }
.banner {
  padding: 8px 12px;
  font-size: 12px;
  background: #78350f;
  color: #fef3c7;
  border-bottom: 1px solid #92400e;
  display: none;
}
.banner.visible { display: block; }
.countdown {
  padding: 8px 12px;
  font-size: 12px;
  background: #1e3a8a;
  color: #dbeafe;
  display: none;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.countdown.visible { display: flex; }
.body {
  padding: 10px 12px;
  overflow-y: auto;
  max-height: 360px;
  white-space: pre-wrap;
  word-break: break-word;
  line-height: 1.5;
  color: #e5e7eb;
  font-size: 12.5px;
}
.controls {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  padding: 8px 12px;
  border-top: 1px solid #374151;
  background: #1f2937;
}
.toggles {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 6px 12px;
  border-top: 1px solid #374151;
  font-size: 12px;
  color: #d1d5db;
}
label {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  cursor: pointer;
}
button {
  background: #374151;
  color: #f9fafb;
  border: none;
  border-radius: 6px;
  padding: 5px 9px;
  font-size: 12px;
  cursor: pointer;
}
button:hover { background: #4b5563; }
button.primary { background: #2563eb; }
button.primary:hover { background: #1d4ed8; }
button.danger { background: #dc2626; }
button.danger:hover { background: #b91c1c; }
.hidden { display: none !important; }
`;

export class BridgePanel {
  private readonly host: HTMLDivElement;
  private readonly shadow: ShadowRoot;
  private readonly card: HTMLDivElement;
  private readonly statusBadge: HTMLSpanElement;
  private readonly warnBanner: HTMLDivElement;
  private readonly countdownBar: HTMLDivElement;
  private readonly countdownText: HTMLSpanElement;
  private readonly bodyEl: HTMLDivElement;
  private readonly controlsEl: HTMLDivElement;
  private readonly togglesEl: HTMLDivElement;
  private readonly pendingInjectBtn: HTMLButtonElement;
  private readonly autoToggle: HTMLInputElement;
  private readonly newChatToggle: HTMLInputElement;

  private currentText = '';
  private pendingAutoReply: string | null = null;
  private collapsed = false;

  constructor(doc: Document, config: BridgeConfig, callbacks: PanelCallbacks) {
    this.host = doc.createElement('div');
    this.host.setAttribute('data-gemini-bridge-panel', 'true');
    this.shadow = this.host.attachShadow({ mode: 'open' });

    // Prevent panel key/input events from leaking to ChatGPT host shortcuts
    for (const evtName of ['keydown', 'keyup', 'keypress', 'beforeinput'] as const) {
      this.host.addEventListener(evtName, (e) => {
        e.stopPropagation();
      });
    }

    const styleEl = doc.createElement('style');
    styleEl.textContent = PANEL_CSS;
    this.shadow.appendChild(styleEl);

    this.card = doc.createElement('div');
    this.card.className = 'card';

    // Header
    const header = doc.createElement('div');
    header.className = 'header';

    const left = doc.createElement('div');
    left.style.display = 'flex';
    left.style.alignItems = 'center';
    left.style.gap = '6px';

    const title = doc.createElement('span');
    title.className = 'title';
    title.textContent = 'Gemini Bridge';

    this.statusBadge = doc.createElement('span');
    this.statusBadge.className = 'badge';
    this.statusBadge.textContent = '空闲';

    left.append(title, this.statusBadge);

    const collapseBtn = doc.createElement('button');
    collapseBtn.type = 'button';
    collapseBtn.textContent = '收起';
    collapseBtn.addEventListener('click', () => {
      this.collapsed = !this.collapsed;
      collapseBtn.textContent = this.collapsed ? '展开' : '收起';
      this.card.classList.toggle('collapsed', this.collapsed);
      this.bodyEl.classList.toggle('hidden', this.collapsed);
      this.controlsEl.classList.toggle('hidden', this.collapsed);
      this.togglesEl.classList.toggle('hidden', this.collapsed);
    });

    header.append(left, collapseBtn);

    // Warning banner (degraded L2 / background throttle / secret detected)
    this.warnBanner = doc.createElement('div');
    this.warnBanner.className = 'banner';

    // 3s revocable auto-send countdown bar
    this.countdownBar = doc.createElement('div');
    this.countdownBar.className = 'countdown';
    this.countdownText = doc.createElement('span');
    const revokeBtn = doc.createElement('button');
    revokeBtn.type = 'button';
    revokeBtn.className = 'danger';
    revokeBtn.textContent = '撤销';
    revokeBtn.addEventListener('click', () => {
      this.hideCountdown();
      callbacks.onRevokeAutoCountdown();
    });
    this.countdownBar.append(this.countdownText, revokeBtn);

    // Response body
    this.bodyEl = doc.createElement('div');
    this.bodyEl.className = 'body';
    this.bodyEl.textContent = '输入 /gemini <问题> 或点击助手回复下方的「交给 Gemini 复核」。';

    // Action buttons
    this.controlsEl = doc.createElement('div');
    this.controlsEl.className = 'controls';

    const insertBtn = doc.createElement('button');
    insertBtn.type = 'button';
    insertBtn.className = 'primary';
    insertBtn.textContent = '插入输入框';
    insertBtn.addEventListener('click', () => {
      if (this.currentText) {
        callbacks.onInsert(this.currentText);
      }
    });

    const copyBtn = doc.createElement('button');
    copyBtn.type = 'button';
    copyBtn.textContent = '复制';
    copyBtn.addEventListener('click', () => {
      if (this.currentText) {
        callbacks.onCopy(this.currentText);
      }
    });

    const cancelBtn = doc.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.textContent = '取消任务';
    cancelBtn.addEventListener('click', () => callbacks.onCancelCurrent());

    const killBtn = doc.createElement('button');
    killBtn.type = 'button';
    killBtn.className = 'danger';
    killBtn.textContent = '急停';
    killBtn.addEventListener('click', () => callbacks.onEmergencyStop());

    const healthBtn = doc.createElement('button');
    healthBtn.type = 'button';
    healthBtn.textContent = 'DOM 自检';
    healthBtn.addEventListener('click', () => {
      const report = callbacks.onRunHealthCheck();
      this.setText(JSON.stringify(report, null, 2));
      this.setStatus(report.criticalMissing.length > 0 ? '自检异常' : '自检正常', report.criticalMissing.length > 0 ? 'error' : 'done');
    });

    this.pendingInjectBtn = doc.createElement('button');
    this.pendingInjectBtn.type = 'button';
    this.pendingInjectBtn.className = 'primary hidden';
    this.pendingInjectBtn.textContent = '确认回填发送';
    this.pendingInjectBtn.addEventListener('click', () => {
      if (this.pendingAutoReply) {
        const text = this.pendingAutoReply;
        this.pendingAutoReply = null;
        this.pendingInjectBtn.classList.add('hidden');
        callbacks.onConfirmPendingInject(text);
      }
    });

    this.controlsEl.append(insertBtn, copyBtn, cancelBtn, killBtn, healthBtn, this.pendingInjectBtn);

    // Toggles
    this.togglesEl = doc.createElement('div');
    this.togglesEl.className = 'toggles';

    const autoLabel = doc.createElement('label');
    this.autoToggle = doc.createElement('input');
    this.autoToggle.type = 'checkbox';
    this.autoToggle.checked = config.autoLoopEnabled;
    this.autoToggle.addEventListener('change', () => {
      callbacks.onToggleAutoLoop(this.autoToggle.checked);
    });
    const autoSpan = doc.createElement('span');
    autoSpan.textContent = '自动闭环';
    autoLabel.append(this.autoToggle, autoSpan);

    const newChatLabel = doc.createElement('label');
    this.newChatToggle = doc.createElement('input');
    this.newChatToggle.type = 'checkbox';
    this.newChatToggle.checked = config.newChatEachTime;
    this.newChatToggle.addEventListener('change', () => {
      callbacks.onToggleNewChat(this.newChatToggle.checked);
    });
    const newChatSpan = doc.createElement('span');
    newChatSpan.textContent = '每次新对话';
    newChatLabel.append(this.newChatToggle, newChatSpan);

    this.togglesEl.append(autoLabel, newChatLabel);

    this.card.append(
      header,
      this.warnBanner,
      this.countdownBar,
      this.bodyEl,
      this.controlsEl,
      this.togglesEl
    );
    this.shadow.appendChild(this.card);
    doc.body?.appendChild(this.host);
  }

  getHost(): HTMLDivElement {
    return this.host;
  }

  setStatus(label: string, tone: 'idle' | 'running' | 'done' | 'error' = 'idle'): void {
    this.statusBadge.textContent = label;
    this.statusBadge.className = tone === 'idle' ? 'badge' : `badge ${tone}`;
  }

  setText(text: string): void {
    this.currentText = text;
    this.bodyEl.textContent = text;
  }

  setWarning(message: string | null): void {
    if (message) {
      this.warnBanner.textContent = message;
      this.warnBanner.classList.add('visible');
    } else {
      this.warnBanner.textContent = '';
      this.warnBanner.classList.remove('visible');
    }
  }

  showCountdown(message: string): void {
    this.countdownText.textContent = message;
    this.countdownBar.classList.add('visible');
  }

  hideCountdown(): void {
    this.countdownText.textContent = '';
    this.countdownBar.classList.remove('visible');
  }

  setAutoLoopChecked(enabled: boolean): void {
    this.autoToggle.checked = enabled;
  }

  offerPendingAutoInject(formattedReply: string, reason: string): void {
    this.pendingAutoReply = formattedReply;
    this.setWarning(reason);
    this.pendingInjectBtn.classList.remove('hidden');
  }
}
