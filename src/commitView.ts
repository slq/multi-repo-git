import * as crypto from 'crypto';
import * as vscode from 'vscode';

/** The commit message box above the changes tree. */
export class CommitViewProvider implements vscode.WebviewViewProvider {
  private view: vscode.WebviewView | undefined;
  private summary = '';
  private canCommit = false;
  private busy = false;

  constructor(
    private readonly memento: vscode.Memento,
    private readonly onCommit: (push: boolean) => void,
  ) {}

  get message(): string {
    return this.memento.get<string>('commitMessage', '');
  }

  async setMessage(text: string): Promise<void> {
    await this.memento.update('commitMessage', text);
    void this.view?.webview.postMessage({ type: 'message', text });
  }

  clearMessage(): void {
    void this.setMessage('');
  }

  setSummary(summary: string, canCommit: boolean): void {
    this.summary = summary;
    this.canCommit = canCommit;
    this.postState();
  }

  setBusy(busy: boolean): void {
    this.busy = busy;
    this.postState();
  }

  private postState(): void {
    void this.view?.webview.postMessage({ type: 'state', summary: this.summary, enabled: this.canCommit && !this.busy });
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    view.webview.options = { enableScripts: true };
    view.webview.html = this.html();
    view.webview.onDidReceiveMessage(m => {
      if (m.type === 'ready') {
        void view.webview.postMessage({ type: 'message', text: this.message });
        this.postState();
      } else if (m.type === 'draft') {
        void this.memento.update('commitMessage', String(m.text ?? ''));
      } else if (m.type === 'commit') {
        void Promise.resolve(this.memento.update('commitMessage', String(m.text ?? ''))).then(() => this.onCommit(!!m.push));
      }
    });
    view.onDidDispose(() => {
      if (this.view === view) {
        this.view = undefined;
      }
    });
  }

  private html(): string {
    const nonce = crypto.randomBytes(16).toString('hex');
    return /* html */ `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}';">
<style nonce="${nonce}">
  html, body { height: 100%; }
  body { margin: 0; padding: 6px 12px 8px 20px; box-sizing: border-box; display: flex; flex-direction: column; gap: 6px;
         font-family: var(--vscode-font-family); font-size: var(--vscode-font-size); color: var(--vscode-foreground); }
  textarea { flex: 1; min-height: 44px; resize: none; box-sizing: border-box; width: 100%; padding: 5px 6px;
             font-family: inherit; font-size: inherit; line-height: 1.4;
             color: var(--vscode-input-foreground); background: var(--vscode-input-background);
             border: 1px solid var(--vscode-input-border, transparent); border-radius: 2px; }
  textarea:focus { outline: 1px solid var(--vscode-focusBorder); outline-offset: -1px; }
  textarea::placeholder { color: var(--vscode-input-placeholderForeground); }
  #summary { color: var(--vscode-descriptionForeground); font-size: 0.92em; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .row { display: flex; gap: 6px; }
  button { flex: 1; padding: 4px 8px; border: 1px solid var(--vscode-button-border, transparent); border-radius: 2px; cursor: pointer;
           font-family: inherit; font-size: inherit; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
           color: var(--vscode-button-foreground); background: var(--vscode-button-background); }
  button:hover:not(:disabled) { background: var(--vscode-button-hoverBackground); }
  button.secondary { color: var(--vscode-button-secondaryForeground); background: var(--vscode-button-secondaryBackground); }
  button.secondary:hover:not(:disabled) { background: var(--vscode-button-secondaryHoverBackground); }
  button:disabled { opacity: 0.5; cursor: default; }
  button:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: 2px; }
</style>
</head>
<body>
  <textarea id="msg" placeholder="Commit message (Ctrl+Enter to commit)" aria-label="Commit message"></textarea>
  <div id="summary"></div>
  <div class="row">
    <button id="commit" disabled>Commit</button>
    <button id="push" class="secondary" disabled>Commit and Push</button>
  </div>
<script nonce="${nonce}">
  const vscode = acquireVsCodeApi();
  const msg = document.getElementById('msg');
  const commit = document.getElementById('commit');
  const push = document.getElementById('push');
  const summary = document.getElementById('summary');
  let enabled = false;
  const sync = () => { commit.disabled = push.disabled = !enabled || !msg.value.trim(); };
  const send = withPush => { if (!commit.disabled) vscode.postMessage({ type: 'commit', text: msg.value, push: withPush }); };
  msg.addEventListener('input', () => { vscode.postMessage({ type: 'draft', text: msg.value }); sync(); });
  msg.addEventListener('keydown', e => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); send(e.shiftKey); } });
  commit.addEventListener('click', () => send(false));
  push.addEventListener('click', () => send(true));
  window.addEventListener('message', e => {
    const m = e.data;
    if (m.type === 'message') { msg.value = m.text; }
    if (m.type === 'state') { enabled = m.enabled; summary.textContent = m.summary; }
    sync();
  });
  vscode.postMessage({ type: 'ready' });
</script>
</body>
</html>`;
  }
}
