import { BridgeCommand, LocalBridgeConfig, LocalBridgeStatus } from '../shared/types';

interface StatusResponse {
  ok: boolean;
  status?: LocalBridgeStatus;
  config?: LocalBridgeConfig;
}

function sendCommand<T = StatusResponse>(command: BridgeCommand): Promise<T> {
  return chrome.runtime.sendMessage(command) as Promise<T>;
}

function mountPopup(): void {
  const root = document.getElementById('app');
  if (!root) return;

  const header = document.createElement('div');
  header.className = 'header';
  const title = document.createElement('div');
  title.className = 'title';
  title.textContent = 'GeminiWebBridge · 本地桥接';
  const badge = document.createElement('span');
  badge.className = 'badge badge-off';
  badge.textContent = '未连接';
  header.append(title, badge);

  const enableField = document.createElement('div');
  enableField.className = 'field row';
  const enableInput = document.createElement('input');
  enableInput.type = 'checkbox';
  enableInput.id = 'bridge-enabled';
  const enableLabel = document.createElement('label');
  enableLabel.htmlFor = 'bridge-enabled';
  enableLabel.style.margin = '0';
  enableLabel.textContent = '启用本地 MCP / OpenAI 桥接';
  enableField.append(enableInput, enableLabel);

  const urlField = document.createElement('div');
  urlField.className = 'field';
  const urlLabel = document.createElement('label');
  urlLabel.htmlFor = 'bridge-url';
  urlLabel.textContent = '本地 WebSocket 地址（仅限 127.0.0.1）';
  const urlInput = document.createElement('input');
  urlInput.type = 'text';
  urlInput.id = 'bridge-url';
  urlInput.placeholder = 'ws://127.0.0.1:18765/ws';
  urlField.append(urlLabel, urlInput);

  const tokenField = document.createElement('div');
  tokenField.className = 'field';
  const tokenLabel = document.createElement('label');
  tokenLabel.htmlFor = 'bridge-token';
  tokenLabel.textContent = 'Bridge Token（运行 npm run bridge:token 获取）';
  const tokenInput = document.createElement('input');
  tokenInput.type = 'password';
  tokenInput.id = 'bridge-token';
  tokenInput.placeholder = '粘贴 ~/.gemini-web-bridge/auth.json 中的 token';
  tokenField.append(tokenLabel, tokenInput);

  const actions = document.createElement('div');
  actions.className = 'actions';
  const saveBtn = document.createElement('button');
  saveBtn.type = 'button';
  saveBtn.className = 'btn-primary';
  saveBtn.textContent = '保存并连接';
  const stopBtn = document.createElement('button');
  stopBtn.type = 'button';
  stopBtn.className = 'btn-danger';
  stopBtn.textContent = '紧急停止';
  actions.append(saveBtn, stopBtn);

  const meta = document.createElement('div');
  meta.className = 'meta';
  meta.textContent = '正在读取状态...';

  const errorBox = document.createElement('div');
  errorBox.className = 'error';

  root.append(header, enableField, urlField, tokenField, actions, meta, errorBox);

  const renderStatus = (status: LocalBridgeStatus | undefined, config?: LocalBridgeConfig) => {
    if (config) {
      enableInput.checked = config.enabled;
      urlInput.value = config.wsUrl;
      tokenInput.value = config.token;
    }
    if (!status) return;
    badge.className = status.connected ? 'badge badge-on' : 'badge badge-off';
    badge.textContent = status.connected ? '已连接' : status.enabled ? '重连中' : '未启用';
    meta.textContent = `当前任务: ${status.activeTaskId ?? '空闲'} | 排队数: ${status.queueLength}`;
    errorBox.textContent = status.lastError ?? '';
  };

  const refresh = async () => {
    const res = await sendCommand<StatusResponse>({ type: 'GET_LOCAL_BRIDGE_STATUS' });
    renderStatus(res.status, res.config);
  };

  saveBtn.addEventListener('click', () => {
    saveBtn.disabled = true;
    void sendCommand<StatusResponse>({
      type: 'UPDATE_LOCAL_BRIDGE_CONFIG',
      payload: {
        enabled: enableInput.checked,
        wsUrl: urlInput.value.trim(),
        token: tokenInput.value.trim()
      }
    })
      .then((res) => {
        renderStatus(res.status, res.config);
        setTimeout(() => {
          void sendCommand<StatusResponse>({ type: 'GET_LOCAL_BRIDGE_STATUS' }).then((s) =>
            renderStatus(s.status)
          );
        }, 600);
      })
      .finally(() => {
        saveBtn.disabled = false;
      });
  });

  stopBtn.addEventListener('click', () => {
    void sendCommand({ type: 'EMERGENCY_STOP' }).then(() => refresh());
  });

  void refresh();
}

document.addEventListener('DOMContentLoaded', mountPopup);
