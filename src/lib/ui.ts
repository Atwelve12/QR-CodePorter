/** 极简 DOM 助手，避免为几个交互引入框架。 */

export function must<T extends Element>(selector: string, root: ParentNode = document): T {
  const element = root.querySelector(selector);
  if (!element) throw new Error(`缺少必需的元素：${selector}`);
  return element as T;
}

export function maybe<T extends Element>(selector: string, root: ParentNode = document): T | null {
  return root.querySelector(selector) as T | null;
}

export function setText(selector: string, text: string, root: ParentNode = document): void {
  const element = maybe<HTMLElement>(selector, root);
  if (element) element.textContent = text;
}

export type Tone = 'idle' | 'busy' | 'ok' | 'warn' | 'error';

export function setChip(selector: string, text: string, tone: Tone = 'idle'): void {
  const element = maybe<HTMLElement>(selector);
  if (!element) return;
  element.textContent = text;
  element.className = `chip chip--${tone}`;
  element.dataset.tone = tone;
}

export function show(selector: string, visible = true): void {
  const element = maybe<HTMLElement>(selector);
  if (element) element.hidden = !visible;
}

export function setBusy(button: HTMLButtonElement | null, busy: boolean, busyLabel?: string): void {
  if (!button) return;
  if (busy) {
    button.dataset.label ??= button.textContent ?? '';
    button.disabled = true;
    if (busyLabel) button.textContent = busyLabel;
  } else {
    button.disabled = false;
    if (button.dataset.label) button.textContent = button.dataset.label;
  }
}

export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    try {
      const area = document.createElement('textarea');
      area.value = text;
      area.setAttribute('readonly', '');
      area.style.position = 'fixed';
      area.style.opacity = '0';
      document.body.appendChild(area);
      area.select();
      const ok = document.execCommand('copy');
      area.remove();
      return ok;
    } catch {
      return false;
    }
  }
}

export function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2_000);
}

export function downloadText(text: string, filename: string, mime = 'text/plain;charset=utf-8'): void {
  downloadBlob(new Blob([text], { type: mime }), filename);
}

export function formatPercent(value: number): string {
  return `${Math.max(0, Math.min(100, Math.round(value)))}%`;
}
