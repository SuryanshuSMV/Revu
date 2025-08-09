import * as vscode from 'vscode';
import MarkdownIt from 'markdown-it';

type ReviewArgs = { code?: string; range?: vscode.Range };

const MODEL = 'llama3:latestgit reset';
const OLLAMA_URL = 'http://127.0.0.1:11435/api/generate';
const MAX_CHARS = 6000;
const HOVER_CMD = 'revu.startReviewFromHover';
const hoverPayloads = new Map<string, { code: string; range: vscode.Range }>();

function makePrompt(code: string) {
  return `You are a senior reviewer. Find **multiple** issues across categories.

Rules:
- Output **at least 5 distinct issues** (fewer only if truly none).
- Cover categories: **Correctness**, **Security**, **Performance**, **Concurrency/Async**, **API/Typing**, **Readability/Maintainability**.
- Do **not** suggest generic try/catch unless an actual failure path is shown.
- Prefer concrete, code-level fixes.
- Be concise.

Format per issue:
### Issue {n} — <category>
- **Problem**: 2–4 bullets explaining what’s wrong (reference exact lines/symbols).
- **Impact**: 1 bullet on severity (e.g., crash, data loss, perf).
- **Fix (code)**: fenced diff or snippet that replaces the faulty part.
- **Why it works**: 1–2 bullets.

Now review this code:

\`\`\`
${code}
\`\`\``;
}


async function requestReview(prompt: string, signal: AbortSignal) {
  const res = await fetch(OLLAMA_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: MODEL,
      prompt,
      stream: false,
      options: {
        num_predict: 500,
        num_ctx: 2048,
        temperature: 0.4,
        top_p: 0.9,
        top_k: 40,
        num_thread: 8
      }
    }),
    signal
  });
  if (!res.ok) throw new Error(await res.text().catch(() => `${res.status} ${res.statusText}`));
  const data = (await res.json()) as { response?: string };
  return data.response ?? '(empty)';
}

function reviveRange(r: any | undefined): vscode.Range | undefined {
  if (!r || !r.start || !r.end) return undefined;
  return new vscode.Range(
    new vscode.Position(r.start.line, r.start.character),
    new vscode.Position(r.end.line, r.end.character)
  );
}
function escapeHtml(s: string) {
  return s.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
}

/** Webview view in the secondary side bar */
class ReviewViewProvider implements vscode.WebviewViewProvider {
  static readonly viewId = 'revu.reviewView';
  private _view?: vscode.WebviewView;

  private md = new MarkdownIt({ html: false, linkify: true, breaks: true });

    resolveWebviewView(view: vscode.WebviewView) {
      this._view = view;
      view.webview.options = { enableScripts: false }; // no client scripts needed
      view.webview.html = this.wrapHtml('<p><em>No review yet.</em></p>');
    }
  
    private wrapHtml(inner: string) {
      return `<!DOCTYPE html>
      <html lang="en">
      <head>
      <meta charset="UTF-8" />
      <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline' ${this._view?.webview.cspSource}; img-src ${this._view?.webview.cspSource} data:;" />
      <meta name="viewport" content="width=device-width, initial-scale=1.0" />
      <title>Revu</title>
      <style>
        :root { color-scheme: light dark; }
        html, body, #root { height: 100%; margin: 0; }
        body { font-family: ui-sans-serif, system-ui, -apple-system, Segoe UI, Roboto, Helvetica, Arial; }
        #root { height: 100%; display: flex; }
        .panel {
          width: 100%; height: 100%; box-sizing: border-box;
          padding: 12px; overflow: auto;
        }
        .title { font-weight: 600; margin: 0 0 8px; font-size: 14px; opacity: .8; }
        .card { border: 1px solid rgba(127,127,127,.25); border-radius: 10px; padding: 12px; background: rgba(127,127,127,.06) }
      
        /* Markdown baseline */
        .md :is(h1,h2,h3){margin:.6em 0 .4em}
        .md p{margin:.4em 0}
        .md ul{padding-left:1.2em;margin:.4em 0;}
         .md li{padding-bottom:1.2em;margin:0 0;line-height:24px;width:100%;}
        .md code{font-family: ui-monospace,SFMono-Regular,Menlo,Consolas,monospace; padding:.1em .3em; line-height:24px;}
        .md pre{background: rgba(127,127,127,.08); border:1px solid rgba(127,127,127,.25); padding:10px; border-radius:10px; overflow:auto}
      </style>
      </head>
      <body>
        <div id="root">
          <div class="panel">
            <p class="title">Revu — Review</p>
            <div class="card md">${inner}</div>
          </div>
        </div>
      </body>
      </html>`;
        }
      

