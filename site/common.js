const theme = document.getElementById('theme');
const root = document.documentElement;
const showTheme = () => theme.setAttribute('aria-pressed', String(root.dataset.theme === 'dark'));
theme.addEventListener('click', () => {
  root.dataset.theme = root.dataset.theme === 'dark' ? 'light' : 'dark';
  showTheme();
  try { localStorage.theme = root.dataset.theme; } catch { /* storage may be blocked */ }
});
showTheme();

/** Wraps a <pre> with a button that copies its text. */
export function copyable(pre) {
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = 'Copy';
  button.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(pre.textContent);
      button.textContent = 'Copied';
    } catch {
      button.textContent = 'Select and copy';
    }
    setTimeout(() => { button.textContent = 'Copy'; }, 2000);
  });
  const box = document.createElement('div');
  box.className = 'code';
  pre.replaceWith(box);
  box.append(pre, button);
  return box;
}

document.querySelectorAll('main pre').forEach(copyable);
