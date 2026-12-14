// Loaded before the page draws, so a saved theme never flashes the other one first.
// With nothing saved, the page follows the device setting.
const root = document.documentElement, dark = matchMedia('(prefers-color-scheme: dark)');
root.dataset.theme = localStorage.getItem('theme') ?? '';
const isDark = () => (root.dataset.theme || (dark.matches ? 'dark' : 'light')) === 'dark';

addEventListener('DOMContentLoaded', () => {
  const button = document.getElementById('theme');
  const draw = () => {
    button.title = button.ariaLabel = `Switch to ${isDark() ? 'light' : 'dark'} theme`;
    button.querySelector('use').setAttribute('href', isDark() ? '#i-sun' : '#i-moon');
    document.querySelector('meta[name=theme-color]').content = getComputedStyle(root).backgroundColor;
  };
  button.onclick = () => {
    root.dataset.theme = isDark() ? 'light' : 'dark';
    localStorage.setItem('theme', root.dataset.theme);
    draw();
  };
  dark.onchange = draw;
  draw();
});