  show(html: string) {
    if (!this._view) return;
    this._view.webview.html = html;
  }

  renderMarkdown(markdown: string) {
    const body = this.md.render(markdown ?? '');
    return this.wrapHtml(body);
  }
}

export function activate(context: vscode.ExtensionContext) {
  const provider = new ReviewViewProvider();
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(ReviewViewProvider.viewId, provider)
  );

  // Commands for hover action buttons (optional; keep for future)
  context.subscriptions.push(
    vscode.commands.registerCommand('revu.copyToClipboard', async (text: string) => {
      await vscode.env.clipboard.writeText(text);
      vscode.window.showInformationMessage('Revu: review copied to clipboard.');
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand(HOVER_CMD, async (id: string) => {
      const payload = hoverPayloads.get(id);
      if (!payload) return;
      // Call your existing command with the real payload
      await vscode.commands.executeCommand('revu.startReview', payload);
      hoverPayloads.delete(id); // cleanup (optional)
    })
  );

  // Main command: generate review and show it in the right sidebar webview
  const cmd = vscode.commands.registerCommand('revu.startReview', async (args?: ReviewArgs) => {
    const editor = vscode.window.activeTextEditor;
    if (!editor) return vscode.window.showErrorMessage('No active editor found.');

    const argRange = reviveRange(args?.range);
    const selection = !editor.selection.isEmpty
      ? new vscode.Range(editor.selection.start, editor.selection.end)
      : argRange ?? new vscode.Range(
          editor.selection.active.with({ character: 0 }),
          editor.selection.active.with({
            character: editor.document.lineAt(editor.selection.active.line).text.length
          })
        );

    let codeRaw = args?.code ?? editor.document.getText(selection);
    if (!codeRaw?.trim()) codeRaw = editor.document.getText();
    if (!codeRaw?.trim()) return vscode.window.showWarningMessage('No code to review.');

    const code = codeRaw.length > MAX_CHARS ? `${codeRaw.slice(0, MAX_CHARS)}\n\n// …truncated…` : codeRaw;
    const prompt = makePrompt(code);

    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: 'Revu: Reviewing code…', cancellable: true },
      async (_progress, token) => {
        const ac = new AbortController();
        const timer = setTimeout(() => ac.abort(), 60_000);
        token.onCancellationRequested(() => ac.abort());

        try {
          const response = await requestReview(prompt, ac.signal);

          provider.show(provider.renderMarkdown(response));
await vscode.commands.executeCommand('revu.reviewView.focus');
        } catch (e: any) {
          vscode.window.showErrorMessage(
            e?.name === 'AbortError' ? 'Revu: Request aborted (timeout/cancelled).' : `Revu: ${String(e?.message ?? e)}`
          );
        } finally {
          clearTimeout(timer);
        }
      }
    );
  });

  const selector: vscode.DocumentSelector = [
    { language: 'typescript', scheme: 'file' },
    { language: 'javascript', scheme: 'file' },
    { language: 'typescriptreact', scheme: 'file' },
    { language: 'javascriptreact', scheme: 'file' },
  ];
  
  context.subscriptions.push(
    vscode.languages.registerHoverProvider(selector, {
      provideHover(document, position) {
        const wordRange =
          document.getWordRangeAtPosition(position) ?? new vscode.Range(position, position);
  
        const start = Math.max(0, wordRange.start.line - 10);
        const end = Math.min(document.lineCount - 1, wordRange.end.line + 10);
        const range = new vscode.Range(start, 0, end, document.lineAt(end).text.length);
        const code = document.getText(range);
  
        // Store payload and generate a short id
        const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
        hoverPayloads.set(id, { code, range });
  
        // Build a command link that only passes the short id
        const cmdUri = vscode.Uri.parse(
          `${HOVER_CMD.startsWith('command:') ? '' : 'command:'}${HOVER_CMD}?${encodeURIComponent(JSON.stringify([id]))}`
        );
  
        const md = new vscode.MarkdownString();
        md.isTrusted = true;
        md.supportThemeIcons = true;
        md.appendMarkdown(`$(debug-start) [Review this area with Revu](${cmdUri.toString()})`);
        md.appendMarkdown('\n\n_Tip: select code then run “Revu: AI Code Review” for a focused review._');
  
        return new vscode.Hover(md, wordRange);
      },
    })
  );

  context.subscriptions.push(cmd);
}

export function deactivate() {}
