/**
 * Copy text to the clipboard.
 *
 * `navigator.clipboard` only exists in secure contexts (https or
 * localhost). The app is commonly reached over plain HTTP on a LAN IP, so
 * fall back to a temporary textarea + `execCommand('copy')` there.
 * Returns true when the text was copied.
 */
export async function copyText(text: string): Promise<boolean> {
  if (!text) return false;
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      /* fall through to execCommand */
    }
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.left = '-9999px';
    ta.style.width = '1px';
    ta.style.height = '1px';
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    ta.setSelectionRange(0, ta.value.length);
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}
